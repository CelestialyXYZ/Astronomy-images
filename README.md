<img src="logo.svg" alt="Astronomy-images Logo" width="180" />

# Celestialy — Astronomy-images

Archive source d'images astronomiques (DSO Messier/NGC/IC, Lune, constellations) et pipeline d'encodage **WebP déterministe** vers **Cloudflare R2** (`VITE_IMAGES_BASE_URL`).

Le dépôt Git reste une archive source intacte (`images/`). Les fichiers WebP optimisés sont générés localement dans `dist-r2/` (ignoré par Git) puis synchronisés vers Cloudflare R2 avec un nommage stable et sans duplication. Pour tout objet du ciel profond absent de R2, le frontend bascule automatiquement sur le proxy HiPS2FITS du CDS Strasbourg (`/api/cutout`).

---

## Structure du dépôt

```text
Astronomy-images/
├── .github/
│   └── workflows/
│       └── sync-new-images.yml   # Pipeline CI incrémental (sparse-checkout sur uploads-queue/)
├── config/
│   └── r2-cors.json              # Règle CORS prête à appliquer sur le bucket Cloudflare R2
├── images/                       # Archive source intacte (ne pas modifier)
│   ├── constellations/           # 88 JPG + 88 PDF (codes IAU)
│   ├── dso/                      # 7 180 objets uniques (messier, ngc, ic)
│   ├── moon/                     # 237 phases lunaires JPG
│   └── not_available/            # 4 images fallback JPG
├── scripts/
│   ├── build_images.mjs          # Déduplication SHA-256 + encodage WebP 320w/800w/1600w
│   └── sync_r2.mjs               # Upload incrémental S3 vers Cloudflare R2 (headers cache)
├── uploads-queue/                # Dépôt des nouvelles images à pousser via GitHub Actions
├── .env.example                  # Modèle des variables R2 (copier en .env, jamais commité)
├── .gitignore
├── logo.svg
├── package.json
└── README.md

# Dossier généré localement (ignoré par Git) :
dist-r2/
├── v1/
│   ├── 320w/<ID>_<index>.webp
│   ├── 800w/<ID>_<index>.webp
│   └── 1600w/<ID>_<index>.webp
├── images-manifest.json          # Index JSON mappé par ID canonique (chemins relatifs)
└── inventory-non-dso.json        # Inventaire séparé (constellations, lune, fallback)
```

---

## Prérequis

