<img src="logo.svg" alt="Astronomy-images Logo" width="180" />

# Celestialy — Astronomy-images

Archive source d'images astronomiques (Messier, NGC, IC, Lune, constellations) et pipeline qui les convertit en **WebP** puis les envoie vers **Cloudflare R2** (`VITE_IMAGES_BASE_URL`).

Le dépôt Git garde les originaux (`images/`). Les fichiers WebP sont générés dans `dist-r2/` (ignoré par Git). Les objets absents de R2 utilisent automatiquement le fallback HiPS2FITS (`/api/cutout`) côté site.

## Démarrage rapide

Prérequis : **Node.js ≥ 22** et un compte **Cloudflare R2** (classe `Standard`).

**1. Installer les dépendances**
```bash
npm install
```

**2. Estimer la taille ou tester sur 50 objets**
```bash
npm run build:dry:all     # simulation complète (n'écrit rien)
npm run build:sample      # encodage réel sur 50 objets
```

**3. Encoder toute l'archive en WebP**
```bash
npm run build:all         # principale + variantes (~1,42 GiB / 46 620 fichiers, ~30 min)
# ou :
npm run build:primary     # image principale seule (~563 MiB / 21 540 fichiers)
```
Le script choisit automatiquement la meilleure résolution (`1920x1280`, sinon `1280x900`), déduplique par SHA-256 et génère `320w`, `800w`, `1600w` sans upscaling.

**4. Configurer Cloudflare R2**
- Créez un bucket en classe **`Standard`** (10 GB-month gratuits).
- Appliquez le CORS avec [`config/r2-cors.json`](./config/r2-cors.json) et activez le domaine public `*.r2.dev`.
- Copiez `.env.example` en `.env` et renseignez un token S3 limité à ce bucket :
```dotenv
R2_ACCOUNT_ID=<votre_account_id_cloudflare>
R2_BUCKET=celestialy-images
R2_ACCESS_KEY_ID=<votre_access_key_id>
R2_SECRET_ACCESS_KEY=<votre_secret_access_key>
```

**5. Envoyer vers R2 (reprise automatique + barre de progression)**
```bash
npm run sync:r2
```
Les images `v1/*` sont envoyées en premier (`immutable`, 1 an), puis `images-manifest.json` en dernier (`max-age=300`).

*Alternative avec `rclone` :*
```bash
rclone copy dist-r2/v1 r2:<R2_BUCKET>/v1 --header-upload "Cache-Control: public, max-age=31536000, immutable" --fast-list --transfers 16 --checksum
rclone copyto dist-r2/images-manifest.json r2:<R2_BUCKET>/images-manifest.json --header-upload "Cache-Control: public, max-age=300"
```

## Ajouter de nouvelles images

Déposez un fichier nommé `<ID_CANONIQUE>[_<index>].<ext>` dans `uploads-queue/` (ex. `SH2-155.jpg`, `B33_0.png`) et poussez. Le workflow [`.github/workflows/sync-new-images.yml`](./.github/workflows/sync-new-images.yml) convertit et fusionne automatiquement vers R2 sans télécharger les 5 Go d'archive (secrets GitHub : `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`).

## Structure du dépôt

```text
Astronomy-images/
├── .github/workflows/sync-new-images.yml  # CI incrémentale
├── config/r2-cors.json                    # Règle CORS pour R2
├── images/                                # Archive source intacte
├── scripts/
│   ├── build_images.mjs                   # Déduplication + encodage WebP
│   └── sync_r2.mjs                        # Upload S3 incrémental avec progression
├── uploads-queue/                         # Nouvelles images à envoyer en CI
├── .env.example                           # Modèle de configuration (.env ignoré)
├── logo.svg
└── package.json
```

## Fichiers générés (`dist-r2/`, ignoré par Git)

- `v1/{320w,800w,1600w}/<ID>_<index>.webp` : noms déterministes sans UUID aléatoire.
- `images-manifest.json` : index JSON par ID canonique (chemins relatifs uniquement).
- `inventory-non-dso.json` : inventaire séparé (`constellations`, `moon`, `not_available`).

Quota gratuit R2 (`Standard`) : **1,42 GiB / 10 GiB** utilisés (14,2 %), egress gratuit.

## Crédits & Licence

Sources : [Courtney Seligman](https://cseligman.com/text/atlas.htm), [NASA SVS](https://svs.gsfc.nasa.gov/4310), [Wikipedia](https://en.wikipedia.org/wiki/Messier_object), [IAU / ESO](https://iauarchive.eso.org/public/themes/constellations/).

Licence : **[CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/)** (attribution requise, usage non commercial).
