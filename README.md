# Anime Static Media Assets (Official MAL, AniList & TMDB)

Dedicated static media assets pipeline, downloader, and browser console for anime. Uses [`enterxera/Resource-ExE-03/data/anime_merged.json.gz`](https://github.com/enterxera/Resource-ExE-03/tree/main/data) as the canonical mapping index and downloads high-resolution static assets organized distinctly across **three independent sources**:

1. **Official MyAnimeList CDN (`cdn.myanimelist.net` — zero Jikan dependency)**
   - Official anime cover picture (direct CDN, high-res `l.jpg` candidate)
   - Stored in: `data/assets/{mal_id}/mal/poster.jpg`
2. **AniList GraphQL (`graphql.anilist.co`)**
   - High-resolution cover (`coverImage.extraLarge`)
   - Wide cinematic banner (`bannerImage`)
   - Top character portrait avatars (`characters { nodes { id, name, image } }`)
   - Stored in: `data/assets/{mal_id}/anilist/` (`cover.jpg`, `banner.jpg`, `avatars/`)
3. **The Movie Database (`api.themoviedb.org` — TMDB v3 API)**
   - High-resolution vertical poster (`w780`)
   - High-resolution landscape fanart backdrop (`w1280`)
   - Clean transparent title logo PNG (`w500`)
   - Stored in: `data/assets/{mal_id}/tmdb/` (`poster.jpg`, `backdrop.jpg`, `logo.png`)

---

## Directory & Storage Layout

Assets are saved strictly separated by source under `data/assets/{mal_id}/`:

```text
data/assets/
├── manifest.json
└── 16498/
    ├── mal/
    │   └── poster.jpg         # Official MAL CDN (cdn.myanimelist.net)
    ├── anilist/
    │   ├── cover.jpg          # AniList extraLarge
    │   ├── banner.jpg         # AniList wide banner
    │   └── avatars/
    │       ├── 1_40882.jpg    # Eren Yeager
    │       └── 2_40881.png    # Mikasa Ackerman
    └── tmdb/
        ├── poster.jpg         # TMDB w780
        ├── backdrop.jpg       # TMDB w1280
        └── logo.png           # TMDB transparent PNG
```

---

## Running the Downloader (Python)

Zero external pip dependencies (uses Python 3 standard library `urllib`):

```bash
# Download all 3 sources for specific anime
python3 scripts/download_assets.py --mal-ids 1,16498,52991

# Download only Official MAL CDN covers
python3 scripts/download_assets.py --sources mal --limit 500

# Download only AniList banners and avatars
python3 scripts/download_assets.py --sources anilist --limit 250

# Download only TMDB assets (requires TMDB_API_KEY)
export TMDB_API_KEY="your_tmdb_api_key"
python3 scripts/download_assets.py --sources tmdb --limit 250
```

---

## GitHub Actions & Automated Deployment

1. **Static Browser Console**: Push to `main` to build and deploy the interactive assets browser to GitHub Pages via `.github/workflows/deploy-pages.yml`.
2. **Batch Downloader Action**: Run `.github/workflows/download-assets.yml` via manual dispatch (`workflow_dispatch`) to download and commit media assets to `data/assets` or bundle them into `.tar.gz` GitHub Releases.
3. **Secret**: Add `TMDB_API_KEY` under **Settings → Secrets and variables → Actions** for TMDB poster/backdrop/logo resolution.
