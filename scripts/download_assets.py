#!/usr/bin/env python3
"""
Clix Anime Static Media Assets Downloader (Zero pip dependencies).

Complete metadata & media assets pipeline covering:
  1. mal       - Official MyAnimeList CDN (cdn.myanimelist.net - NOT Jikan)
  2. anilist   - ExtraLarge covers, wide banners, ALL characters, ALL Japanese Voice Actors (Seiyuu), ALL Directors/Staff, Relations
  3. tmdb      - Full quality (4K/original) posters, backdrops, multi-language logos, season posters, episode stills
  4. active    - Honors UI-selected active slots (poster, backdrop, banner, logo) and avatar/staff overrides from active_slots.json & ui_selections.json
  5. seasons   - Multi-season posters (Season 1, Season 2, Sequels, Prequels)
  6. episodes  - 16:9 Episode preview thumbnails (Episode 1, 2, 3...)
"""

from __future__ import annotations

import argparse
import gzip
import json
import os
import re
import shutil
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT_DIR / "data"
LOCAL_MAPPING_GZ = DATA_DIR / "anime_merged.json.gz"
DEFAULT_OUT_DIR = DATA_DIR / "assets"

DEFAULT_MAPPING_URL = "https://raw.githubusercontent.com/enterxera/Resource-ExE-03/main/data/anime_merged.json.gz"
ANILIST_URL = "https://graphql.anilist.co"
TMDB_API_KEY = os.environ.get("TMDB_API_KEY", "").strip()
USER_AGENT = "ClixAnimeAssetsDownloader/2.0 (Official MAL CDN + AniList + TMDB; not Jikan)"

WATCHABLE_FORMATS = {"tv", "movie", "ova", "ona", "special", "tv_special"}

ANILIST_BATCH_DETAILED_QUERY = """
query ($malIds: [Int]) {
  Page(perPage: 25) {
    media(idMal_in: $malIds, type: ANIME) {
      id
      idMal
      bannerImage
      coverImage {
        extraLarge
        large
      }
      characters(sort: [ROLE, FAVOURITES_DESC], page: 1, perPage: 25) {
        pageInfo {
          hasNextPage
        }
        edges {
          role
          node {
            id
            name { full native }
            image { large }
          }
          voiceActors(sort: [LANGUAGE, FAVOURITES_DESC]) {
            id
            languageV2
            name { full native }
            image { large }
          }
        }
      }
      staff(sort: [RELEVANCE, FAVOURITES_DESC], page: 1, perPage: 25) {
        pageInfo {
          hasNextPage
        }
        edges {
          role
          node {
            id
            name { full native }
            image { large }
            primaryOccupations
          }
        }
      }
      relations {
        edges {
          relationType
          node {
            id
            idMal
            title { romaji english }
            format
            seasonYear
            coverImage { extraLarge large }
          }
        }
      }
      streamingEpisodes {
        title
        thumbnail
        url
        site
      }
    }
  }
}
"""


def safe_int(val: Any) -> int | None:
    if isinstance(val, bool) or val is None:
        return None
    if isinstance(val, int):
        return val
    if isinstance(val, str) and val.strip().isdigit():
        return int(val.strip())
    return None


def load_mapping_catalog(mapping_url: str = DEFAULT_MAPPING_URL) -> list[dict[str, Any]]:
    if LOCAL_MAPPING_GZ.exists() and LOCAL_MAPPING_GZ.stat().st_size > 100_000:
        try:
            with gzip.open(LOCAL_MAPPING_GZ, "rt", encoding="utf-8") as f:
                return json.load(f)
        except Exception as e:
            print(f"Warning reading local {LOCAL_MAPPING_GZ}: {e}. Falling back to upstream URL...")

    print(f"Fetching mapping dataset from {mapping_url} ...")
    req = urllib.request.Request(mapping_url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=40) as resp:
        raw = resp.read()
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        LOCAL_MAPPING_GZ.write_bytes(raw)
        decompressed = gzip.decompress(raw).decode("utf-8")
        return json.loads(decompressed)


def priority_sort_key(entry: dict[str, Any]) -> tuple[int, int, int]:
    fmt = str(entry.get("format") or "").lower()
    fmt_rank = 0 if fmt in WATCHABLE_FORMATS else 1
    pop = safe_int(entry.get("popularity")) or 999999
    mem = safe_int(entry.get("members")) or 0
    return (fmt_rank, pop if pop > 0 else 999999, -mem)


