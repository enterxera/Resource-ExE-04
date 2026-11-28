import 'dotenv/config';
import express from 'express';
import fs from 'fs/promises';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { promisify } from 'util';
import zlib from 'zlib';

const gunzip = promisify(zlib.gunzip);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DATA_DIR = path.resolve(__dirname, 'data');
const ASSETS_DIR = path.join(DATA_DIR, 'assets');
const ASSETS_MANIFEST_PATH = path.join(ASSETS_DIR, 'manifest.json');
const UI_SELECTIONS_PATH = path.join(ASSETS_DIR, 'ui_selections.json');
const LOCAL_MAPPING_GZ_PATH = path.join(DATA_DIR, 'anime_merged.json.gz');
const LOCAL_MAPPING_JSON_PATH = path.join(DATA_DIR, 'anime_merged.json');

const UPSTREAM_MAPPING_URL =
  'https://raw.githubusercontent.com/enterxera/Resource-ExE-03/main/data/anime_merged.json.gz';
const UPSTREAM_JSON_URL =
  'https://raw.githubusercontent.com/enterxera/Resource-ExE-03/main/data/anime_merged.json';

const MAX_ASSET_BYTES = 25 * 1024 * 1024;

interface RawAnimeEntry {
  mal_id?: number;
  anilist_id?: number | null;
  themoviedb_id?: unknown;
  tmdb_season?: number | null;
  title_english?: string | null;
  title_romaji?: string | null;
  title_native?: string | null;
  format?: string | null;
  cover_image?: string | null;
  season_year?: number | null;
  air_date?: string | null;
  members?: number | null;
  popularity?: number | null;
  relations?: Array<{ mal_id?: number; relation_type?: string }>;
  [key: string]: unknown;
}

let cachedLocalByMal: Map<number, RawAnimeEntry> | null = null;
let loadingCatalogPromise: Promise<Map<number, RawAnimeEntry>> | null = null;

async function getLocalCatalogMap(): Promise<Map<number, RawAnimeEntry>> {
  if (cachedLocalByMal) return cachedLocalByMal;
  if (loadingCatalogPromise) return loadingCatalogPromise;

  loadingCatalogPromise = (async () => {
    try {
      let rawJson = '';
      try {
        rawJson = await fs.readFile(LOCAL_MAPPING_JSON_PATH, 'utf-8');
      } catch {
        try {
          const gzBuf = await fs.readFile(LOCAL_MAPPING_GZ_PATH);
          rawJson = (await gunzip(gzBuf)).toString('utf-8');
        } catch {
          try {
            const resp = await fetch(UPSTREAM_JSON_URL);
            if (resp.ok) {
              rawJson = await resp.text();
              await fs.mkdir(DATA_DIR, { recursive: true });
              await fs.writeFile(LOCAL_MAPPING_JSON_PATH, rawJson);
            } else {
              throw new Error(`Upstream JSON HTTP ${resp.status}`);
            }
          } catch {
            const resp = await fetch(UPSTREAM_MAPPING_URL);
            if (!resp.ok) throw new Error(`Upstream HTTP ${resp.status}`);
            const ab = await resp.arrayBuffer();
            await fs.mkdir(DATA_DIR, { recursive: true });
            await fs.writeFile(LOCAL_MAPPING_GZ_PATH, Buffer.from(ab));
            rawJson = (await gunzip(Buffer.from(ab))).toString('utf-8');
          }
        }
      }

      const list = JSON.parse(rawJson) as RawAnimeEntry[];
      const map = new Map<number, RawAnimeEntry>();
      for (const item of list) {
        if (item && typeof item.mal_id === 'number' && !map.has(item.mal_id)) {
          map.set(item.mal_id, item);
        }
      }
      cachedLocalByMal = map;
      return map;
    } finally {
      loadingCatalogPromise = null;
    }
  })();

  return loadingCatalogPromise;
}

function validateMalId(raw: unknown): number | null {
  const str = String(raw ?? '').trim();
  if (!/^\d{1,8}$/.test(str)) return null;
  const parsed = Number.parseInt(str, 10);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 50_000_000) return null;
  return parsed;
}

function isPrivateOrBlockedHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (
    h === 'localhost' ||
    h === '0.0.0.0' ||
    h === '::1' ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    h.endsWith('.localhost')
  ) {
    return true;
  }
  // IPv4 private / loopback / link-local / CGNAT checks
  const ipv4Match = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  // IPv6 ULA / link-local
  if (h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80')) {
    return true;
  }
  return false;
}

