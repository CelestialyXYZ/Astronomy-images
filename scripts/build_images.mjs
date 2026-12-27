#!/usr/bin/env node
/**
 * Deterministic WebP builder for Celestialy Astronomy-images -> Cloudflare R2.
 * Leaves source archive files untouched.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const IMAGES_ROOT = path.join(REPO_ROOT, "images");
const DSO_ROOT = path.join(IMAGES_ROOT, "dso");

const VERSION = "v1";
const WEBP_QUALITY = 82;
const WEBP_EFFORT = 4;
const WIDTHS = [320, 800, 1600];
const RES_PRIORITY = ["1920x1280", "1280x900", "500x300"];
const CATALOG_META = [
  { folder: "messier", prefix: "M", order: 0 },
  { folder: "ngc", prefix: "NGC", order: 1 },
  { folder: "ic", prefix: "IC", order: 2 },
];
const R2_FREE_BYTES = 10 * 1024 * 1024 * 1024; // 10 GiB
const IMAGE_EXT_RE = /\.(jpe?g|png|webp|tiff?)$/i;

function parseArgs(argv) {
  const args = {
    mode: "primary-only",
    dryRun: false,
    limit: null,
    outputDir: path.join(REPO_ROOT, "dist-r2"),
    queueDir: null,
    concurrency: Math.min(8, Math.max(2, os.cpus().length)),
  };
  let sawPrimary = false;
  let sawAll = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--primary-only") {
      sawPrimary = true;
      args.mode = "primary-only";
    } else if (a === "--all-variants") {
      sawAll = true;
      args.mode = "all-variants";
    } else if (a === "--dry-run") {
      args.dryRun = true;
    } else if (a === "--limit") {
      const val = Number.parseInt(argv[++i], 10);
      if (!Number.isInteger(val) || val <= 0) {
        throw new Error("--limit must be a positive integer");
      }
      args.limit = val;
    } else if (a === "--output-dir") {
      args.outputDir = path.resolve(argv[++i]);
    } else if (a === "--queue-dir") {
      args.queueDir = path.resolve(argv[++i]);
    } else if (a === "--concurrency") {
      const val = Number.parseInt(argv[++i], 10);
      if (!Number.isInteger(val) || val <= 0) {
        throw new Error("--concurrency must be a positive integer");
      }
      args.concurrency = val;
    } else if (a === "--help" || a === "-h") {
      console.log(
        "Usage: node scripts/build_images.mjs [--primary-only|--all-variants] [--dry-run] [--limit N] [--output-dir DIR] [--queue-dir DIR] [--concurrency N]"
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  if (sawPrimary && sawAll) {
    throw new Error("Choose either --primary-only or --all-variants, not both.");
  }
  return args;
}

function sha256Hex(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function toPosixRel(fromDir, filePath) {
  return path.relative(fromDir, filePath).split(path.sep).join("/");
}

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

function scanNonDsoInventory() {
  const inv = {
    generatedAt: new Date().toISOString(),
    categories: {
      constellations_jpg: { count: 0, totalBytes: 0, files: [] },
      constellations_pdf: { count: 0, totalBytes: 0, files: [] },
      moon: { count: 0, totalBytes: 0, files: [] },
      not_available: { count: 0, totalBytes: 0, files: [] },
      other: { count: 0, totalBytes: 0, files: [] },
      unmatched_dso: { count: 0, totalBytes: 0, files: [] },
    },
  };

  function addEntry(bucket, fullPath) {
    const stat = fs.statSync(fullPath);
    const entry = inv.categories[bucket];
    entry.count += 1;
    entry.totalBytes += stat.size;
    entry.files.push({ path: toPosixRel(REPO_ROOT, fullPath), bytes: stat.size });
  }

  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, d.name);
      if (d.isDirectory()) {
        if (full === DSO_ROOT) continue;
        walk(full);
        continue;
      }
      const rel = toPosixRel(IMAGES_ROOT, full);
      if (rel.startsWith("constellations/jpg/")) addEntry("constellations_jpg", full);
      else if (rel.startsWith("constellations/pdf/")) addEntry("constellations_pdf", full);
      else if (rel.startsWith("moon/")) addEntry("moon", full);
      else if (rel.startsWith("not_available/")) addEntry("not_available", full);
      else addEntry("other", full);
    }
  }

  walk(IMAGES_ROOT);
  return inv;
}

function discoverDsoObjects(mode, inv) {
  const records = [];
  let totalCandidateFiles = 0;
  let duplicateFilesSkipped = 0;

  for (const cat of CATALOG_META) {
    const catDir = path.join(DSO_ROOT, cat.folder);
    if (!fs.existsSync(catDir)) continue;

    // Collect available object IDs across resolution folders
    const objectResMap = new Map(); // num -> Map<res, { jpgs: Map<name, full>, metaPath }>
    const fileRe = new RegExp(`^${cat.folder}_(\\d+)_(.+)$`, "i");

    for (const res of RES_PRIORITY) {
      const resDir = path.join(catDir, res);
      if (!fs.existsSync(resDir)) continue;
      for (const fname of fs.readdirSync(resDir)) {
        const full = path.join(resDir, fname);
        const m = fname.match(fileRe);
        if (!m) {
          if (inv && res === RES_PRIORITY[0]) {
            const stat = fs.statSync(full);
            inv.categories.unmatched_dso.count += 1;
            inv.categories.unmatched_dso.totalBytes += stat.size;
            inv.categories.unmatched_dso.files.push({ path: toPosixRel(REPO_ROOT, full), bytes: stat.size });
            console.warn(`[WARN] Unmatched DSO file: ${toPosixRel(REPO_ROOT, full)}`);
          }
          continue;
        }
        const num = Number.parseInt(m[1], 10);
        const tail = m[2];
        if (!objectResMap.has(num)) objectResMap.set(num, new Map());
        const byRes = objectResMap.get(num);
        if (!byRes.has(res)) byRes.set(res, { resDir, jpgs: new Map(), metaPath: null });
        const slot = byRes.get(res);

        if (tail.toLowerCase() === "images.json") {
          slot.metaPath = full;
        } else if (IMAGE_EXT_RE.test(tail)) {
          slot.jpgs.set(fname, full);
        } else if (inv && res === RES_PRIORITY[0]) {
          const stat = fs.statSync(full);
          inv.categories.unmatched_dso.count += 1;
          inv.categories.unmatched_dso.totalBytes += stat.size;
          inv.categories.unmatched_dso.files.push({ path: toPosixRel(REPO_ROOT, full), bytes: stat.size });
        }
      }
    }

    const sortedNums = [...objectResMap.keys()].sort((a, b) => a - b);
    for (const num of sortedNums) {
      const byRes = objectResMap.get(num);
      // Select single best resolution directory to avoid random-UUID cross-resolution mismatch
      let chosenRes = null;
      let chosenSlot = null;
      for (const res of RES_PRIORITY) {
        if (byRes.has(res) && byRes.get(res).jpgs.size > 0) {
          chosenRes = res;
          chosenSlot = byRes.get(res);
          break;
        }
      }
      if (!chosenSlot) continue;

      const canonicalId = `${cat.prefix}${num}`;
      const metaEntries = new Map();
      const orderedNames = [];

      if (chosenSlot.metaPath && fs.existsSync(chosenSlot.metaPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(chosenSlot.metaPath, "utf8"));
          const imgs = Array.isArray(parsed.images) ? parsed.images : [];
          // Put is_default first, preserve relative order otherwise
          const sortedMeta = [
            ...imgs.filter((im) => im && im.is_default),
            ...imgs.filter((im) => im && !im.is_default),
          ];
          for (const im of sortedMeta) {
            if (!im.filename) continue;
            metaEntries.set(im.filename, {
              isPrimary: Boolean(im.is_default),
              description: typeof im.description === "string" ? im.description : null,
              originUrl: typeof im.origin_url === "string" ? im.origin_url : null,
            });
            if (chosenSlot.jpgs.has(im.filename) && !orderedNames.includes(im.filename)) {
              orderedNames.push(im.filename);
            }
          }
        } catch (err) {
          console.warn(`[WARN] Corrupt metadata JSON for ${canonicalId}: ${err.message}`);
        }
      }

      // Include any jpg present in folder even if absent from images.json (default first)
      const remaining = [...chosenSlot.jpgs.keys()]
        .filter((n) => !orderedNames.includes(n))
        .sort((a, b) => {
          const aDef = a.endsWith("_default.jpg") ? 0 : 1;
          const bDef = b.endsWith("_default.jpg") ? 0 : 1;
          if (aDef !== bDef) return aDef - bDef;
          return a.localeCompare(b);
        });
      const allOrdered = [...orderedNames, ...remaining];
      // Ensure *_default.jpg stays at index 0 if present
      const defIdx = allOrdered.findIndex((n) => n.toLowerCase().includes("_default."));
      if (defIdx > 0) {
        const [defName] = allOrdered.splice(defIdx, 1);
        allOrdered.unshift(defName);
      }

      const candidates = mode === "primary-only" ? allOrdered.slice(0, 1) : allOrdered;
      totalCandidateFiles += candidates.length;

      const seenHashes = new Set();
      const variants = [];
      for (let i = 0; i < candidates.length; i++) {
        const fname = candidates[i];
        const srcPath = chosenSlot.jpgs.get(fname);
        const stat = fs.statSync(srcPath);
        const fullHash = sha256Hex(srcPath);
        if (seenHashes.has(fullHash)) {
          duplicateFilesSkipped += 1;
          continue;
        }
        seenHashes.add(fullHash);
        const meta = metaEntries.get(fname) || {};
        variants.push({
          index: variants.length,
          isPrimary: variants.length === 0,
          hash: fullHash.slice(0, 8),
          srcPath,
          srcBytes: stat.size,
          srcResolution: chosenRes,
          description: meta.description ?? null,
          originUrl: meta.originUrl ?? null,
        });
      }

      if (variants.length > 0) {
        records.push({
          id: canonicalId,
          catalog: cat.folder,
          order: cat.order,
          num,
          variants,
        });
      }
    }
  }

  return { records, totalCandidateFiles, duplicateFilesSkipped };
}

function discoverQueueObjects(queueDir) {
  const byId = new Map();
  const queueRe = /^(M\d+|NGC\d+[A-Z]*|IC\d+[A-Z]*|SH2-\d+[A-Z]*|B\d+[A-Z]*|LDN\d+|LBN\d+)(?:_(\d+))?\.(jpe?g|png|webp|tiff?)$/i;

  if (!fs.existsSync(queueDir)) return { records: [], totalCandidateFiles: 0, duplicateFilesSkipped: 0 };

  const files = fs.readdirSync(queueDir).filter((f) => f !== ".gitkeep" && IMAGE_EXT_RE.test(f));
  let duplicateFilesSkipped = 0;
  let totalCandidateFiles = 0;

  for (const fname of files.sort()) {
    const m = fname.match(queueRe);
    if (!m) {
      console.warn(`[WARN] Skipping unmapped queue file (expected <CANONICAL_ID>[_<idx>].<ext>): ${fname}`);
      continue;
    }
    const canonicalId = m[1].toUpperCase();
    const srcPath = path.join(queueDir, fname);
    const stat = fs.statSync(srcPath);
    const fullHash = sha256Hex(srcPath);
    totalCandidateFiles += 1;

    if (!byId.has(canonicalId)) {
      let catalog = "other";
      if (/^M\d+$/.test(canonicalId)) catalog = "messier";
      else if (/^NGC/.test(canonicalId)) catalog = "ngc";
      else if (/^IC/.test(canonicalId)) catalog = "ic";
      else if (/^SH2-/.test(canonicalId)) catalog = "sh2";
      else if (/^B\d+/.test(canonicalId)) catalog = "barnard";
      else if (/^LDN/.test(canonicalId)) catalog = "ldn";
      else if (/^LBN/.test(canonicalId)) catalog = "lbn";
      byId.set(canonicalId, { id: canonicalId, catalog, seen: new Set(), variants: [] });
    }
    const rec = byId.get(canonicalId);
    if (rec.seen.has(fullHash)) {
      duplicateFilesSkipped += 1;
      continue;
    }
    rec.seen.add(fullHash);
    rec.variants.push({
      index: rec.variants.length,
      isPrimary: rec.variants.length === 0,
      hash: fullHash.slice(0, 8),
      srcPath,
      srcBytes: stat.size,
      srcResolution: "queue",
      description: null,
      originUrl: null,
    });
  }

  const records = [...byId.values()].map(({ seen, ...rest }) => rest);
  return { records, totalCandidateFiles, duplicateFilesSkipped };
}

async function runPool(items, concurrency, workerFn) {
  let nextIdx = 0;
  async function worker() {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) return;
      await workerFn(items[idx], idx);
    }
  }
  const workers = Array.from({ length: Math.min(concurrency, Math.max(1, items.length)) }, () => worker());
  await Promise.all(workers);
}

async function runDryRunEstimate(records, mode, stats) {
  const allVariants = [];
  let totalSrcBytes = 0;
  const byCatalog = {};
  const byRes = {};

  for (const rec of records) {
    byCatalog[rec.catalog] = (byCatalog[rec.catalog] || 0) + 1;
    for (const v of rec.variants) {
      allVariants.push(v);
      totalSrcBytes += v.srcBytes;
      byRes[v.srcResolution] = (byRes[v.srcResolution] || 0) + 1;
    }
  }

  // Deterministic evenly spaced sample of up to 24 images for empirical WebP compression ratio
  const sampleCount = Math.min(24, allVariants.length);
  const sample = [];
  if (sampleCount > 0) {
    const step = allVariants.length / sampleCount;
    for (let i = 0; i < sampleCount; i++) {
      sample.push(allVariants[Math.floor(i * step)]);
    }
  }

  const widthBytesSample = { 320: 0, 800: 0, 1600: 0 };
  let sampleSrcBytes = 0;

  for (const v of sample) {
    const srcBuf = fs.readFileSync(v.srcPath);
    sampleSrcBytes += v.srcBytes;
    for (const w of WIDTHS) {
      const { info } = await sharp(srcBuf)
        .resize({ width: w, withoutEnlargement: true })
        .webp({ quality: WEBP_QUALITY, effort: WEBP_EFFORT })
        .toBuffer({ resolveWithObject: true });
      widthBytesSample[w] += info.size;
    }
  }

  const estByWidth = {};
  let estTotalBytes = 0;
  const avgByWidth = {};
  for (const w of WIDTHS) {
    const avg = sampleCount > 0 ? widthBytesSample[w] / sampleCount : 0;
    avgByWidth[`${w}w`] = Math.round(avg);
    const est = Math.round(avg * allVariants.length);
    estByWidth[`${w}w`] = est;
    estTotalBytes += est;
  }

  const quotaPct = (estTotalBytes / R2_FREE_BYTES) * 100;
  const ratio = sampleSrcBytes > 0 ? estTotalBytes / totalSrcBytes : 0;

  console.log(`\n=== DRY RUN (${mode}) ===`);
  console.log(`Canonical objects:        ${records.length.toLocaleString("en-US")}`);
  console.log(`  byCatalog:              ${JSON.stringify(byCatalog)}`);
  console.log(`Candidate source images:  ${stats.totalCandidateFiles.toLocaleString("en-US")}`);
  console.log(`Exact duplicates skipped: ${stats.duplicateFilesSkipped.toLocaleString("en-US")}`);
  console.log(`Variants retained:        ${allVariants.length.toLocaleString("en-US")}`);
  console.log(`Source resolution split:  ${JSON.stringify(byRes)}`);
  console.log(`Source total size:        ${formatBytes(totalSrcBytes)}`);
  console.log(`WebP files to generate:   ${(allVariants.length * WIDTHS.length).toLocaleString("en-US")} (${WIDTHS.map((w) => `${w}w`).join(", ")}, q=${WEBP_QUALITY})`);
  console.log(`Sample encoded (memory):  ${sampleCount} images (compression ratio vs src: ${(ratio * 100).toFixed(1)}%)`);
  for (const w of WIDTHS) {
    console.log(`  ${w}w avg/file: ${formatBytes(avgByWidth[`${w}w`])} -> est total: ${formatBytes(estByWidth[`${w}w`])}`);
  }
  console.log(`Estimated WebP total:     ${formatBytes(estTotalBytes)} (${quotaPct.toFixed(1)}% of 10 GiB R2 free quota)`);
}

async function encodeAll(records, args, inv) {
  fs.mkdirSync(args.outputDir, { recursive: true });
  for (const w of WIDTHS) {
    fs.mkdirSync(path.join(args.outputDir, VERSION, `${w}w`), { recursive: true });
  }

  const tasks = [];
  for (const rec of records) {
    for (const v of rec.variants) {
      tasks.push({ rec, v });
    }
  }

  const manifestObjects = {};
  const byCatalog = {};
  let filesWritten = 0;
  let totalBytes = 0;
  const sizeStats = {
    320: { count: 0, bytes: 0, minW: Infinity, maxW: 0, minH: Infinity, maxH: 0 },
    800: { count: 0, bytes: 0, minW: Infinity, maxW: 0, minH: Infinity, maxH: 0 },
    1600: { count: 0, bytes: 0, minW: Infinity, maxW: 0, minH: Infinity, maxH: 0 },
  };

  for (const rec of records) {
    byCatalog[rec.catalog] = (byCatalog[rec.catalog] || 0) + 1;
    manifestObjects[rec.id] = {
      catalog: rec.catalog,
      variantCount: rec.variants.length,
      variants: new Array(rec.variants.length),
    };
  }

  const startedAt = Date.now();
  await runPool(tasks, args.concurrency, async ({ rec, v }) => {
    const srcBuf = fs.readFileSync(v.srcPath);
    const sizes = {};
    for (const w of WIDTHS) {
      const relPath = `${VERSION}/${w}w/${rec.id}_${v.index}.webp`;
      const outPath = path.join(args.outputDir, relPath);
      const { data, info } = await sharp(srcBuf)
        .resize({ width: w, withoutEnlargement: true })
        .webp({ quality: WEBP_QUALITY, effort: WEBP_EFFORT })
        .toBuffer({ resolveWithObject: true });
      fs.writeFileSync(outPath, data);

      sizes[`${w}w`] = {
        path: relPath,
        width: info.width,
        height: info.height,
        bytes: info.size,
      };
      filesWritten += 1;
      totalBytes += info.size;

      const s = sizeStats[w];
      s.count += 1;
      s.bytes += info.size;
      s.minW = Math.min(s.minW, info.width);
      s.maxW = Math.max(s.maxW, info.width);
      s.minH = Math.min(s.minH, info.height);
      s.maxH = Math.max(s.maxH, info.height);
    }

    manifestObjects[rec.id].variants[v.index] = {
      index: v.index,
      isPrimary: v.isPrimary,
      hash: v.hash,
      description: v.description,
      originUrl: v.originUrl,
      sizes,
    };
  });

  const manifest = {
    version: VERSION,
    generatedAt: new Date().toISOString(),
    mode: args.queueDir ? "queue-incremental" : args.mode,
    format: "webp",
    quality: WEBP_QUALITY,
    widths: WIDTHS,
    counts: {
      objects: records.length,
      variants: tasks.length,
      files: filesWritten,
      totalBytes,
      byCatalog,
    },
    objects: manifestObjects,
  };

  const manifestPath = path.join(args.outputDir, "images-manifest.json");
  fs.writeFileSync(manifestPath, JSON.stringify(manifest), "utf8");

  if (inv) {
    const invPath = path.join(args.outputDir, "inventory-non-dso.json");
    fs.writeFileSync(invPath, JSON.stringify(inv, null, 2), "utf8");
  }

  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(`\n=== BUILD COMPLETE (${manifest.mode}) in ${elapsed}s ===`);
  console.log(`Objects encoded:  ${records.length}`);
  console.log(`Variants encoded: ${tasks.length}`);
  console.log(`WebP files:       ${filesWritten}`);
  console.log(`Total size:       ${formatBytes(totalBytes)}`);
  for (const w of WIDTHS) {
    const s = sizeStats[w];
    if (s.count === 0) continue;
    console.log(
      `  ${w}w: avg ${formatBytes(Math.round(s.bytes / s.count))} | total ${formatBytes(s.bytes)} | w=${s.minW}..${s.maxW}, h=${s.minH}..${s.maxH}`
    );
  }
  console.log(`Manifest:         ${manifestPath}`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const inv = args.queueDir ? null : scanNonDsoInventory();
  const discovered = args.queueDir
    ? discoverQueueObjects(args.queueDir)
    : discoverDsoObjects(args.mode, inv);

  let records = discovered.records;
  if (args.limit !== null) {
    records = records.slice(0, args.limit);
  }

  if (inv) {
    console.log("=== NON-DSO INVENTORY ===");
    for (const [k, v] of Object.entries(inv.categories)) {
      if (v.count > 0) console.log(`  ${k}: ${v.count} files (${formatBytes(v.totalBytes)})`);
    }
  }

  if (args.dryRun) {
    await runDryRunEstimate(records, args.queueDir ? "queue-incremental" : args.mode, discovered);
    return;
  }

  if (records.length === 0) {
    console.log("No matching images found to process.");
    return;
  }

  await encodeAll(records, args, inv);
}

main().catch((err) => {
  console.error(`[ERROR] ${err.message}`);
  process.exit(1);
});