def extract_tmdb_pair(tmdb_val: Any) -> tuple[str, int] | None:
    if isinstance(tmdb_val, int) and tmdb_val > 0:
        return ("tv", tmdb_val)
    if isinstance(tmdb_val, dict):
        tv = tmdb_val.get("tv")
        if isinstance(tv, list) and tv:
            tv = tv[0]
        tv_id = safe_int(tv)
        if tv_id and tv_id > 0:
            return ("tv", tv_id)
        mv = tmdb_val.get("movie")
        if isinstance(mv, list) and mv:
            mv = mv[0]
        mv_id = safe_int(mv)
        if mv_id and mv_id > 0:
            return ("movie", mv_id)
    return None


def fetch_anilist_remaining_pages(mal_id: int, need_chars: bool, need_staff: bool) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    extra_chars: list[dict[str, Any]] = []
    extra_staff: list[dict[str, Any]] = []
    page = 2
    while (need_chars or need_staff) and page <= 30:
        parts = []
        if need_chars:
            parts.append(
                """
                characters(sort: [ROLE, FAVOURITES_DESC], page: $page, perPage: 25) {
                  pageInfo { hasNextPage }
                  edges {
                    role
                    node { id name { full native } image { large } }
                    voiceActors(sort: [LANGUAGE, FAVOURITES_DESC]) {
                      id languageV2 name { full native } image { large }
                    }
                  }
                }
                """
            )
        if need_staff:
            parts.append(
                """
                staff(sort: [RELEVANCE, FAVOURITES_DESC], page: $page, perPage: 25) {
                  pageInfo { hasNextPage }
                  edges {
                    role
                    node { id name { full native } image { large } primaryOccupations }
                  }
                }
                """
            )
        q = f"query ($idMal: Int, $page: Int) {{ Media(idMal: $idMal, type: ANIME) {{ {' '.join(parts)} }} }}"
        payload = json.dumps({"query": q, "variables": {"idMal": mal_id, "page": page}}).encode("utf-8")
        ok = False
        for attempt in range(1, 4):
            req = urllib.request.Request(
                ANILIST_URL,
                data=payload,
                headers={"Content-Type": "application/json", "Accept": "application/json", "User-Agent": USER_AGENT},
            )
            try:
                with urllib.request.urlopen(req, timeout=20) as resp:
                    body = json.loads(resp.read().decode("utf-8"))
                    media = (body.get("data") or {}).get("Media") or {}
                    if need_chars:
                        ch = media.get("characters") or {}
                        extra_chars.extend(ch.get("edges") or [])
                        need_chars = bool((ch.get("pageInfo") or {}).get("hasNextPage"))
                    if need_staff:
                        st = media.get("staff") or {}
                        extra_staff.extend(st.get("edges") or [])
                        need_staff = bool((st.get("pageInfo") or {}).get("hasNextPage"))
                    ok = True
                    break
            except urllib.error.HTTPError as err:
                if err.code == 429:
                    wait_s = float(err.headers.get("Retry-After") or (15.0 * attempt))
                    time.sleep(min(wait_s, 60.0))
                else:
                    time.sleep(1.0 * attempt)
            except Exception:
                time.sleep(1.0 * attempt)
        if not ok:
            break
        page += 1
        time.sleep(0.35)
    return (extra_chars, extra_staff)


def fetch_anilist_detailed_batch(mal_ids: list[int], fetch_all_pages: bool = True) -> dict[int, dict[str, Any]]:
    out: dict[int, dict[str, Any]] = {}
    for chunk_start in range(0, len(mal_ids), 25):
        chunk = mal_ids[chunk_start : chunk_start + 25]
        payload = json.dumps({"query": ANILIST_BATCH_DETAILED_QUERY, "variables": {"malIds": chunk}}).encode("utf-8")
        for attempt in range(1, 4):
            req = urllib.request.Request(
                ANILIST_URL,
                data=payload,
                headers={"Content-Type": "application/json", "Accept": "application/json", "User-Agent": USER_AGENT},
            )
            try:
                with urllib.request.urlopen(req, timeout=25) as resp:
                    body = json.loads(resp.read().decode("utf-8"))
                    media_list = ((body.get("data") or {}).get("Page") or {}).get("media") or []
                    for item in media_list:
                        mid = safe_int(item.get("idMal"))
                        if not mid:
                            continue
                        if fetch_all_pages:
                            ch_has_next = bool(((item.get("characters") or {}).get("pageInfo") or {}).get("hasNextPage"))
                            st_has_next = bool(((item.get("staff") or {}).get("pageInfo") or {}).get("hasNextPage"))
                            if ch_has_next or st_has_next:
                                extra_chars, extra_staff = fetch_anilist_remaining_pages(mid, ch_has_next, st_has_next)
                                if extra_chars:
                                    item.setdefault("characters", {}).setdefault("edges", []).extend(extra_chars)
                                if extra_staff:
                                    item.setdefault("staff", {}).setdefault("edges", []).extend(extra_staff)
                        out[mid] = item
                    break
            except urllib.error.HTTPError as err:
                if err.code == 429:
                    wait_s = float(err.headers.get("Retry-After") or (15.0 * attempt))
                    time.sleep(min(wait_s, 60.0))
                else:
                    time.sleep(1.5 * attempt)
            except Exception:
                time.sleep(1.5 * attempt)
        time.sleep(0.7)
    return out


