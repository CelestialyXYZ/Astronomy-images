#!/usr/bin/env node
/**
 * Incremental Cloudflare R2 uploader (S3-compatible API).
 * Uploads versioned v1/* assets FIRST (immutable cache), then images-manifest.json LAST (300s TTL).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function loadDotEnv() {
  const envPath = path.join(REPO_ROOT, ".env");
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (!(key in process.env)) process.env[key] = val;
  }
}

function parseArgs(argv) {
  const args = {
    dir: path.join(REPO_ROOT, "dist-r2"),
    dryRun: false,
    concurrency: 12,
    mergeRemoteManifest: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dir") args.dir = path.resolve(argv[++i]);
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--concurrency") args.concurrency = Math.max(1, Number.parseInt(argv[++i], 10));
    else if (a === "--merge-remote-manifest") args.mergeRemoteManifest = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return args;
}

function md5Hex(buf) {
  return crypto.createHash("md5").update(buf).digest("hex");
}

function formatBytes(bytes) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

function formatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "--:--";
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}h${String(m).padStart(2, "0")}m${String(sec).padStart(2, "0")}s`;
  return `${String(m).padStart(2, "0")}m${String(sec).padStart(2, "0")}s`;
}

function walkFiles(dir, baseDir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, d.name);
    if (d.isDirectory()) out.push(...walkFiles(full, baseDir));
    else out.push({ full, key: path.relative(baseDir, full).split(path.sep).join("/") });
  }
  return out;
}

function contentTypeFor(key) {
  if (key.endsWith(".webp")) return "image/webp";
  if (key.endsWith(".avif")) return "image/avif";
  if (key.endsWith(".json")) return "application/json; charset=utf-8";
  if (key.endsWith(".jpg") || key.endsWith(".jpeg")) return "image/jpeg";
  if (key.endsWith(".png")) return "image/png";
  return "application/octet-stream";
}

async function listRemoteObjects(client, bucket) {
  const map = new Map();
  let token;
  let pages = 0;
  const isTTY = Boolean(process.stdout.isTTY);
  process.stdout.write(`Listing existing objects in R2 bucket "${bucket}"...`);
  do {
    const res = await client.send(
      new ListObjectsV2Command({ Bucket: bucket, ContinuationToken: token })
    );
    pages += 1;
    for (const obj of res.Contents || []) {
      map.set(obj.Key, {
        size: obj.Size ?? -1,
        etag: (obj.ETag || "").replaceAll('"', "").toLowerCase(),
      });
    }
    if (isTTY && pages > 1) {
      process.stdout.write(`\rListing existing objects in R2 bucket "${bucket}"... ${map.size.toLocaleString("en-US")}`);
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);
  if (isTTY) process.stdout.write(`\rFound ${map.size.toLocaleString("en-US")} existing objects in R2.${" ".repeat(20)}\n`);
  else console.log(` Found ${map.size.toLocaleString("en-US")} existing objects in R2.`);
  return map;
}

async function fetchRemoteManifest(client, bucket) {
  try {
    const res = await client.send(new GetObjectCommand({ Bucket: bucket, Key: "images-manifest.json" }));
    const body = await res.Body.transformToString("utf8");
    return JSON.parse(body);
  } catch (err) {
    if (err.name === "NoSuchKey" || err.$metadata?.httpStatusCode === 404) return null;
    throw err;
  }
}

function mergeManifests(remote, local) {
  if (!remote || !remote.objects) return local;
  const mergedObjects = { ...remote.objects, ...local.objects };
  const byCatalog = {};
  let variants = 0;
  let files = 0;
  let totalBytes = 0;
  for (const obj of Object.values(mergedObjects)) {
    byCatalog[obj.catalog] = (byCatalog[obj.catalog] || 0) + 1;
    for (const v of obj.variants || []) {
      variants += 1;
      for (const s of Object.values(v.sizes || {})) {
        files += 1;
        totalBytes += s.bytes || 0;
      }
    }
  }
  return {
    ...local,
    mode: "merged",
    counts: { objects: Object.keys(mergedObjects).length, variants, files, totalBytes, byCatalog },
    objects: mergedObjects,
  };
}

async function runPool(items, concurrency, fn) {
  let idx = 0;
  const workers = Array.from({ length: Math.min(concurrency, Math.max(1, items.length)) }, async () => {
    while (true) {
      const i = idx++;
      if (i >= items.length) return;
      await fn(items[i]);
    }
  });
  await Promise.all(workers);
}

async function main() {
  loadDotEnv();
  const args = parseArgs(process.argv.slice(2));
  const { R2_ACCOUNT_ID, R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY } = process.env;

  for (const [k, v] of Object.entries({ R2_ACCOUNT_ID, R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY })) {
    if (!v) throw new Error(`Missing required environment variable: ${k}`);
  }

  const client = new S3Client({
    region: "auto",
    endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: R2_ACCESS_KEY_ID,
      secretAccessKey: R2_SECRET_ACCESS_KEY,
    },
  });

  const remote = await listRemoteObjects(client, R2_BUCKET);
  const v1Files = walkFiles(path.join(args.dir, "v1"), args.dir);
  const totalFiles = v1Files.length;
  console.log(`Scanning/uploading ${totalFiles.toLocaleString("en-US")} local v1/ files (concurrency=${args.concurrency})...`);

  let uploaded = 0;
  let skipped = 0;
  let failed = 0;
  let bytesTransferred = 0;
  const startedAt = Date.now();
  const isTTY = Boolean(process.stdout.isTTY);
  let lastRenderAt = 0;
  let lastNonTtyLogged = 0;

  function renderProgress(force = false) {
    if (totalFiles === 0) return;
    const done = uploaded + skipped + failed;
    const now = Date.now();
    const isComplete = done === totalFiles;
    if (!force && !isComplete) {
      if (isTTY && now - lastRenderAt < 250) return;
      if (!isTTY && done - lastNonTtyLogged < 500) return;
    }
    lastRenderAt = now;
    const elapsedSec = Math.max(0.001, (now - startedAt) / 1000);
    const rate = done / elapsedSec;
    const etaSec = rate > 0 ? (totalFiles - done) / rate : Infinity;
    const pct = ((done / totalFiles) * 100).toFixed(1).padStart(5, " ");
    const line =
      `[${pct}%] ${done}/${totalFiles}` +
      ` | up: ${uploaded} skip: ${skipped} err: ${failed}` +
      ` | ${formatBytes(bytesTransferred)}` +
      ` | ${rate.toFixed(1)} files/s` +
      ` | ETA ${formatEta(etaSec)}`;

    if (isTTY) {
      process.stdout.write(`\r${line}   `);
      if (isComplete) process.stdout.write("\n");
    } else {
      lastNonTtyLogged = done;
      console.log(line);
    }
  }

  await runPool(v1Files, args.concurrency, async (file) => {
    const buf = fs.readFileSync(file.full);
    const localMd5 = md5Hex(buf);
    const existing = remote.get(file.key);
    if (existing && existing.size === buf.length && existing.etag === localMd5) {
      skipped += 1;
      renderProgress();
      return;
    }
    if (args.dryRun) {
      uploaded += 1;
      bytesTransferred += buf.length;
      renderProgress();
      return;
    }
    try {
      await client.send(
        new PutObjectCommand({
          Bucket: R2_BUCKET,
          Key: file.key,
          Body: buf,
          ContentType: contentTypeFor(file.key),
          CacheControl: "public, max-age=31536000, immutable",
        })
      );
      uploaded += 1;
      bytesTransferred += buf.length;
    } catch (err) {
      failed += 1;
      if (isTTY) process.stdout.write("\n");
      console.error(`[ERROR] Upload failed for ${file.key}: ${err.message}`);
    }
    renderProgress();
  });

  if (totalFiles > 0) renderProgress(true);

  if (failed > 0) {
    throw new Error(`Aborting manifest upload because ${failed} asset upload(s) failed.`);
  }

  const manifestPath = path.join(args.dir, "images-manifest.json");
  if (fs.existsSync(manifestPath)) {
    console.log("Uploading images-manifest.json...");
    let manifestObj = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    if (args.mergeRemoteManifest) {
      const remoteManifest = await fetchRemoteManifest(client, R2_BUCKET);
      manifestObj = mergeManifests(remoteManifest, manifestObj);
    }
    const manifestBuf = Buffer.from(JSON.stringify(manifestObj), "utf8");
    const manifestMd5 = md5Hex(manifestBuf);
    const existingManifest = remote.get("images-manifest.json");
    if (existingManifest && existingManifest.size === manifestBuf.length && existingManifest.etag === manifestMd5) {
      skipped += 1;
    } else if (!args.dryRun) {
      await client.send(
        new PutObjectCommand({
          Bucket: R2_BUCKET,
          Key: "images-manifest.json",
          Body: manifestBuf,
          ContentType: "application/json; charset=utf-8",
          CacheControl: "public, max-age=300",
        })
      );
      uploaded += 1;
      bytesTransferred += manifestBuf.length;
    } else {
      uploaded += 1;
      bytesTransferred += manifestBuf.length;
    }
  }

  console.log(
    `R2 sync ${args.dryRun ? "(dry-run) " : ""}done: uploaded=${uploaded}, skipped=${skipped}, failed=${failed}, transferred=${formatBytes(bytesTransferred)}`
  );
}

main().catch((err) => {
  console.error(`[ERROR] ${err.message}`);
  process.exit(1);
});