- **Node.js** `>= 22` (`node --version`)
- **Compte Cloudflare** avec **R2 activé** (classe de stockage `Standard` pour bénéficier du quota gratuit)
- Optionnel : [`rclone`](https://rclone.org/) comme alternative à `scripts/sync_r2.mjs`

---

## Guide étape par étape

### Étape 1 — Installer les dépendances

```bash
npm install
```

Seules deux dépendances sont nécessaires : `sharp` (encodage WebP multi-threadé) et `@aws-sdk/client-s3` (synchronisation Cloudflare R2).

### Étape 2 — Estimer les volumes (`--dry-run`)

Comparez les deux modes avant de lancer un encodage complet (aucun fichier n'est écrit sur disque) :

```bash
# 1 image principale par objet
npm run build:dry:primary

# Image principale + toutes les variantes secondaires dédupliquées
npm run build:dry:all
```

Volumes mesurés sur l'archive complète (`7 180` objets : `110` Messier, `4 507` NGC, `2 563` IC) :

| Mode | Variantes retenues | Fichiers WebP | Estimation | Réel mesuré | Part du quota gratuit R2 (10 GiB) |
| :--- | ---: | ---: | ---: | ---: | ---: |
| `--primary-only` | 7 180 | 21 540 | ~563 MiB | — | ~5,5 % |
| `--all-variants` | 15 540 | 46 620 | ~1,51 GiB | **1,42 GiB** | **14,19 %** |

*En mode `--all-variants`, le poids mesuré inclut `1,41 GiB` de WebP (`320w`: 104,2 MiB, `800w`: 394,4 MiB, `1600w`: 947,1 MiB) et `6,92 MiB` pour `images-manifest.json`.*

### Étape 3 — Encoder les images en WebP

Testez d'abord sur un échantillon de 50 objets (quelques secondes) :

```bash
npm run build:sample
```

Puis lancez l'encodage complet selon le mode choisi :

```bash
# Recommandé si vous voulez toutes les vues (env. 30 min sur 7 180 objets)
npm run build:all

# Ou uniquement l'image principale de chaque objet
npm run build:primary
```

Ce que fait `scripts/build_images.mjs` :
1. Sélectionne la meilleure résolution disponible par objet (`1920x1280` en priorité, sinon `1280x900`).
2. Corrige l'ancien bug d'UUID aléatoire par résolution en utilisant un seul dossier source par objet et un nommage déterministe : `v1/{320w,800w,1600w}/<ID>_<index>.webp`.
3. Déduplique les images strictement identiques par SHA-256.
4. Encode en WebP qualité `82` sans jamais agrandir l'image source (`withoutEnlargement: true`).
5. Classe à part les dossiers non-DSO (`constellations`, `moon`, `not_available`) dans `dist-r2/inventory-non-dso.json`.
6. Génère `dist-r2/images-manifest.json` avec des chemins strictement relatifs (zéro URL en dur).

### Étape 4 — Configurer Cloudflare R2

1. Créez un bucket R2 (ex. `celestialy-images`) en classe de stockage **`Standard`**.
2. Appliquez le CORS dans les paramètres du bucket en copiant [`config/r2-cors.json`](./config/r2-cors.json) (`GET`/`HEAD`, origines `*`, `maxAgeSeconds: 86400`).
3. Activez le domaine public `*.r2.dev` (sa valeur sera utilisée dans `VITE_IMAGES_BASE_URL` côté frontend).
4. Ajoutez une règle **Lifecycle** pour annuler les uploads multipart incomplets après 24 h.
5. Créez un **R2 API Token** (*Object Read & Write*) restreint **uniquement à ce bucket**.
6. Copiez `.env.example` vers `.env` et complétez vos identifiants (le fichier `.env` est ignoré par Git et ne doit jamais être commité) :

```bash
cp .env.example .env
```

```dotenv
R2_ACCOUNT_ID=<votre_account_id_cloudflare>
R2_BUCKET=celestialy-images
R2_ACCESS_KEY_ID=<votre_access_key_id>
R2_SECRET_ACCESS_KEY=<votre_secret_access_key>
```

### Étape 5 — Synchroniser `dist-r2/` vers Cloudflare R2

```bash
npm run sync:r2
```

Pour simuler la synchronisation sans rien transférer :

```bash
node scripts/sync_r2.mjs --dir dist-r2 --dry-run
```

Comportement de `scripts/sync_r2.mjs` :
- Reprise incrémentale : ignore tout fichier déjà présent sur R2 avec la même taille et le même hash MD5 (`ETag`).
- Upload en deux phases pour éviter les `404` transitoires :
  1. `v1/*` en premier avec `Cache-Control: public, max-age=31536000, immutable`.
  2. `images-manifest.json` en dernier avec `Cache-Control: public, max-age=300`.

#### Alternative avec `rclone`

```bash
# 1. Assets immuables en premier
rclone copy dist-r2/v1 r2:<R2_BUCKET>/v1 \
  --header-upload "Cache-Control: public, max-age=31536000, immutable" \
  --fast-list --transfers 16 --checksum

# 2. Manifest racine en dernier (TTL court 300s)
rclone copyto dist-r2/images-manifest.json r2:<R2_BUCKET>/images-manifest.json \
  --header-upload "Cache-Control: public, max-age=300" \
  --header-upload "Content-Type: application/json; charset=utf-8"
```

### Étape 6 — Ajouter de nouvelles images plus tard (CI incrémentale)

Le workflow [`.github/workflows/sync-new-images.yml`](./.github/workflows/sync-new-images.yml) utilise un *sparse-checkout* : il ne télécharge jamais les 5 Go d'archive `images/`.

1. Configurez les secrets GitHub : `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`.
2. Ajoutez vos nouvelles images dans `uploads-queue/` en les nommant `<ID_CANONIQUE>[_<index>].<ext>` (formats acceptés : `jpg`, `jpeg`, `png`, `webp`, `tif`, `tiff`). Exemples : `SH2-155.jpg`, `B33_0.png`, `M31_1.jpg`.
3. Poussez sur la branche principale (ou lancez le workflow manuellement via *Actions → Sync New Images to Cloudflare R2*). Les WebP sont générés puis fusionnés dans `images-manifest.json` via `--merge-remote-manifest`.

---

## Format de `images-manifest.json`

Chemins strictement relatifs à concaténer à `VITE_IMAGES_BASE_URL` :

```json
{
  "version": "v1",
  "mode": "all-variants",
  "format": "webp",
  "quality": 82,
  "widths": [320, 800, 1600],
  "objects": {
    "M31": {
      "catalog": "messier",
      "variantCount": 1,
      "variants": [
        {
          "index": 0,
          "isPrimary": true,
          "hash": "09f0042e",
          "sizes": {
            "320w": { "path": "v1/320w/M31_0.webp", "width": 320, "height": 213, "bytes": 15036 },
            "800w": { "path": "v1/800w/M31_0.webp", "width": 800, "height": 533, "bytes": 110374 },
            "1600w": { "path": "v1/1600w/M31_0.webp", "width": 1600, "height": 1067, "bytes": 342462 }
          }
        }
      ]
    }
  }
}
```

---

## Quota gratuit Cloudflare R2 & maîtrise des coûts

| Ressource (classe `Standard`) | Quota gratuit / mois | Usage du build complet (`--all-variants`) |
| :--- | ---: | ---: |
| Stockage | 10 GB-month | **1,42 GiB** (14,2 %) |
| Opérations Classe A (écritures) | 1 000 000 | **~46 620** au push initial (4,7 %) |
| Opérations Classe B (lectures) | 10 000 000 | Réduit par le cache navigateur `immutable` (1 an) |
| Trafic sortant (egress) | Gratuit | `$0` |

Cloudflare ne fournit pas de blocage automatique à `$0` sur la carte bancaire (seulement des alertes email dès `$1`). Configurez une alerte budgétaire minimale et, pour un blocage strict, utilisez une carte virtuelle plafonnée.

---

## Crédits & Sources

- **Courtney Seligman** — [NGC & DSO data](https://cseligman.com/text/atlas.htm)
- **NASA Scientific Visualization Studio** — [Moon phase animations](https://svs.gsfc.nasa.gov/4310)
- **Wikipedia** — [Messier catalog](https://en.wikipedia.org/wiki/Messier_object)
- **IAU / ESO Archive** — [Constellation charts](https://iauarchive.eso.org/public/themes/constellations/)

## Licence

**Creative Commons Attribution-NonCommercial 4.0 International (CC BY-NC 4.0)** — [Consulter la licence](https://creativecommons.org/licenses/by-nc/4.0/).

Attribution requise envers les sources originales ci-dessus et le dépôt `CelestialyXYZ/Astronomy-images`. Usage commercial interdit.