def fetch_tmdb_all_images(media_type: str, tmdb_id: int) -> dict[str, Any] | None:
    if not TMDB_API_KEY:
        return None
    q = urllib.parse.urlencode({"api_key": TMDB_API_KEY, "include_image_language": "en,ja,null"})
    url = f"https://api.themoviedb.org/3/{media_type}/{tmdb_id}/images?{q}"
    for attempt in range(1, 4):
        req = urllib.request.Request(url, headers={"Accept": "application/json", "User-Agent": USER_AGENT})
        try:
            with urllib.request.urlopen(req, timeout=15) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as err:
            if err.code == 429:
                wait_s = float(err.headers.get("Retry-After") or (2.0 * attempt))
                time.sleep(wait_s + 0.5)
            elif err.code in (401, 403, 404):
                return None
            else:
                time.sleep(1.0 * attempt)
        except Exception:
            time.sleep(1.0 * attempt)
    return None


def fetch_tmdb_seasons_and_episodes(tmdb_id: int, default_season_num: int = 1) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    if not TMDB_API_KEY:
        return ([], [])
    seasons: list[dict[str, Any]] = []
    episodes: list[dict[str, Any]] = []
    try:
        url = f"https://api.themoviedb.org/3/tv/{tmdb_id}?api_key={TMDB_API_KEY}"
        req = urllib.request.Request(url, headers={"Accept": "application/json", "User-Agent": USER_AGENT})
        with urllib.request.urlopen(req, timeout=10) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            seasons = data.get("seasons") or []

        season_nums = sorted({
            int(s["season_number"])
            for s in seasons
            if isinstance(s.get("season_number"), int) and s["season_number"] >= 1
        })
        if not season_nums:
            season_nums = [default_season_num]

        for s_num in season_nums:
            try:
                s_url = f"https://api.themoviedb.org/3/tv/{tmdb_id}/season/{s_num}?api_key={TMDB_API_KEY}"
                s_req = urllib.request.Request(s_url, headers={"Accept": "application/json", "User-Agent": USER_AGENT})
                with urllib.request.urlopen(s_req, timeout=10) as s_resp:
                    s_data = json.loads(s_resp.read().decode("utf-8"))
                    for ep in s_data.get("episodes") or []:
                        ep_copy = dict(ep)
                        ep_copy["_season_number"] = s_num
                        episodes.append(ep_copy)
            except Exception:
                continue
    except Exception:
        pass
    return (seasons, episodes)


def ext_from_content_type_or_url(content_type: str, url: str, default_ext: str = ".jpg") -> str:
    ct = (content_type or "").lower()
    if "png" in ct:
        return ".png"
    if "webp" in ct:
        return ".webp"
    if "jpeg" in ct or "jpg" in ct:
        return ".jpg"
    m = re.search(r"\.(png|webp|jpe?g)(?:\?|$)", url.lower())
    if m:
        ext = m.group(1)
        return ".jpg" if ext == "jpeg" else f".{ext}"
    return default_ext


def resolve_or_download_file(
    source_ref: str,
    dest_stem: Path,
    out_dir: Path,
    default_ext: str = ".jpg",
    skip_existing: bool = True,
) -> str | None:
    if not source_ref:
        return None
    ref = source_ref.strip()

    # Local repo-relative reference from UI custom upload (e.g. ./data/assets/1/custom/banner.jpg)
    if ref.startswith("./data/assets/") or ref.startswith("/data/assets/"):
        rel = re.sub(r"^\.?/data/assets/", "", ref)
        local_src = (out_dir / rel).resolve()
        if local_src.exists() and local_src.is_file():
            ext = local_src.suffix.lower() or default_ext
            dest = dest_stem.with_suffix(ext)
            dest.parent.mkdir(parents=True, exist_ok=True)
            if local_src != dest.resolve():
                shutil.copy2(local_src, dest)
            return dest.name
        return None

    return download_file(ref, dest_stem, default_ext, skip_existing=skip_existing)


def download_file(url: str, dest_stem: Path, default_ext: str = ".jpg", skip_existing: bool = True) -> str | None:
    if skip_existing:
        for ext in (".jpg", ".png", ".webp"):
            candidate = dest_stem.with_suffix(ext)
            if candidate.exists() and candidate.stat().st_size > 200:
                return candidate.name

    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    for attempt in range(1, 3):
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:
                if resp.status != 200:
                    return None
                raw = resp.read()
                if len(raw) < 200:
                    return None
                ext = ext_from_content_type_or_url(resp.headers.get("Content-Type", ""), url, default_ext)
                dest = dest_stem.with_suffix(ext)
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(raw)
                return dest.name
        except urllib.error.HTTPError as err:
            if err.code == 404:
                return None
            time.sleep(1.0 * attempt)
        except Exception:
            time.sleep(1.0 * attempt)
    return None