function validateSafeAssetUrl(raw: unknown): URL | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    if (isPrivateOrBlockedHost(parsed.hostname)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function safeResolveUnder(baseDir: string, ...segments: string[]): string | null {
  const resolved = path.resolve(baseDir, ...segments);
  const prefix = baseDir.endsWith(path.sep) ? baseDir : `${baseDir}${path.sep}`;
  if (!resolved.startsWith(prefix)) return null;
  return resolved;
}

function extFromContentTypeOrUrl(contentType: string, urlStr: string, fallback = '.jpg'): string {
  const ct = (contentType || '').toLowerCase();
  if (ct.includes('png')) return '.png';
  if (ct.includes('webp')) return '.webp';
  if (ct.includes('jpeg') || ct.includes('jpg')) return '.jpg';
  const match = urlStr.toLowerCase().match(/\.(png|webp|jpe?g)(?:\?|$)/);
  if (match) return match[1] === 'jpeg' ? '.jpg' : `.${match[1]}`;
  return fallback;
}

async function resolveAssetInputBuffer(
  rawUrl: unknown,
  fallbackExt = '.jpg'
): Promise<{ buffer: Buffer; contentType: string; ext: string } | null> {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  const trimmed = rawUrl.trim();

  // Handle local relative asset paths (e.g. ./data/assets/1/custom/banner.png)
  if (trimmed.startsWith('./data/assets/') || trimmed.startsWith('/data/assets/')) {
    const rel = trimmed.replace(/^\.?\/data\/assets\//, '');
    const resolved = safeResolveUnder(ASSETS_DIR, rel);
    if (!resolved) return null;
    try {
      const buf = await fs.readFile(resolved);
      const ext = path.extname(resolved).toLowerCase() || fallbackExt;
      const contentType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
      return { buffer: buf, contentType, ext };
    } catch {
      return null;
    }
  }

  // Handle data:image/... URLs
  const dataMatch = trimmed.match(/^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/i);
  if (dataMatch) {
    const ext = dataMatch[1].toLowerCase() === 'jpeg' ? '.jpg' : `.${dataMatch[1].toLowerCase()}`;
    const buf = Buffer.from(dataMatch[2], 'base64');
    if (buf.byteLength < 50 || buf.byteLength > MAX_ASSET_BYTES) return null;
    const contentType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
    return { buffer: buf, contentType, ext };
  }

  const safeUrl = validateSafeAssetUrl(trimmed);
  if (!safeUrl) return null;
  return fetchSafeAssetBuffer(safeUrl, fallbackExt);
}

async function fetchSafeAssetBuffer(
  initialUrl: URL,
  fallbackExt = '.jpg'
): Promise<{ buffer: Buffer; contentType: string; ext: string } | null> {
  let currentUrl: URL = initialUrl;
  for (let hop = 0; hop < 4; hop += 1) {
    const resp = await fetch(currentUrl.toString(), {
      redirect: 'manual',
      signal: AbortSignal.timeout(20000),
      headers: {
        'User-Agent': 'ClixAnimeAssetsDownloader/2.0 (Official MAL CDN + AniList + TMDB; not Jikan)',
        Accept: 'image/png,image/webp,image/jpeg,image/*,*/*;q=0.8',
      },
    });
    if (resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers.get('location');
      const nextUrl = loc ? validateSafeAssetUrl(new URL(loc, currentUrl).toString()) : null;
      if (!nextUrl) return null;
      currentUrl = nextUrl;
      continue;
    }
    if (!resp.ok) return null;
    const contentType = (resp.headers.get('content-type') || '').toLowerCase();
    if (contentType && !contentType.startsWith('image/')) return null;

    const declaredLength = Number.parseInt(resp.headers.get('content-length') || '0', 10);
    if (declaredLength > MAX_ASSET_BYTES) return null;

    const ab = await resp.arrayBuffer();
    if (ab.byteLength < 200 || ab.byteLength > MAX_ASSET_BYTES) return null;

    const ext = extFromContentTypeOrUrl(contentType, currentUrl.toString(), fallbackExt);
    return { buffer: Buffer.from(ab), contentType: contentType || 'image/jpeg', ext };
  }
  return null;
}

function extractPrimaryTmdb(tmdbVal: unknown): { mediaType: 'tv' | 'movie'; tmdbId: number } | null {
  if (!tmdbVal) return null;
  if (typeof tmdbVal === 'number' && tmdbVal > 0) return { mediaType: 'tv', tmdbId: tmdbVal };
  if (typeof tmdbVal === 'object' && !Array.isArray(tmdbVal)) {
    const obj = tmdbVal as Record<string, unknown>;
    const tv = Array.isArray(obj.tv) ? obj.tv[0] : obj.tv;
    if (typeof tv === 'number' && tv > 0) return { mediaType: 'tv', tmdbId: tv };
    const mv = Array.isArray(obj.movie) ? obj.movie[0] : obj.movie;
    if (typeof mv === 'number' && mv > 0) return { mediaType: 'movie', tmdbId: mv };
  }
  return null;
}

function getOfficialMalCoverCandidates(rawUrl: string | null | undefined): string[] {
  if (!rawUrl || typeof rawUrl !== 'string') return [];
  const u = rawUrl.trim();
  if (!u.includes('cdn.myanimelist.net')) return [u];

  const candidates: string[] = [];
  if (/[vt]\.jpg(?:\?|$)/i.test(u)) {
    candidates.push(u.replace(/[vt]\.jpg/i, 'l.jpg'));
    candidates.push(u.replace(/[vt]\.jpg/i, '.jpg'));
  } else if (!u.endsWith('l.jpg')) {
    candidates.push(u.replace(/\.jpg(?:\?|$)/i, 'l.jpg'));
  }
  candidates.push(u);
  return Array.from(new Set(candidates));
}

async function fetchAllAniListMedia(malId: number): Promise<any | null> {
  const initialQuery = `
    query ($idMal: Int) {
      Media(idMal: $idMal, type: ANIME) {
        id
        bannerImage
        coverImage { extraLarge large }
        c1: characters(sort: [ROLE, FAVOURITES_DESC], page: 1, perPage: 25) {
          pageInfo { hasNextPage }
          edges {
            role
            node { id name { full native } image { large } }
            voiceActors(sort: [LANGUAGE, FAVOURITES_DESC]) {
              id languageV2 name { full native } image { large }
            }
          }
        }
        c2: characters(sort: [ROLE, FAVOURITES_DESC], page: 2, perPage: 25) {
          pageInfo { hasNextPage }
          edges {
            role
            node { id name { full native } image { large } }
            voiceActors(sort: [LANGUAGE, FAVOURITES_DESC]) {
              id languageV2 name { full native } image { large }
            }
          }
        }
        s1: staff(sort: [RELEVANCE, FAVOURITES_DESC], page: 1, perPage: 25) {
          pageInfo { hasNextPage }
          edges {
            role
            node { id name { full native } image { large } primaryOccupations }
          }
        }
        s2: staff(sort: [RELEVANCE, FAVOURITES_DESC], page: 2, perPage: 25) {
          pageInfo { hasNextPage }
          edges {
            role
            node { id name { full native } image { large } primaryOccupations }
          }
        }
        relations {
          edges {
            relationType
            node {
              id idMal title { romaji english } format seasonYear
              coverImage { extraLarge large }
            }
          }
        }
        streamingEpisodes { title thumbnail url site }
      }
    }
  `;

  const resp = await fetch('https://graphql.anilist.co', {
    method: 'POST',
    signal: AbortSignal.timeout(15000),
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent': 'ClixAnimeAssetsDownloader/2.0',
    },
    body: JSON.stringify({ query: initialQuery, variables: { idMal: malId } }),
  });
  if (!resp.ok) return null;
  const payload = (await resp.json()) as any;
  const media = payload.data?.Media ?? null;
  if (!media) return null;

  const allCharEdges = [...(media.c1?.edges || []), ...(media.c2?.edges || [])];
  const allStaffEdges = [...(media.s1?.edges || []), ...(media.s2?.edges || [])];

  let charHasNext = Boolean(media.c2?.pageInfo?.hasNextPage);
  let staffHasNext = Boolean(media.s2?.pageInfo?.hasNextPage);
  let page = 3;

  while ((charHasNext || staffHasNext) && page <= 30) {
    const parts: string[] = [];
    if (charHasNext) {
      parts.push(`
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
      `);
    }
    if (staffHasNext) {
      parts.push(`
        staff(sort: [RELEVANCE, FAVOURITES_DESC], page: $page, perPage: 25) {
          pageInfo { hasNextPage }
          edges {
            role
            node { id name { full native } image { large } primaryOccupations }
          }
        }
      `);
    }
    const pageQuery = `query ($idMal: Int, $page: Int) { Media(idMal: $idMal, type: ANIME) { ${parts.join('\n')} } }`;
    try {
      const pResp = await fetch('https://graphql.anilist.co', {
        method: 'POST',
        signal: AbortSignal.timeout(12000),
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': 'ClixAnimeAssetsDownloader/2.0',
        },
        body: JSON.stringify({ query: pageQuery, variables: { idMal: malId, page } }),
      });
      if (!pResp.ok) break;
      const pJson = (await pResp.json()) as any;
      const pMedia = pJson.data?.Media;
      if (!pMedia) break;
      if (charHasNext) {
        allCharEdges.push(...(pMedia.characters?.edges || []));
        charHasNext = Boolean(pMedia.characters?.pageInfo?.hasNextPage);
      }
      if (staffHasNext) {
        allStaffEdges.push(...(pMedia.staff?.edges || []));
        staffHasNext = Boolean(pMedia.staff?.pageInfo?.hasNextPage);
      }
      page += 1;
    } catch {
      break;
    }
  }

  media._allCharEdges = allCharEdges;
  media._allStaffEdges = allStaffEdges;
  return media;
}

async function scanSavedAnimeSources(malId: number) {
  const animeDir = safeResolveUnder(ASSETS_DIR, String(malId));
  const saved: {
    active: { poster?: string; backdrop?: string; banner?: string; logo?: string };
    mal: { poster?: string };
    anilist: { cover?: string; banner?: string; avatars?: Array<{ name: string; url: string; file: string }> };
    tmdb: { poster?: string; backdrop?: string; logo?: string };
    custom: { poster?: string; backdrop?: string; banner?: string; logo?: string };
    seasons: Array<{ file: string; url: string }>;
    episodes: Array<{ file: string; url: string }>;
  } = {
    active: {},
    mal: {},
    anilist: {},
    tmdb: {},
    custom: {},
    seasons: [],
    episodes: [],
  };

  if (!animeDir) return saved;

  const activeDir = safeResolveUnder(animeDir, 'active');
  if (activeDir) {
    try {
      const files = await fs.readdir(activeDir);
      for (const slot of ['poster', 'backdrop', 'banner', 'logo'] as const) {
        const match = files.find((f) => new RegExp(`^${slot}\\.(jpg|png|webp)$`, 'i').test(f));
        if (match) saved.active[slot] = `./data/assets/${malId}/active/${match}`;
      }
    } catch {
      // no active folder
    }
  }

  const malDir = safeResolveUnder(animeDir, 'mal');
  if (malDir) {
    try {
      const files = await fs.readdir(malDir);
      const posterMatch = files.find((f) => /^poster\.(jpg|png|webp)$/i.test(f));
      if (posterMatch) saved.mal.poster = `./data/assets/${malId}/mal/${posterMatch}`;
    } catch {
      // no mal folder
    }
  }

  const alDir = safeResolveUnder(animeDir, 'anilist');
  if (alDir) {
    try {
      const files = await fs.readdir(alDir);
      const coverMatch = files.find((f) => /^cover\.(jpg|png|webp)$/i.test(f));
      if (coverMatch) saved.anilist.cover = `./data/assets/${malId}/anilist/${coverMatch}`;
      const bannerMatch = files.find((f) => /^banner\.(jpg|png|webp)$/i.test(f));
      if (bannerMatch) saved.anilist.banner = `./data/assets/${malId}/anilist/${bannerMatch}`;

      const avDir = safeResolveUnder(alDir, 'avatars');
      if (avDir) {
        try {
          const avFiles = (await fs.readdir(avDir))
            .filter((f) => /\.(jpg|png|webp)$/i.test(f))
            .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
          if (avFiles.length > 0) {
            saved.anilist.avatars = avFiles.map((file, idx) => ({
              name: `Character ${idx + 1}`,
              url: `./data/assets/${malId}/anilist/avatars/${file}`,
              file: `${malId}/anilist/avatars/${file}`,
            }));
          }
        } catch {
          // no avatars
        }
      }
    } catch {
      // no anilist folder
    }
  }

  const tmdbDir = safeResolveUnder(animeDir, 'tmdb');
  if (tmdbDir) {
    try {
      const files = await fs.readdir(tmdbDir);
      const posterMatch = files.find((f) => /^poster\.(jpg|png|webp)$/i.test(f));
      if (posterMatch) saved.tmdb.poster = `./data/assets/${malId}/tmdb/${posterMatch}`;
      const bdMatch = files.find((f) => /^backdrop\.(jpg|png|webp)$/i.test(f));
      if (bdMatch) saved.tmdb.backdrop = `./data/assets/${malId}/tmdb/${bdMatch}`;
      const logoMatch = files.find((f) => /^logo\.(png|webp)$/i.test(f));
      if (logoMatch) saved.tmdb.logo = `./data/assets/${malId}/tmdb/${logoMatch}`;
    } catch {
      // no tmdb folder
    }
  }

  const customDir = safeResolveUnder(animeDir, 'custom');
  if (customDir) {
    try {
      const files = await fs.readdir(customDir);
      for (const slot of ['poster', 'backdrop', 'banner', 'logo'] as const) {
        const match = files.find((f) => new RegExp(`^${slot}\\.(jpg|png|webp)$`, 'i').test(f));
        if (match) saved.custom[slot] = `./data/assets/${malId}/custom/${match}`;
      }
    } catch {
      // no custom folder
    }
  }

  const seasonsDir = safeResolveUnder(animeDir, 'seasons');
  if (seasonsDir) {
    try {
      const files = await fs.readdir(seasonsDir);
      saved.seasons = files
        .filter((f) => /\.(jpg|png|webp)$/i.test(f))
        .map((f) => ({ file: `${malId}/seasons/${f}`, url: `./data/assets/${malId}/seasons/${f}` }));
    } catch {
      // no seasons
    }
  }

  const episodesDir = safeResolveUnder(animeDir, 'episodes');
  if (episodesDir) {
    try {
      const files = await fs.readdir(episodesDir);
      saved.episodes = files
        .filter((f) => /\.(jpg|png|webp)$/i.test(f))
        .map((f) => ({ file: `${malId}/episodes/${f}`, url: `./data/assets/${malId}/episodes/${f}` }));
    } catch {
      // no episodes
    }
  }

  return saved;
}