def get_official_mal_cover_candidates(raw_url: str | None) -> list[str]:
    if not raw_url or not isinstance(raw_url, str):
        return []
    u = raw_url.strip()
    if "cdn.myanimelist.net" not in u:
        return [u]

    candidates: list[str] = []
    if re.search(r"[vt]\.jpg(?:\?|$)", u):
        l_url = re.sub(r"[vt]\.jpg", "l.jpg", u)
        base_url = re.sub(r"[vt]\.jpg", ".jpg", u)
        candidates.extend([l_url, base_url, u])
    elif not u.endswith("l.jpg"):
        l_url = re.sub(r"\.jpg(?:\?|$)", "l.jpg", u)
        candidates.extend([l_url, u])
    else:
        candidates.append(u)

    seen = set()
    result = []
    for c in candidates:
        if c not in seen:
            seen.add(c)
            result.append(c)
    return result


def load_ui_selections(out_dir: Path) -> dict[str, Any]:
    ui_path = out_dir / "ui_selections.json"
    if not ui_path.exists():
        return {}
    try:
        data = json.loads(ui_path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def load_active_slots_for_anime(out_dir: Path, mal_id: int, ui_selections: dict[str, Any]) -> dict[str, Any]:
    merged: dict[str, Any] = {}
    ui_overrides = (ui_selections.get("animeOverrides") or {}).get(str(mal_id))
    if isinstance(ui_overrides, dict):
        merged.update(ui_overrides)

    slots_path = out_dir / str(mal_id) / "active_slots.json"
    if slots_path.exists():
        try:
            disk_slots = json.loads(slots_path.read_text(encoding="utf-8"))
            if isinstance(disk_slots, dict):
                merged.update(disk_slots)
        except Exception:
            pass
    return merged


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(line_buffering=True)

    parser = argparse.ArgumentParser(
        description="Download static anime media assets with zero arbitrary cast/staff/TMDB limits and UI override sync."
    )
    parser.add_argument("--sources", type=str, default="all", help="Comma-separated: all, mal, anilist, tmdb")
    parser.add_argument("--quality", type=str, default="original", choices=["original", "standard"], help="Image resolution quality")
    parser.add_argument("--limit", type=int, default=250, help="Max anime to download (0 = all)")
    parser.add_argument("--offset", type=int, default=0, help="Start offset in catalog")
    parser.add_argument("--mal-ids", type=str, default="", help="Comma-separated MAL IDs to target explicitly")
    parser.add_argument("--with-seasons", action="store_true", default=True, help="Download multi-season posters")
    parser.add_argument("--with-episodes", action="store_true", default=True, help="Download 16:9 episode preview stills")
    parser.add_argument("--with-actors", action="store_true", default=True, help="Download ALL characters & Japanese voice actors (Seiyuu) portraits")
    parser.add_argument("--with-staff", action="store_true", default=True, help="Download ALL Directors & Key Staff portraits")
    parser.add_argument("--logo-langs", type=str, default="en,ja", help="Comma-separated logo languages (e.g. en,ja or all)")
    parser.add_argument("--out-dir", type=str, default=str(DEFAULT_OUT_DIR), help="Output directory")
    parser.add_argument("--mapping-url", type=str, default=DEFAULT_MAPPING_URL, help="Upstream mapping URL")
    parser.add_argument("--no-skip", action="store_true", help="Redownload existing files")
    parser.add_argument("--use-ui-selections", action="store_true", help="Fallback to ui_selections.json runConfig when CLI mal-ids is empty")
    args = parser.parse_args()

    out_dir = Path(args.out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    skip_existing = not args.no_skip

    ui_selections = load_ui_selections(out_dir)
    ui_run_cfg = ui_selections.get("runConfig") if isinstance(ui_selections.get("runConfig"), dict) else {}

    effective_mal_ids = args.mal_ids.strip()
    if not effective_mal_ids and args.use_ui_selections:
        if ui_run_cfg.get("mal_ids"):
            effective_mal_ids = str(ui_run_cfg["mal_ids"]).strip()
        elif isinstance(ui_run_cfg.get("selected_mal_ids"), list) and ui_run_cfg["selected_mal_ids"]:
            effective_mal_ids = ",".join(str(x) for x in ui_run_cfg["selected_mal_ids"])

    raw_sources = {s.strip().lower() for s in args.sources.split(",") if s.strip()}
    active_sources = {"mal", "anilist", "tmdb"} if "all" in raw_sources else raw_sources & {"mal", "anilist", "tmdb"}
    wanted_logo_langs = {l.strip().lower() for l in args.logo_langs.split(",") if l.strip()}

    catalog = load_mapping_catalog(args.mapping_url)
    by_mal = {safe_int(x.get("mal_id")): x for x in catalog if safe_int(x.get("mal_id"))}

    if effective_mal_ids:
        explicit_ids = [int(s.strip()) for s in effective_mal_ids.split(",") if s.strip().isdigit()]
        targets = [by_mal[mid] for mid in explicit_ids if mid in by_mal]
    else:
        ordered = sorted(catalog, key=priority_sort_key)
        start = max(0, args.offset)
        targets = ordered[start:] if args.limit <= 0 else ordered[start : start + args.limit]

    print(
        f"Processing {len(targets):,} anime for sources [{', '.join(sorted(active_sources))}] (Quality: {args.quality}) into {out_dir} ..."
    )

    anilist_map: dict[int, dict[str, Any]] = {}
    if "anilist" in active_sources and targets:
        target_ids = [int(x["mal_id"]) for x in targets]
        print(f"Fetching AniList detailed metadata (ALL characters, VAs, staff, banners, covers, episodes) for {len(target_ids):,} anime ...")
        anilist_map = fetch_anilist_detailed_batch(target_ids, fetch_all_pages=bool(args.with_actors or args.with_staff))

    manifest_path = out_dir / "manifest.json"
    manifest_entries: dict[str, Any] = {}
    if manifest_path.exists():
        try:
            old = json.loads(manifest_path.read_text(encoding="utf-8"))
            if isinstance(old, dict) and isinstance(old.get("entries"), dict):
                manifest_entries = old["entries"]
        except Exception:
            manifest_entries = {}

    totals = {
        "active_slots": 0,
        "mal_poster": 0,
        "anilist_cover": 0,
        "anilist_banner": 0,
        "anilist_avatar": 0,
        "seasons": 0,
        "episodes": 0,
        "voice_actors": 0,
        "staff": 0,
        "tmdb_poster": 0,
        "tmdb_backdrop": 0,
        "tmdb_logo": 0,
    }

    for idx, entry in enumerate(targets, start=1):
        mid = int(entry["mal_id"])
        anime_dir = out_dir / str(mid)
        title = entry.get("title_english") or entry.get("title_romaji") or f"Anime #{mid}"
        active_slots = load_active_slots_for_anime(out_dir, mid, ui_selections)
        avatar_overrides = active_slots.get("avatarOverrides") if isinstance(active_slots.get("avatarOverrides"), dict) else {}
        staff_overrides = active_slots.get("staffOverrides") if isinstance(active_slots.get("staffOverrides"), dict) else {}

        record: dict[str, Any] = manifest_entries.get(str(mid)) or {
            "mal_id": mid,
            "title": title,
            "sources": {},
        }
        record["title"] = title
        if "sources" not in record or not isinstance(record["sources"], dict):
            record["sources"] = {}

        # 0. Save Active UI Selections (posterUrl, backdropUrl, bannerUrl, logoUrl)
        if active_slots:
            active_dir = anime_dir / "active"
            record["active_slots"] = active_slots
            slot_specs = [
                ("posterUrl", "poster", ".jpg"),
                ("backdropUrl", "backdrop", ".jpg"),
                ("bannerUrl", "banner", ".jpg"),
                ("logoUrl", "logo", ".png"),
            ]
            for url_key, slot_name, f_ext in slot_specs:
                chosen_ref = active_slots.get(url_key)
                if isinstance(chosen_ref, str) and chosen_ref.strip():
                    saved_act = resolve_or_download_file(
                        chosen_ref, active_dir / slot_name, out_dir, f_ext, skip_existing=False
                    )
                    if saved_act:
                        record[slot_name] = f"{mid}/active/{saved_act}"
                        totals["active_slots"] += 1

        # 1. Official MyAnimeList CDN
        if "mal" in active_sources:
            mal_candidates = get_official_mal_cover_candidates(entry.get("cover_image"))
            mal_dir = anime_dir / "mal"
            saved_mal = None
            for c_url in mal_candidates:
                saved_mal = download_file(c_url, mal_dir / "poster", ".jpg", skip_existing=skip_existing)
                if saved_mal:
                    break
            if saved_mal:
                record["sources"]["mal"] = {"poster": f"{mid}/mal/{saved_mal}"}
                totals["mal_poster"] += 1

        # 2. AniList GraphQL
        al_data = anilist_map.get(mid) or {}
        if "anilist" in active_sources and al_data:
            al_dir = anime_dir / "anilist"
            al_rec: dict[str, Any] = record["sources"].get("anilist") or {}

            al_cover_url = (
                (al_data.get("coverImage") or {}).get("extraLarge")
                or (al_data.get("coverImage") or {}).get("large")
            )
            if al_cover_url:
                saved = download_file(str(al_cover_url), al_dir / "cover", ".jpg", skip_existing=skip_existing)
                if saved:
                    al_rec["cover"] = f"{mid}/anilist/{saved}"
                    totals["anilist_cover"] += 1

            if al_data.get("bannerImage"):
                saved = download_file(str(al_data["bannerImage"]), al_dir / "banner", ".jpg", skip_existing=skip_existing)
                if saved:
                    al_rec["banner"] = f"{mid}/anilist/{saved}"
                    totals["anilist_banner"] += 1

            # ALL Characters & Voice Actors (Seiyuu) - NO limit!
            if args.with_actors:
                char_edges = (al_data.get("characters") or {}).get("edges") or []
                saved_avatars: list[dict[str, Any]] = []
                saved_actors: list[dict[str, Any]] = []
                seen_chars: set[int] = set()
                c_num = 0
                for edge in char_edges:
                    if not isinstance(edge, dict):
                        continue
                    ch_node = edge.get("node") or {}
                    cid = safe_int(ch_node.get("id"))
                    if not cid or cid in seen_chars:
                        continue
                    seen_chars.add(cid)

                    ov = avatar_overrides.get(str(cid)) if isinstance(avatar_overrides.get(str(cid)), dict) else {}
                    if ov.get("included") is False:
                        continue

                    va_list = edge.get("voiceActors") or []
                    jp_va = next((v for v in va_list if str(v.get("languageV2") or "").lower() == "japanese"), va_list[0] if va_list else {})
                    char_img = ov.get("characterCustomUrl") or (ch_node.get("image") or {}).get("large")
                    va_img = ov.get("actorCustomUrl") or (jp_va.get("image") or {}).get("large")

                    if char_img and "default.jpg" in str(char_img):
                        char_img = None
                    if va_img and "default.jpg" in str(va_img):
                        va_img = None

                    active_mode = ov.get("activeMode") or "character"
                    portrait_url = va_img if active_mode == "actor" and va_img else (ov.get("characterCustomUrl") or char_img or va_img)
                    if not portrait_url and not va_img:
                        continue

                    c_num += 1
                    if portrait_url:
                        saved_av = resolve_or_download_file(
                            str(portrait_url),
                            al_dir / "avatars" / f"{c_num}_{cid}",
                            out_dir,
                            ".jpg",
                            skip_existing=skip_existing and not bool(ov),
                        )
                        if saved_av:
                            saved_avatars.append({
                                "name": ch_node.get("name", {}).get("full"),
                                "characterId": cid,
                                "file": f"{mid}/anilist/avatars/{saved_av}",
                            })
                            totals["anilist_avatar"] += 1

                    va_target_url = va_img or portrait_url
                    if va_target_url:
                        clean_name = re.sub(
                            r"[^a-zA-Z0-9_-]",
                            "_",
                            str((jp_va.get("name") or {}).get("full") or (ch_node.get("name") or {}).get("full") or f"Actor_{c_num}"),
                        )
                        saved_va = resolve_or_download_file(
                            str(va_target_url),
                            anime_dir / "cast_voice_actors" / f"{c_num}_{clean_name}",
                            out_dir,
                            ".jpg",
                            skip_existing=skip_existing and not bool(ov),
                        )
                        if saved_va:
                            saved_actors.append({
                                "character": (ch_node.get("name") or {}).get("full"),
                                "voice_actor": (jp_va.get("name") or {}).get("full"),
                                "role": edge.get("role"),
                                "file": f"{mid}/cast_voice_actors/{saved_va}",
                            })
                            totals["voice_actors"] += 1

                if saved_avatars:
                    al_rec["avatars"] = saved_avatars
                    record["avatars"] = saved_avatars
                if saved_actors:
                    record["cast_voice_actors"] = saved_actors

            # ALL Staff (Directors, etc.) - NO limit!
            if args.with_staff:
                staff_edges = (al_data.get("staff") or {}).get("edges") or []
                saved_staff: list[dict[str, Any]] = []
                seen_staff: set[int] = set()
                s_num = 0
                for edge in staff_edges:
                    if not isinstance(edge, dict):
                        continue
                    st_node = edge.get("node") or {}
                    sid = safe_int(st_node.get("id"))
                    if not sid or sid in seen_staff:
                        continue
                    seen_staff.add(sid)

                    st_ov = staff_overrides.get(str(sid)) if isinstance(staff_overrides.get(str(sid)), dict) else {}
                    if st_ov.get("included") is False:
                        continue

                    img_url = st_ov.get("customUrl") or (st_node.get("image") or {}).get("large")
                    if not img_url or "default.jpg" in str(img_url):
                        continue
                    s_num += 1
                    clean_role = re.sub(r"[^a-zA-Z0-9_-]", "_", str(edge.get("role") or "Staff"))
                    clean_name = re.sub(r"[^a-zA-Z0-9_-]", "_", str((st_node.get("name") or {}).get("full") or f"Person_{s_num}"))
                    saved_st = resolve_or_download_file(
                        str(img_url),
                        anime_dir / "production_staff" / f"{s_num}_{clean_role}_{clean_name}",
                        out_dir,
                        ".jpg",
                        skip_existing=skip_existing and not bool(st_ov),
                    )
                    if saved_st:
                        saved_staff.append({
                            "name": (st_node.get("name") or {}).get("full"),
                            "role": edge.get("role"),
                            "file": f"{mid}/production_staff/{saved_st}",
                        })
                        totals["staff"] += 1
                if saved_staff:
                    record["production_staff"] = saved_staff

            if al_rec:
                record["sources"]["anilist"] = al_rec

        # 3. TMDB (Primary + ALL posters, backdrops, logos)
        tmdb_pair = extract_tmdb_pair(entry.get("themoviedb_id"))
        tmdb_seasons_data: list[dict[str, Any]] = []
        tmdb_episodes_data: list[dict[str, Any]] = []

        if "tmdb" in active_sources and tmdb_pair:
            tmdb_dir = anime_dir / "tmdb"
            tmdb_rec: dict[str, Any] = record["sources"].get("tmdb") or {}

            tmdb_imgs = fetch_tmdb_all_images(tmdb_pair[0], tmdb_pair[1])
            if tmdb_pair[0] == "tv" and TMDB_API_KEY:
                s_num = safe_int(entry.get("tmdb_season")) or 1
                tmdb_seasons_data, tmdb_episodes_data = fetch_tmdb_seasons_and_episodes(tmdb_pair[1], s_num)

            if tmdb_imgs:
                prefix_quality = "original" if args.quality == "original" else "w780"
                posters = tmdb_imgs.get("posters") or []
                if posters:
                    best_p = posters[0].get("file_path")
                    if best_p:
                        saved = download_file(f"https://image.tmdb.org/t/p/{prefix_quality}{best_p}", tmdb_dir / "poster", ".jpg", skip_existing=skip_existing)
                        if saved:
                            tmdb_rec["poster"] = f"{mid}/tmdb/{saved}"
                            totals["tmdb_poster"] += 1
                    saved_posters: list[str] = []
                    for p_idx, p_item in enumerate(posters, start=1):
                        p_path = p_item.get("file_path")
                        if not p_path:
                            continue
                        sp = download_file(f"https://image.tmdb.org/t/p/{prefix_quality}{p_path}", tmdb_dir / "posters" / f"poster_{p_idx}", ".jpg", skip_existing=skip_existing)
                        if sp:
                            saved_posters.append(f"{mid}/tmdb/posters/{sp}")
                    if saved_posters:
                        tmdb_rec["posters"] = saved_posters

                bd_quality = "original" if args.quality == "original" else "w1280"
                backdrops = tmdb_imgs.get("backdrops") or []
                if backdrops:
                    best_b = backdrops[0].get("file_path")
                    if best_b:
                        saved = download_file(f"https://image.tmdb.org/t/p/{bd_quality}{best_b}", tmdb_dir / "backdrop", ".jpg", skip_existing=skip_existing)
                        if saved:
                            tmdb_rec["backdrop"] = f"{mid}/tmdb/{saved}"
                            totals["tmdb_backdrop"] += 1
                    saved_bds: list[str] = []
                    for b_idx, b_item in enumerate(backdrops, start=1):
                        b_path = b_item.get("file_path")
                        if not b_path:
                            continue
                        sb = download_file(f"https://image.tmdb.org/t/p/{bd_quality}{b_path}", tmdb_dir / "backdrops" / f"backdrop_{b_idx}", ".jpg", skip_existing=skip_existing)
                        if sb:
                            saved_bds.append(f"{mid}/tmdb/backdrops/{sb}")
                    if saved_bds:
                        tmdb_rec["backdrops"] = saved_bds

                logos = tmdb_imgs.get("logos") or []
                saved_logos: list[dict[str, str]] = []
                logo_dir = tmdb_dir / "logos"
                for l_idx, lg in enumerate(logos, start=1):
                    lang = str(lg.get("iso_639_1") or "neutral").lower()
                    if lang in wanted_logo_langs or "all" in wanted_logo_langs or lang == "neutral":
                        f_path = lg.get("file_path")
                        if not f_path:
                            continue
                        logo_qual = "original" if args.quality == "original" else "w500"
                        saved_l = download_file(f"https://image.tmdb.org/t/p/{logo_qual}{f_path}", logo_dir / f"{lang}_{l_idx}", ".png", skip_existing=skip_existing)
                        if saved_l:
                            saved_logos.append({"language": lang, "file": f"{mid}/tmdb/logos/{saved_l}"})
                            totals["tmdb_logo"] += 1
                if saved_logos:
                    tmdb_rec["logos"] = saved_logos

            if tmdb_rec:
                record["sources"]["tmdb"] = tmdb_rec

        # 4. Multi-Season Posters (TMDB + AniList relations)
        if args.with_seasons:
            seasons_dir = anime_dir / "seasons"
            saved_seasons: list[dict[str, Any]] = []

            for s in tmdb_seasons_data:
                p_path = s.get("poster_path")
                s_num = s.get("season_number", 0)
                if p_path:
                    saved_s = download_file(f"https://image.tmdb.org/t/p/original{p_path}", seasons_dir / f"season_{s_num}", ".jpg", skip_existing=skip_existing)
                    if saved_s:
                        saved_seasons.append({"season": s_num, "title": s.get("name"), "file": f"{mid}/seasons/{saved_s}"})
                        totals["seasons"] += 1

            rel_edges = (al_data.get("relations") or {}).get("edges") or []
            for r_idx, edge in enumerate(rel_edges, start=1):
                rtype = edge.get("relationType")
                node = edge.get("node") or {}
                fmt = str(node.get("format") or "").upper()
                if fmt and fmt not in {"TV", "TV_SHORT", "ANIME", "OVA"}:
                    continue
                if rtype not in ["SEQUEL", "PREQUEL"]:
                    continue
                c_url = (node.get("coverImage") or {}).get("extraLarge")
                if c_url:
                    clean_title = re.sub(r"[^a-zA-Z0-9_-]", "_", str((node.get("title") or {}).get("romaji") or f"relation_{r_idx}"))[:40]
                    saved_r = download_file(str(c_url), seasons_dir / f"{rtype.lower()}_{clean_title}", ".jpg", skip_existing=skip_existing)
                    if saved_r:
                        saved_seasons.append({"relation": rtype, "title": (node.get("title") or {}).get("romaji"), "file": f"{mid}/seasons/{saved_r}"})
                        totals["seasons"] += 1

            if saved_seasons:
                record["season_posters"] = saved_seasons

        # 5. Episode Preview Stills & Scene Images (16:9) - NO limit!
        if args.with_episodes:
            episodes_dir = anime_dir / "episodes"
            scenes_dir = anime_dir / "scene_images"
            saved_episodes: list[dict[str, Any]] = []

            for ep in tmdb_episodes_data:
                still = ep.get("still_path")
                ep_num = ep.get("episode_number")
                s_num = ep.get("_season_number") or 1
                if still and ep_num:
                    stem = f"s{s_num:02d}_ep_{int(ep_num):02d}"
                    scene_stem = f"s{s_num:02d}_scene_{int(ep_num):02d}"
                    saved_ep = download_file(f"https://image.tmdb.org/t/p/original{still}", episodes_dir / stem, ".jpg", skip_existing=skip_existing)
                    if saved_ep:
                        download_file(f"https://image.tmdb.org/t/p/original{still}", scenes_dir / scene_stem, ".jpg", skip_existing=skip_existing)
                        saved_episodes.append({"season": s_num, "episode": ep_num, "title": ep.get("name"), "file": f"{mid}/episodes/{saved_ep}"})
                        totals["episodes"] += 1

            if not saved_episodes and al_data.get("streamingEpisodes"):
                for ep_idx, ep in enumerate(al_data["streamingEpisodes"], start=1):
                    thumb = ep.get("thumbnail")
                    if thumb:
                        saved_ep = download_file(str(thumb), episodes_dir / f"ep_{ep_idx:02d}", ".jpg", skip_existing=skip_existing)
                        if saved_ep:
                            download_file(str(thumb), scenes_dir / f"scene_{ep_idx:02d}", ".jpg", skip_existing=skip_existing)
                            saved_episodes.append({"episode": ep_idx, "title": ep.get("title"), "file": f"{mid}/episodes/{saved_ep}"})
                            totals["episodes"] += 1

            if saved_episodes:
                record["episode_stills"] = saved_episodes
                record["scene_images_count"] = len(saved_episodes)

        if record.get("sources") or record.get("active_slots"):
            manifest_entries[str(mid)] = record

        if idx % 25 == 0 or idx == len(targets):
            print(f"Progress {idx}/{len(targets)} | Batch totals: {totals}")

    manifest = {
        "updated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "quality": args.quality,
        "mapping_source": args.mapping_url,
        "total_indexed": len(manifest_entries),
        "last_batch_totals": totals,
        "entries": manifest_entries,
    }
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"Done. Indexed {len(manifest_entries):,} anime entries in {manifest_path}.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