async function readActiveSlots(malId: number) {
  const animeDir = safeResolveUnder(ASSETS_DIR, String(malId));
  if (!animeDir) return null;
  const filePath = path.join(animeDir, 'active_slots.json');
  try {
    const raw = await fs.readFile(filePath, 'utf-8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function writeActiveSlots(malId: number, slots: Record<string, unknown>) {
  const animeDir = safeResolveUnder(ASSETS_DIR, String(malId));
  if (!animeDir) return;
  await fs.mkdir(animeDir, { recursive: true });
  const filePath = path.join(animeDir, 'active_slots.json');
  await fs.writeFile(filePath, `${JSON.stringify(slots, null, 2)}\n`, 'utf-8');
}

async function readUiSelections(): Promise<Record<string, any>> {
  try {
    const raw = await fs.readFile(UI_SELECTIONS_PATH, 'utf-8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {
      runConfig: {
        sources: 'all',
        quality: 'original',
        limit: '250',
        offset: '0',
        mal_ids: '',
        logo_langs: 'en,ja',
        save_target: 'repo',
        selected_mal_ids: [],
      },
      animeOverrides: {},
    };
  }
}

async function writeUiSelections(data: Record<string, any>) {
  await fs.mkdir(ASSETS_DIR, { recursive: true });
  const payload = {
    ...data,
    updatedAt: new Date().toISOString(),
  };
  await fs.writeFile(UI_SELECTIONS_PATH, `${JSON.stringify(payload, null, 2)}\n`, 'utf-8');
  return payload;
}

async function syncAnimeOverrideIntoUiSelections(malId: number, slots: Record<string, unknown>) {
  const current = await readUiSelections();
  const animeOverrides = { ...(current.animeOverrides || {}) };
  animeOverrides[String(malId)] = slots;
  await writeUiSelections({
    ...current,
    animeOverrides,
  });
}

async function readManifest(): Promise<Record<string, any>> {
  try {
    const raw = await fs.readFile(ASSETS_MANIFEST_PATH, 'utf-8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {
    // ignore
  }
  return {
    updated_at: new Date().toISOString(),
    mapping_source: UPSTREAM_MAPPING_URL,
    total_indexed: 0,
    entries: {},
  };
}

async function writeManifestEntry(malId: number, record: Record<string, any>) {
  await fs.mkdir(ASSETS_DIR, { recursive: true });
  const manifest = await readManifest();
  const entries = { ...(manifest.entries || {}) };
  entries[String(malId)] = record;
  const next = {
    ...manifest,
    updated_at: new Date().toISOString(),
    total_indexed: Object.keys(entries).length,
    entries,
  };
  await fs.writeFile(ASSETS_MANIFEST_PATH, `${JSON.stringify(next, null, 2)}\n`, 'utf-8');
}

function parseRepoSlug(rawSlug: unknown): { owner: string; repo: string } | null {
  const cleaned = String(rawSlug || '')
    .trim()
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '');
  const parts = cleaned.split('/').filter(Boolean);
  if (parts.length !== 2) return null;
  if (!/^[a-zA-Z0-9._-]+$/.test(parts[0]) || !/^[a-zA-Z0-9._-]+$/.test(parts[1])) return null;
  return { owner: parts[0], repo: parts[1] };
}

async function githubPutFile(
  owner: string,
  repo: string,
  branch: string,
  repoPath: string,
  contentBuffer: Buffer,
  commitMessage: string,
  token: string
) {
  const apiUrl = `https://api.github.com/repos/${owner}/${repo}/contents/${repoPath}`;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'AnimeMediaAssetsHub/2.0',
    'Content-Type': 'application/json',
  };

  let existingSha: string | undefined;
  const getResp = await fetch(`${apiUrl}?ref=${encodeURIComponent(branch)}`, { headers });
  if (getResp.ok) {
    const existing = (await getResp.json()) as { sha?: string };
    existingSha = existing.sha;
  }

  const putResp = await fetch(apiUrl, {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      message: commitMessage,
      content: contentBuffer.toString('base64'),
      branch,
      ...(existingSha ? { sha: existingSha } : {}),
    }),
  });
  if (!putResp.ok) {
    const errText = await putResp.text();
    throw new Error(`GitHub commit failed for ${repoPath} (${putResp.status}): ${errText}`);
  }
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '50mb' }));

  app.use('/data', express.static(DATA_DIR));

  // 0. Serve Raw anime_merged.json
  app.get('/api/anime-catalog', async (_req, res) => {
    try {
      try {
        await fs.access(LOCAL_MAPPING_JSON_PATH);
        res.setHeader('Content-Type', 'application/json');
        return res.sendFile(LOCAL_MAPPING_JSON_PATH);
      } catch {
        const catalog = await getLocalCatalogMap();
        return res.json(Array.from(catalog.values()));
      }
    } catch {
      return res.status(500).json({ error: 'Failed to stream catalog.' });
    }
  });

  // 0b. UI Selections persistence (read & write)
  app.get('/api/ui-selections', async (_req, res) => {
    try {
      const data = await readUiSelections();
      return res.json(data);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to read UI selections.';
      return res.status(500).json({ error: msg });
    }
  });

  app.post('/api/ui-selections', async (req, res) => {
    try {
      const current = await readUiSelections();
      const incomingRun = req.body?.runConfig && typeof req.body.runConfig === 'object' ? req.body.runConfig : null;
      const incomingOverrides =
        req.body?.animeOverrides && typeof req.body.animeOverrides === 'object' ? req.body.animeOverrides : null;

      const mergedOverrides = {
        ...(current.animeOverrides || {}),
        ...(incomingOverrides || {}),
      };

      const saved = await writeUiSelections({
        runConfig: incomingRun ? { ...(current.runConfig || {}), ...incomingRun } : current.runConfig || {},
        animeOverrides: mergedOverrides,
      });

      if (incomingOverrides) {
        for (const [midKey, slotsVal] of Object.entries(incomingOverrides)) {
          const mid = validateMalId(midKey);
          if (mid && slotsVal && typeof slotsVal === 'object') {
            await writeActiveSlots(mid, slotsVal as Record<string, unknown>);
          }
        }
      }

      return res.json({ ok: true, data: saved });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save UI selections.';
      return res.status(500).json({ error: msg });
    }
  });

  // 1. Comprehensive Anime Assets API (NO arbitrary limits on cast, staff, posters, backdrops, logos, episodes)
  app.get('/api/anime-assets/:malId', async (req, res) => {
    const malId = validateMalId(req.params.malId);
    if (!malId) {
      return res.status(400).json({ error: 'Provide a valid positive MAL ID.' });
    }

    try {
      const catalog = await getLocalCatalogMap();
      const entry = catalog.get(malId);
      if (!entry) {
        return res.status(404).json({ error: `MAL ID ${malId} not found in mapping dataset.` });
      }

      const [saved, activeStored, uiSelections] = await Promise.all([
        scanSavedAnimeSources(malId),
        readActiveSlots(malId),
        readUiSelections(),
      ]);

      const storedSlots = activeStored || uiSelections?.animeOverrides?.[String(malId)] || null;

      const tmdbPair = extractPrimaryTmdb(entry.themoviedb_id);
      const apiKey = String(req.query?.tmdbApiKey || '').trim() || (process.env.TMDB_API_KEY || '').trim();

      const anilistPromise = (async () => {
        try {
          return await fetchAllAniListMedia(malId);
        } catch {
          return null;
        }
      })();

      const tmdbPromise = (async () => {
        if (!apiKey || !tmdbPair) return null;
        try {
          const imagesUrl = new URL(`https://api.themoviedb.org/3/${tmdbPair.mediaType}/${tmdbPair.tmdbId}/images`);
          imagesUrl.searchParams.set('api_key', apiKey);
          imagesUrl.searchParams.set('include_image_language', 'en,ja,null');

          const resp = await fetch(imagesUrl.toString(), {
            signal: AbortSignal.timeout(12000),
            headers: { Accept: 'application/json' },
          });
          const imagesData = resp.ok ? ((await resp.json()) as Record<string, any>) : {};

          let seasonsData: any = null;
          const allSeasonEpisodes: any[] = [];
          let creditsData: any = null;

          if (tmdbPair.mediaType === 'tv') {
            try {
              const tvUrl = `https://api.themoviedb.org/3/tv/${tmdbPair.tmdbId}?api_key=${apiKey}`;
              const tvResp = await fetch(tvUrl, { signal: AbortSignal.timeout(10000) });
              if (tvResp.ok) seasonsData = await tvResp.json();

              const seasonNums = new Set<number>();
              if (Array.isArray(seasonsData?.seasons)) {
                for (const s of seasonsData.seasons) {
                  if (typeof s?.season_number === 'number' && s.season_number >= 1) {
                    seasonNums.add(s.season_number);
                  }
                }
              }
              if (seasonNums.size === 0) {
                seasonNums.add(Number(entry.tmdb_season || 1));
              }

              const seasonResults = await Promise.all(
                Array.from(seasonNums)
                  .sort((a, b) => a - b)
                  .map(async (sNum) => {
                    try {
                      const seasonUrl = `https://api.themoviedb.org/3/tv/${tmdbPair.tmdbId}/season/${sNum}?api_key=${apiKey}`;
                      const sResp = await fetch(seasonUrl, { signal: AbortSignal.timeout(10000) });
                      if (!sResp.ok) return null;
                      return (await sResp.json()) as any;
                    } catch {
                      return null;
                    }
                  })
              );

              for (const sData of seasonResults) {
                if (sData?.episodes) {
                  for (const ep of sData.episodes) {
                    allSeasonEpisodes.push({
                      ...ep,
                      _seasonNumber: sData.season_number,
                    });
                  }
                }
              }
            } catch {
              // ignore optional tv details error
            }
          }

          try {
            const credUrl = `https://api.themoviedb.org/3/${tmdbPair.mediaType}/${tmdbPair.tmdbId}/credits?api_key=${apiKey}`;
            const cResp = await fetch(credUrl, { signal: AbortSignal.timeout(10000) });
            if (cResp.ok) creditsData = await cResp.json();
          } catch {
            // ignore optional credits error
          }

          return {
            images: imagesData,
            seasons: seasonsData,
            seasonEpisodes: allSeasonEpisodes,
            credits: creditsData,
          };
        } catch {
          return null;
        }
      })();

      const [alMedia, tmdbResult] = await Promise.all([anilistPromise, tmdbPromise]);
      const tmdbImgs = tmdbResult?.images;

      // 1. Official MAL
      const malCandidates = getOfficialMalCoverCandidates(entry.cover_image);
      const malPosterUrl = malCandidates[0] || (typeof entry.cover_image === 'string' ? entry.cover_image : null);

      // 2. AniList
      const alCoverUrl = alMedia?.coverImage?.extraLarge || alMedia?.coverImage?.large || null;
      const alBannerUrl = alMedia?.bannerImage || null;

      // Extract ALL paired characters + voice actors (NO limit)
      const rawCharEdges = alMedia?._allCharEdges || [
        ...(alMedia?.c1?.edges || []),
        ...(alMedia?.c2?.edges || []),
      ];
      const seenChars = new Set<number>();
      const voiceActors: Array<any> = [];
      for (const edge of rawCharEdges) {
        if (!edge?.node?.id || seenChars.has(edge.node.id)) continue;
        const charImg = edge.node.image?.large || '';
        const vaList = Array.isArray(edge.voiceActors) ? edge.voiceActors : [];
        const jpVa = vaList.find((v: any) => String(v?.languageV2 || '').toLowerCase() === 'japanese') || vaList[0];
        const vaImg = jpVa?.image?.large || '';
        const hasValidCharImg = Boolean(charImg && !charImg.includes('default.jpg'));
        const hasValidVaImg = Boolean(vaImg && !vaImg.includes('default.jpg'));
        if (!hasValidCharImg && !hasValidVaImg) continue;

        seenChars.add(edge.node.id);
        voiceActors.push({
          characterId: edge.node.id,
          characterName: edge.node.name?.full || 'Character',
          characterNativeName: edge.node.name?.native,
          characterImage: charImg || vaImg,
          characterRole: edge.role || 'MAIN',
          actorId: jpVa?.id,
          actorName: jpVa?.name?.full,
          actorNativeName: jpVa?.name?.native,
          actorImage: vaImg || undefined,
          allVoiceActors: vaList.map((v: any) => ({
            id: v.id,
            name: v.name?.full,
            nativeName: v.name?.native,
            image: v.image?.large,
            language: v.languageV2,
          })),
        });
      }

      // Extract ALL production staff members (NO limit)
      const rawStaffEdges = alMedia?._allStaffEdges || [
        ...(alMedia?.s1?.edges || []),
        ...(alMedia?.s2?.edges || []),
      ];
      const seenStaff = new Set<number>();
      const staff: Array<any> = [];
      for (const edge of rawStaffEdges) {
        if (!edge?.node?.id || seenStaff.has(edge.node.id)) continue;
        const stImg = edge.node.image?.large || '';
        if (!stImg || stImg.includes('default.jpg')) continue;
        seenStaff.add(edge.node.id);
        staff.push({
          id: edge.node.id,
          name: edge.node.name?.full || 'Staff',
          nativeName: edge.node.name?.native,
          role: edge.role || 'Staff',
          image: stImg,
          occupations: edge.node.primaryOccupations || [],
        });
      }

      // 3. Season Posters (ALL)
      const seasonPosters: Array<any> = [];
      if (tmdbResult?.seasons?.seasons) {
        for (const s of tmdbResult.seasons.seasons) {
          if (s.poster_path) {
            seasonPosters.push({
              id: `tmdb-season-${s.season_number}`,
              seasonNumber: s.season_number,
              title: s.name || `Season ${s.season_number}`,
              posterUrl: `https://image.tmdb.org/t/p/original${s.poster_path}`,
              previewUrl: `https://image.tmdb.org/t/p/w780${s.poster_path}`,
              source: 'tmdb',
            });
          }
        }
      }

      if (alMedia?.relations?.edges) {
        for (const edge of alMedia.relations.edges) {
          const relType = edge.relationType;
          const node = edge.node;
          if (['SEQUEL', 'PREQUEL', 'SIDE_STORY', 'PARENT_STORY'].includes(relType) && node?.coverImage?.extraLarge) {
            seasonPosters.push({
              id: `al-relation-${node.id}`,
              title: node.title?.romaji || node.title?.english || 'Related Season',
              posterUrl: node.coverImage.extraLarge,
              previewUrl: node.coverImage.extraLarge || node.coverImage.large,
              relationType: relType,
              malId: node.idMal,
              year: node.seasonYear,
              source: 'anilist',
            });
          }
        }
      }

      // 4. Episode Stills (ALL across all seasons)
      const episodeStills: Array<any> = [];
      if (Array.isArray(tmdbResult?.seasonEpisodes) && tmdbResult.seasonEpisodes.length > 0) {
        for (const ep of tmdbResult.seasonEpisodes) {
          if (ep.still_path) {
            episodeStills.push({
              episodeNumber: ep.episode_number,
              seasonNumber: ep._seasonNumber,
              title: ep.name || `Episode ${ep.episode_number}`,
              thumbnail: `https://image.tmdb.org/t/p/original${ep.still_path}`,
              previewThumbnail: `https://image.tmdb.org/t/p/w500${ep.still_path}`,
              airDate: ep.air_date,
              overview: ep.overview,
              source: 'tmdb',
            });
          }
        }
      }

      if (alMedia?.streamingEpisodes && episodeStills.length === 0) {
        alMedia.streamingEpisodes.forEach((ep: any, idx: number) => {
          if (ep.thumbnail) {
            episodeStills.push({
              episodeNumber: idx + 1,
              title: ep.title || `Episode ${idx + 1}`,
              thumbnail: ep.thumbnail,
              previewThumbnail: ep.thumbnail,
              site: ep.site,
              source: 'anilist',
            });
          }
        });
      }

      // 5. TMDB Multi-Language Logos, Backdrops, Posters (NO slicing limits!)
      const tmdbPosters: Array<any> = (tmdbImgs?.posters || []).map((p: any, idx: number) => ({
        id: `tmdb-poster-${idx}`,
        url: `https://image.tmdb.org/t/p/original${p.file_path}`,
        previewUrl: `https://image.tmdb.org/t/p/w780${p.file_path}`,
        source: 'tmdb',
        language: p.iso_639_1 || 'null',
        width: p.width,
        height: p.height,
      }));

      const tmdbBackdrops: Array<any> = (tmdbImgs?.backdrops || []).map((b: any, idx: number) => ({
        id: `tmdb-bd-${idx}`,
        url: `https://image.tmdb.org/t/p/original${b.file_path}`,
        previewUrl: `https://image.tmdb.org/t/p/w1280${b.file_path}`,
        width: b.width,
        height: b.height,
        voteAverage: b.vote_average,
      }));

      const tmdbLogos: Array<any> = (tmdbImgs?.logos || []).map((l: any, idx: number) => {
        const lang = (l.iso_639_1 || '').toLowerCase();
        const langLabel =
          lang === 'en'
            ? 'English'
            : lang === 'ja'
            ? 'Japanese'
            : lang
            ? lang.toUpperCase()
            : 'Textless / Neutral';
        return {
          id: `tmdb-logo-${idx}`,
          url: `https://image.tmdb.org/t/p/original${l.file_path}`,
          previewUrl: `https://image.tmdb.org/t/p/w500${l.file_path}`,
          language: lang || 'neutral',
          languageLabel: langLabel,
          width: l.width,
          height: l.height,
          voteAverage: l.vote_average,
        };
      });

      const defaultPoster =
        saved.active.poster ||
        saved.custom.poster ||
        saved.tmdb.poster ||
        saved.anilist.cover ||
        saved.mal.poster ||
        tmdbPosters[0]?.previewUrl ||
        alCoverUrl ||
        malPosterUrl ||
        '';

      const defaultBackdrop =
        saved.active.backdrop ||
        saved.custom.backdrop ||
        saved.tmdb.backdrop ||
        tmdbBackdrops[0]?.previewUrl ||
        '';

      const defaultBanner =
        saved.active.banner ||
        saved.custom.banner ||
        saved.anilist.banner ||
        alBannerUrl ||
        '';

      const defaultLogo =
        saved.active.logo ||
        saved.custom.logo ||
        saved.tmdb.logo ||
        tmdbLogos[0]?.previewUrl ||
        '';

      const activeSlots = {
        posterUrl: storedSlots?.posterUrl ?? defaultPoster,
        backdropUrl: storedSlots?.backdropUrl ?? defaultBackdrop,
        bannerUrl: storedSlots?.bannerUrl ?? defaultBanner,
        logoUrl: storedSlots?.logoUrl ?? defaultLogo,
        avatarOverrides: storedSlots?.avatarOverrides || {},
        staffOverrides: storedSlots?.staffOverrides || {},
      };

      return res.json({
        mal_id: malId,
        title: entry.title_english || entry.title_romaji || `Anime #${malId}`,
        serverAssetsWritable: true,
        activeSlots,
        seasonPosters,
        episodeStills,
        sources: {
          mal: {
            source_name: 'Official MyAnimeList CDN',
            is_official_mal: true,
            jikan_used: false,
            poster: malPosterUrl,
            saved: saved.mal,
          },
          anilist: {
            source_name: 'AniList GraphQL',
            cover: alCoverUrl,
            banner: alBannerUrl,
            voiceActors,
            staff,
            saved: saved.anilist,
          },
          tmdb: {
            source_name: 'The Movie Database (TMDB API v3)',
            has_api_key: Boolean(apiKey),
            tmdb_pair: tmdbPair,
            posters: tmdbPosters,
            backdrops: tmdbBackdrops,
            logos: tmdbLogos,
            credits: tmdbResult?.credits
              ? {
                  cast: (tmdbResult.credits.cast || []).map((c: any) => ({
                    id: c.id,
                    name: c.name,
                    character: c.character,
                    profileUrl: c.profile_path ? `https://image.tmdb.org/t/p/w185${c.profile_path}` : undefined,
                  })),
                  crew: (tmdbResult.credits.crew || []).map((cr: any) => ({
                    id: cr.id,
                    name: cr.name,
                    job: cr.job,
                    department: cr.department,
                    profileUrl: cr.profile_path ? `https://image.tmdb.org/t/p/w185${cr.profile_path}` : undefined,
                  })),
                }
              : undefined,
            saved: saved.tmdb,
          },
          custom: {
            poster: saved.custom.poster
              ? { dataUrl: saved.custom.poster, filename: 'custom_poster', filesize: 0 }
              : undefined,
            backdrop: saved.custom.backdrop
              ? { dataUrl: saved.custom.backdrop, filename: 'custom_backdrop', filesize: 0 }
              : undefined,
            banner: saved.custom.banner
              ? { dataUrl: saved.custom.banner, filename: 'custom_banner', filesize: 0 }
              : undefined,
            logo: saved.custom.logo
              ? { dataUrl: saved.custom.logo, filename: 'custom_logo', filesize: 0 }
              : undefined,
          },
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to inspect media assets.';
      return res.status(500).json({ error: msg });
    }
  });

  // 2. Custom Upload Endpoint (supports poster, backdrop, banner, logo, avatar, staff_avatar)
  app.post('/api/upload-asset/:malId', async (req, res) => {
    const malId = validateMalId(req.params.malId);
    if (!malId) return res.status(400).json({ error: 'Valid MAL ID required.' });

    const slot = String(req.body?.slot || '').trim().toLowerCase();
    if (!['poster', 'backdrop', 'banner', 'logo', 'avatar', 'staff_avatar'].includes(slot)) {
      return res.status(400).json({ error: 'slot must be poster, backdrop, banner, logo, avatar, or staff_avatar.' });
    }

    const dataUrl = String(req.body?.dataUrl || '');
    const match = dataUrl.match(/^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/i);
    if (!match) {
      return res.status(400).json({ error: 'dataUrl must be a base64 image (PNG, JPEG, WebP).' });
    }

    try {
      const ext = match[1].toLowerCase() === 'jpeg' ? '.jpg' : `.${match[1].toLowerCase()}`;
      const buf = Buffer.from(match[2], 'base64');
      if (buf.byteLength > MAX_ASSET_BYTES) {
        return res.status(400).json({ error: 'Image exceeds maximum limit.' });
      }

      const animeDir = safeResolveUnder(ASSETS_DIR, String(malId));
      if (!animeDir) return res.status(400).json({ error: 'Invalid path.' });
      const customDir = safeResolveUnder(animeDir, 'custom');
      if (!customDir) return res.status(400).json({ error: 'Invalid custom path.' });

      let publicUrl = '';
      const currentActive = (await readActiveSlots(malId)) || {};

      if (slot === 'avatar' || slot === 'staff_avatar') {
        const targetId = String(req.body?.targetId || 'custom').replace(/[^a-zA-Z0-9_-]/g, '');
        const avatarRole = String(req.body?.avatarRole || 'character').replace(/[^a-zA-Z0-9_-]/g, '');
        const avatarsDir = safeResolveUnder(customDir, 'avatars');
        if (!avatarsDir) return res.status(400).json({ error: 'Invalid avatars path.' });
        await fs.mkdir(avatarsDir, { recursive: true });
        const fileName = `${slot === 'staff_avatar' ? 'staff' : avatarRole}_${targetId}${ext}`;
        const targetFile = safeResolveUnder(avatarsDir, fileName);
        if (!targetFile) return res.status(400).json({ error: 'Invalid destination.' });
        await fs.writeFile(targetFile, buf);
        publicUrl = `./data/assets/${malId}/custom/avatars/${fileName}`;

        if (slot === 'avatar') {
          const avOverrides = { ...(currentActive.avatarOverrides || {}) };
          const prev = avOverrides[targetId] || { characterId: Number(targetId) || targetId };
          if (avatarRole === 'actor') {
            avOverrides[targetId] = { ...prev, actorCustomUrl: publicUrl, activeMode: 'actor' };
          } else {
            avOverrides[targetId] = { ...prev, characterCustomUrl: publicUrl, activeMode: 'custom' };
          }
          currentActive.avatarOverrides = avOverrides;
        } else {
          const stOverrides = { ...(currentActive.staffOverrides || {}) };
          const prev = stOverrides[targetId] || { staffId: Number(targetId) || targetId };
          stOverrides[targetId] = { ...prev, customUrl: publicUrl, included: true };
          currentActive.staffOverrides = stOverrides;
        }
      } else {
        await fs.mkdir(customDir, { recursive: true });
        const targetFile = safeResolveUnder(customDir, `${slot}${ext}`);
        if (!targetFile) return res.status(400).json({ error: 'Invalid destination.' });

        await fs.writeFile(targetFile, buf);
        publicUrl = `./data/assets/${malId}/custom/${slot}${ext}`;

        if (slot === 'poster') currentActive.posterUrl = publicUrl;
        if (slot === 'backdrop') currentActive.backdropUrl = publicUrl;
        if (slot === 'banner') currentActive.bannerUrl = publicUrl;
        if (slot === 'logo') currentActive.logoUrl = publicUrl;
      }

      await writeActiveSlots(malId, currentActive);
      await syncAnimeOverrideIntoUiSelections(malId, currentActive);

      return res.json({ ok: true, slot, url: publicUrl, activeSlots: currentActive });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save custom uploaded image.';
      return res.status(500).json({ error: msg });
    }
  });

  // 3. Set Active Slots (including banner, poster, backdrop, logo, avatarOverrides, staffOverrides)
  app.post('/api/set-active-slots/:malId', async (req, res) => {
    const malId = validateMalId(req.params.malId);
    if (!malId) return res.status(400).json({ error: 'Valid MAL ID required.' });

    try {
      const existing = (await readActiveSlots(malId)) || {};
      const slots = {
        posterUrl: req.body?.posterUrl !== undefined ? String(req.body.posterUrl || '') : existing.posterUrl || '',
        backdropUrl:
          req.body?.backdropUrl !== undefined ? String(req.body.backdropUrl || '') : existing.backdropUrl || '',
        bannerUrl: req.body?.bannerUrl !== undefined ? String(req.body.bannerUrl || '') : existing.bannerUrl || '',
        logoUrl: req.body?.logoUrl !== undefined ? String(req.body.logoUrl || '') : existing.logoUrl || '',
        avatarOverrides:
          req.body?.avatarOverrides && typeof req.body.avatarOverrides === 'object'
            ? req.body.avatarOverrides
            : existing.avatarOverrides || {},
        staffOverrides:
          req.body?.staffOverrides && typeof req.body.staffOverrides === 'object'
            ? req.body.staffOverrides
            : existing.staffOverrides || {},
      };
      await writeActiveSlots(malId, slots);
      await syncAnimeOverrideIntoUiSelections(malId, slots);
      return res.json({ ok: true, activeSlots: slots });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save active slots.';
      return res.status(500).json({ error: msg });
    }
  });

  // 4. Save batch/source/active/avatar/staff/season/episode assets to data/assets/{malId}/ & manifest.json
  app.post('/api/save-assets/:malId', async (req, res) => {
    const malId = validateMalId(req.params.malId);
    if (!malId) return res.status(400).json({ error: 'Provide a valid positive MAL ID.' });

    const animeDir = safeResolveUnder(ASSETS_DIR, String(malId));
    if (!animeDir) return res.status(400).json({ error: 'Invalid asset path.' });

    try {
      await fs.mkdir(animeDir, { recursive: true });
      const body = req.body || {};
      let savedCount = 0;

      const manifestRecord: Record<string, any> = {
        mal_id: malId,
        title: String(body.title || `Anime #${malId}`),
        sources: {},
      };

      // 0. Save Active Slots (poster, backdrop, banner, logo) into active/
      if (body.activeSlots && typeof body.activeSlots === 'object') {
        await writeActiveSlots(malId, body.activeSlots);
        await syncAnimeOverrideIntoUiSelections(malId, body.activeSlots);

        const activeDir = safeResolveUnder(animeDir, 'active');
        if (activeDir) {
          await fs.mkdir(activeDir, { recursive: true });
          const slotMap = [
            { field: 'posterUrl', name: 'poster', fallbackExt: '.jpg' },
            { field: 'backdropUrl', name: 'backdrop', fallbackExt: '.jpg' },
            { field: 'bannerUrl', name: 'banner', fallbackExt: '.jpg' },
            { field: 'logoUrl', name: 'logo', fallbackExt: '.png' },
          ] as const;

          for (const item of slotMap) {
            const val = body.activeSlots[item.field];
            if (!val) continue;
            const fetched = await resolveAssetInputBuffer(val, item.fallbackExt);
            if (fetched) {
              const dest = safeResolveUnder(activeDir, `${item.name}${fetched.ext}`);
              if (dest) {
                await fs.writeFile(dest, fetched.buffer);
                manifestRecord[item.name] = `${malId}/active/${item.name}${fetched.ext}`;
                savedCount += 1;
              }
            }
          }
        }
        manifestRecord.active_slots = body.activeSlots;
      }

      // 1. MAL
      if (body.mal?.poster) {
        const fetched = await resolveAssetInputBuffer(body.mal.poster, '.jpg');
        if (fetched) {
          const malDir = safeResolveUnder(animeDir, 'mal');
          if (malDir) {
            await fs.mkdir(malDir, { recursive: true });
            const dest = safeResolveUnder(malDir, `poster${fetched.ext}`);
            if (dest) {
              await fs.writeFile(dest, fetched.buffer);
              manifestRecord.sources.mal = { poster: `${malId}/mal/poster${fetched.ext}` };
              savedCount += 1;
            }
          }
        }
      }

      // 2. AniList
      if (body.anilist) {
        const alDir = safeResolveUnder(animeDir, 'anilist');
        if (alDir) {
          await fs.mkdir(alDir, { recursive: true });
          const alRec: Record<string, any> = {};
          if (body.anilist.cover) {
            const fetched = await resolveAssetInputBuffer(body.anilist.cover, '.jpg');
            if (fetched) {
              const dest = safeResolveUnder(alDir, `cover${fetched.ext}`);
              if (dest) {
                await fs.writeFile(dest, fetched.buffer);
                alRec.cover = `${malId}/anilist/cover${fetched.ext}`;
                savedCount += 1;
              }
            }
          }
          if (body.anilist.banner) {
            const fetched = await resolveAssetInputBuffer(body.anilist.banner, '.jpg');
            if (fetched) {
              const dest = safeResolveUnder(alDir, `banner${fetched.ext}`);
              if (dest) {
                await fs.writeFile(dest, fetched.buffer);
                alRec.banner = `${malId}/anilist/banner${fetched.ext}`;
                savedCount += 1;
              }
            }
          }
          if (Object.keys(alRec).length > 0) {
            manifestRecord.sources.anilist = alRec;
          }
        }
      }

      // 2b. Character & Voice Actor Avatars (ALL, honoring avatarOverrides!)
      if (Array.isArray(body.voiceActors) && body.voiceActors.length > 0) {
        const avatarsDir = safeResolveUnder(animeDir, 'anilist', 'avatars');
        const vaDir = safeResolveUnder(animeDir, 'cast_voice_actors');
        const avatarOverrides = body.activeSlots?.avatarOverrides || {};
        const savedAvatars: Array<any> = [];
        const savedCast: Array<any> = [];

        if (avatarsDir) await fs.mkdir(avatarsDir, { recursive: true });
        if (vaDir) await fs.mkdir(vaDir, { recursive: true });

        for (let i = 0; i < body.voiceActors.length; i += 1) {
          const va = body.voiceActors[i];
          const ov = avatarOverrides[String(va.characterId)] || {};
          if (ov.included === false) continue;

          const chosenCharUrl = ov.characterCustomUrl || va.characterImage;
          const chosenActorUrl = ov.actorCustomUrl || va.actorImage || chosenCharUrl;
          const activePortraitUrl =
            ov.activeMode === 'actor'
              ? chosenActorUrl
              : ov.activeMode === 'custom'
              ? ov.characterCustomUrl || ov.actorCustomUrl || chosenCharUrl
              : chosenCharUrl;

          let savedAvatarFile: string | undefined;
          if (avatarsDir && activePortraitUrl) {
            const fetchedChar = await resolveAssetInputBuffer(activePortraitUrl, '.jpg');
            if (fetchedChar) {
              const fname = `${i + 1}_${va.characterId}${fetchedChar.ext}`;
              const dest = safeResolveUnder(avatarsDir, fname);
              if (dest) {
                await fs.writeFile(dest, fetchedChar.buffer);
                savedAvatarFile = `${malId}/anilist/avatars/${fname}`;
                savedAvatars.push({
                  name: va.characterName,
                  characterId: va.characterId,
                  file: savedAvatarFile,
                });
                savedCount += 1;
              }
            }
          }

          if (vaDir && chosenActorUrl) {
            const fetchedVa = await resolveAssetInputBuffer(chosenActorUrl, '.jpg');
            if (fetchedVa) {
              const cleanName = String(va.actorName || va.characterName || `Actor_${i + 1}`).replace(
                /[^a-zA-Z0-9_-]/g,
                '_'
              );
              const fname = `${i + 1}_${cleanName}${fetchedVa.ext}`;
              const dest = safeResolveUnder(vaDir, fname);
              if (dest) {
                await fs.writeFile(dest, fetchedVa.buffer);
                savedCast.push({
                  character: va.characterName,
                  voice_actor: va.actorName,
                  role: va.characterRole,
                  file: `${malId}/cast_voice_actors/${fname}`,
                });
                savedCount += 1;
              }
            }
          }
        }

        if (savedAvatars.length > 0) {
          manifestRecord.avatars = savedAvatars;
          manifestRecord.sources.anilist = {
            ...(manifestRecord.sources.anilist || {}),
            avatars: savedAvatars,
          };
        }
        if (savedCast.length > 0) {
          manifestRecord.cast_voice_actors = savedCast;
        }
      }

      // 2c. Production Staff (ALL, honoring staffOverrides!)
      if (Array.isArray(body.staff) && body.staff.length > 0) {
        const staffDir = safeResolveUnder(animeDir, 'production_staff');
        const staffOverrides = body.activeSlots?.staffOverrides || {};
        const savedStaff: Array<any> = [];
        if (staffDir) {
          await fs.mkdir(staffDir, { recursive: true });
          for (let i = 0; i < body.staff.length; i += 1) {
            const st = body.staff[i];
            const ov = staffOverrides[String(st.id)] || {};
            if (ov.included === false) continue;
            const imgUrl = ov.customUrl || st.image;
            if (!imgUrl) continue;
            const fetched = await resolveAssetInputBuffer(imgUrl, '.jpg');
            if (fetched) {
              const cleanRole = String(st.role || 'Staff').replace(/[^a-zA-Z0-9_-]/g, '_');
              const cleanName = String(st.name || `Staff_${i + 1}`).replace(/[^a-zA-Z0-9_-]/g, '_');
              const fname = `${i + 1}_${cleanRole}_${cleanName}${fetched.ext}`;
              const dest = safeResolveUnder(staffDir, fname);
              if (dest) {
                await fs.writeFile(dest, fetched.buffer);
                savedStaff.push({
                  name: st.name,
                  role: st.role,
                  file: `${malId}/production_staff/${fname}`,
                });
                savedCount += 1;
              }
            }
          }
        }
        if (savedStaff.length > 0) {
          manifestRecord.production_staff = savedStaff;
        }
      }

      // 3. TMDB (Primary + ALL posters/backdrops/logos)
      if (body.tmdb) {
        const tmdbDir = safeResolveUnder(animeDir, 'tmdb');
        if (tmdbDir) {
          await fs.mkdir(tmdbDir, { recursive: true });
          const tmdbRec: Record<string, any> = {};
          for (const slot of ['poster', 'backdrop', 'logo'] as const) {
            const rawUrl = body.tmdb[slot];
            if (!rawUrl) continue;
            const fetched = await resolveAssetInputBuffer(rawUrl, slot === 'logo' ? '.png' : '.jpg');
            if (!fetched) continue;
            const dest = safeResolveUnder(tmdbDir, `${slot}${fetched.ext}`);
            if (!dest) continue;
            await fs.writeFile(dest, fetched.buffer);
            tmdbRec[slot] = `${malId}/tmdb/${slot}${fetched.ext}`;
            savedCount += 1;
          }
          if (Array.isArray(body.tmdb.logos) && body.tmdb.logos.length > 0) {
            const logosDir = safeResolveUnder(tmdbDir, 'logos');
            if (logosDir) {
              await fs.mkdir(logosDir, { recursive: true });
              const savedLogos: Array<{ language: string; file: string }> = [];
              for (let i = 0; i < body.tmdb.logos.length; i += 1) {
                const lg = body.tmdb.logos[i];
                const rawUrl = lg?.url || lg?.previewUrl;
                if (!rawUrl) continue;
                const fetched = await resolveAssetInputBuffer(rawUrl, '.png');
                if (!fetched) continue;
                const lang = String(lg.language || 'neutral').replace(/[^a-zA-Z0-9_-]/g, '');
                const fname = `${lang}_${i + 1}${fetched.ext}`;
                const dest = safeResolveUnder(logosDir, fname);
                if (dest) {
                  await fs.writeFile(dest, fetched.buffer);
                  savedLogos.push({ language: lang, file: `${malId}/tmdb/logos/${fname}` });
                  savedCount += 1;
                }
              }
              if (savedLogos.length > 0) tmdbRec.logos = savedLogos;
            }
          }
          if (Object.keys(tmdbRec).length > 0) {
            manifestRecord.sources.tmdb = tmdbRec;
          }
        }
      }

      // 4. Seasons (NO limit!)
      if (Array.isArray(body.seasons) && body.seasons.length > 0) {
        const seasonsDir = safeResolveUnder(animeDir, 'seasons');
        if (seasonsDir) {
          await fs.mkdir(seasonsDir, { recursive: true });
          const savedSeasons: Array<any> = [];
          for (let i = 0; i < body.seasons.length; i += 1) {
            const s = body.seasons[i];
            const rawUrl = s?.posterUrl || s?.previewUrl;
            if (!rawUrl) continue;
            const fetched = await resolveAssetInputBuffer(rawUrl, '.jpg');
            if (!fetched) continue;
            const sName =
              s.seasonNumber !== undefined
                ? `season_${s.seasonNumber}`
                : s.title
                ? String(s.title).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40)
                : `season_${i + 1}`;
            const dest = safeResolveUnder(seasonsDir, `${sName}${fetched.ext}`);
            if (dest) {
              await fs.writeFile(dest, fetched.buffer);
              savedSeasons.push({
                season: s.seasonNumber,
                title: s.title,
                file: `${malId}/seasons/${sName}${fetched.ext}`,
              });
              savedCount += 1;
            }
          }
          if (savedSeasons.length > 0) manifestRecord.season_posters = savedSeasons;
        }
      }

      // 5. Episode Stills (NO limit!)
      if (Array.isArray(body.episodes) && body.episodes.length > 0) {
        const episodesDir = safeResolveUnder(animeDir, 'episodes');
        if (episodesDir) {
          await fs.mkdir(episodesDir, { recursive: true });
          const savedEpisodes: Array<any> = [];
          for (let i = 0; i < body.episodes.length; i += 1) {
            const ep = body.episodes[i];
            const rawUrl = ep?.thumbnail || ep?.previewThumbnail;
            if (!rawUrl) continue;
            const fetched = await resolveAssetInputBuffer(rawUrl, '.jpg');
            if (!fetched) continue;
            const sPrefix = ep.seasonNumber ? `s${String(ep.seasonNumber).padStart(2, '0')}_` : '';
            const epNum = String(ep.episodeNumber || i + 1).padStart(2, '0');
            const fname = `${sPrefix}ep_${epNum}${fetched.ext}`;
            const dest = safeResolveUnder(episodesDir, fname);
            if (dest) {
              await fs.writeFile(dest, fetched.buffer);
              savedEpisodes.push({
                season: ep.seasonNumber,
                episode: ep.episodeNumber || i + 1,
                title: ep.title,
                file: `${malId}/episodes/${fname}`,
              });
              savedCount += 1;
            }
          }
          if (savedEpisodes.length > 0) manifestRecord.episode_stills = savedEpisodes;
        }
      }

      await writeManifestEntry(malId, manifestRecord);
      const saved = await scanSavedAnimeSources(malId);
      return res.json({ ok: true, savedCount, saved, manifestRecord });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save assets.';
      return res.status(500).json({ error: msg });
    }
  });

  // 5. GitHub Sync & Workflow Dispatch Endpoint
  app.post('/api/github/sync-and-dispatch', async (req, res) => {
    const parsedRepo = parseRepoSlug(req.body?.repoSlug);
    if (!parsedRepo) {
      return res.status(400).json({ error: 'Valid GitHub repository slug (owner/repo) is required.' });
    }
    const token =
      String(req.body?.token || '').trim() ||
      (process.env.GH_PAT || process.env.GH_TOKEN || '').trim();
    if (!token) {
      return res.status(400).json({ error: 'GitHub Personal Access Token (with repo & workflow scope) is required.' });
    }

    const branch = String(req.body?.branch || 'main').trim() || 'main';
    const commitSelections = req.body?.commitSelections !== false;

    try {
      // Save latest selections locally first if provided
      if (req.body?.uiSelections && typeof req.body.uiSelections === 'object') {
        await writeUiSelections(req.body.uiSelections);
      }

      const uiSelections = await readUiSelections();
      const runConfig = req.body?.runConfig || uiSelections.runConfig || {};
      const committedFiles: string[] = [];

      if (commitSelections) {
        const uiJsonBuf = Buffer.from(`${JSON.stringify(uiSelections, null, 2)}\n`, 'utf-8');
        await githubPutFile(
          parsedRepo.owner,
          parsedRepo.repo,
          branch,
          'data/assets/ui_selections.json',
          uiJsonBuf,
          'chore(assets): sync UI selections and overrides for workflow run',
          token
        );
        committedFiles.push('data/assets/ui_selections.json');

        // Also sync any local active_slots.json & custom uploaded files for targeted MAL IDs
        const targetIdsRaw = String(runConfig.mal_ids || '')
          .split(',')
          .map((s) => validateMalId(s))
          .filter((n): n is number => n !== null);

        for (const mid of targetIdsRaw) {
          const animeDir = safeResolveUnder(ASSETS_DIR, String(mid));
          if (!animeDir) continue;
          const activeSlotsPath = safeResolveUnder(animeDir, 'active_slots.json');
          if (activeSlotsPath) {
            try {
              const slotsBuf = await fs.readFile(activeSlotsPath);
              await githubPutFile(
                parsedRepo.owner,
                parsedRepo.repo,
                branch,
                `data/assets/${mid}/active_slots.json`,
                slotsBuf,
                `chore(assets): sync active slots for MAL #${mid}`,
                token
              );
              committedFiles.push(`data/assets/${mid}/active_slots.json`);
            } catch {
              // no local active_slots.json
            }
          }

          // Upload custom images if present locally
          const customDir = safeResolveUnder(animeDir, 'custom');
          if (customDir) {
            try {
              const customEntries = await fs.readdir(customDir, { withFileTypes: true });
              for (const ent of customEntries) {
                if (ent.isFile() && /\.(jpg|jpeg|png|webp)$/i.test(ent.name)) {
                  const buf = await fs.readFile(path.join(customDir, ent.name));
                  const repoFilePath = `data/assets/${mid}/custom/${ent.name}`;
                  await githubPutFile(
                    parsedRepo.owner,
                    parsedRepo.repo,
                    branch,
                    repoFilePath,
                    buf,
                    `chore(assets): upload custom ${ent.name} for MAL #${mid}`,
                    token
                  );
                  committedFiles.push(repoFilePath);
                } else if (ent.isDirectory() && ent.name === 'avatars') {
                  const avDir = path.join(customDir, 'avatars');
                  const avFiles = await fs.readdir(avDir);
                  for (const avf of avFiles) {
                    if (/\.(jpg|jpeg|png|webp)$/i.test(avf)) {
                      const buf = await fs.readFile(path.join(avDir, avf));
                      const repoFilePath = `data/assets/${mid}/custom/avatars/${avf}`;
                      await githubPutFile(
                        parsedRepo.owner,
                        parsedRepo.repo,
                        branch,
                        repoFilePath,
                        buf,
                        `chore(assets): upload custom avatar ${avf} for MAL #${mid}`,
                        token
                      );
                      committedFiles.push(repoFilePath);
                    }
                  }
                }
              }
            } catch {
              // no custom directory
            }
          }
        }
      }

      // Dispatch workflow_dispatch
      const dispatchUrl = `https://api.github.com/repos/${parsedRepo.owner}/${parsedRepo.repo}/actions/workflows/download-assets.yml/dispatches`;
      const dispatchResp = await fetch(dispatchUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'AnimeMediaAssetsHub/2.0',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          ref: branch,
          inputs: {
            sources: String(runConfig.sources || 'all'),
            quality: String(runConfig.quality || 'original'),
            limit: String(runConfig.limit || '250'),
            offset: String(runConfig.offset || '0'),
            mal_ids: String(runConfig.mal_ids || ''),
            logo_langs: String(runConfig.logo_langs || 'en,ja'),
            save_target: String(runConfig.save_target || 'repo'),
          },
        }),
      });

      if (!dispatchResp.ok) {
        const errText = await dispatchResp.text();
        return res.status(dispatchResp.status).json({
          error: `Workflow dispatch failed (${dispatchResp.status}): ${errText}`,
          committedFiles,
        });
      }

      return res.json({
        ok: true,
        committedFiles,
        actionsUrl: `https://github.com/${parsedRepo.owner}/${parsedRepo.repo}/actions/workflows/download-assets.yml`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'GitHub sync & dispatch failed.';
      return res.status(500).json({ error: msg });
    }
  });

  // 5b. Check recent GitHub workflow runs
  app.get('/api/github/runs', async (req, res) => {
    const parsedRepo = parseRepoSlug(req.query.repoSlug);
    if (!parsedRepo) return res.status(400).json({ error: 'Valid repoSlug required.' });

    const token =
      String(req.headers['x-github-token'] || '').trim() ||
      (process.env.GH_PAT || process.env.GH_TOKEN || '').trim();
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'AnimeMediaAssetsHub/2.0',
    };
    if (token) headers.Authorization = `Bearer ${token}`;

    try {
      const runsUrl = `https://api.github.com/repos/${parsedRepo.owner}/${parsedRepo.repo}/actions/workflows/download-assets.yml/runs?per_page=5`;
      const resp = await fetch(runsUrl, { headers });
      if (!resp.ok) {
        return res.status(resp.status).json({ error: `GitHub API HTTP ${resp.status}` });
      }
      const data = (await resp.json()) as any;
      return res.json({
        runs: (data.workflow_runs || []).map((r: any) => ({
          id: r.id,
          status: r.status,
          conclusion: r.conclusion,
          html_url: r.html_url,
          created_at: r.created_at,
          display_title: r.display_title,
        })),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to fetch runs.';
      return res.status(500).json({ error: msg });
    }
  });

  // 5c. Run download_assets.py locally on server with saved UI selections
  app.post('/api/run-local-batch', async (req, res) => {
    try {
      if (req.body?.uiSelections && typeof req.body.uiSelections === 'object') {
        await writeUiSelections(req.body.uiSelections);
      }
      const uiSelections = await readUiSelections();
      const rc = req.body?.runConfig || uiSelections.runConfig || {};

      const args = [
        '-u',
        path.join(__dirname, 'scripts', 'download_assets.py'),
        '--sources',
        String(rc.sources || 'all'),
        '--quality',
        String(rc.quality === 'standard' ? 'standard' : 'original'),
        '--limit',
        String(Number.parseInt(String(rc.limit || '250'), 10) || 250),
        '--offset',
        String(Number.parseInt(String(rc.offset || '0'), 10) || 0),
        '--logo-langs',
        String(rc.logo_langs || 'en,ja'),
        '--with-actors',
        '--with-staff',
      ];
      if (rc.mal_ids && String(rc.mal_ids).trim()) {
        args.push('--mal-ids', String(rc.mal_ids).trim());
      }

      const env = { ...process.env };
      if (req.body?.tmdbApiKey && String(req.body.tmdbApiKey).trim()) {
        env.TMDB_API_KEY = String(req.body.tmdbApiKey).trim();
      }

      const output = await new Promise<{ code: number | null; logs: string }>((resolve) => {
        const child = spawn('python3', args, { cwd: __dirname, env });
        let logs = '';
        const timer = setTimeout(() => {
          child.kill('SIGTERM');
          logs += '\n[Timeout reached after 120s]';
          resolve({ code: -1, logs });
        }, 120_000);

        child.stdout.on('data', (chunk) => {
          logs += chunk.toString();
        });
        child.stderr.on('data', (chunk) => {
          logs += chunk.toString();
        });
        child.on('error', (err) => {
          clearTimeout(timer);
          resolve({ code: -1, logs: `${logs}\nFailed to launch python3: ${err.message}` });
        });
        child.on('close', (code) => {
          clearTimeout(timer);
          resolve({ code, logs });
        });
      });

      return res.json({
        ok: output.code === 0,
        exitCode: output.code,
        logs: output.logs.slice(-8000),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to run local batch.';
      return res.status(500).json({ error: msg });
    }
  });

  // 6. Allowlisted/public-HTTPS image proxy
  app.get('/api/asset-proxy', async (req, res) => {
    const safeUrl = validateSafeAssetUrl(req.query.url);
    if (!safeUrl) {
      return res.status(400).json({ error: 'Only safe public HTTPS image URLs are permitted.' });
    }
    try {
      const fetched = await fetchSafeAssetBuffer(safeUrl);
      if (!fetched) {
        return res.status(404).json({ error: 'Image unavailable.' });
      }
      res.setHeader('Content-Type', fetched.contentType);
      res.setHeader('Cache-Control', 'public, max-age=3600');
      return res.send(fetched.buffer);
    } catch {
      return res.status(502).json({ error: 'Failed to fetch image from upstream host.' });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(3000, '0.0.0.0', () => {
    console.log('Anime Media Assets Hub server running on http://0.0.0.0:3000');
  });
}

startServer();
