import 'dotenv/config';
import express from 'express';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { promisify } from 'util';
import zlib from 'zlib';

const gunzip = promisify(zlib.gunzip);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DATA_DIR = path.resolve(__dirname, 'data');
const ASSETS_DIR = path.join(DATA_DIR, 'assets');
const ASSETS_MANIFEST_PATH = path.join(ASSETS_DIR, 'manifest.json');
const LOCAL_MAPPING_GZ_PATH = path.join(DATA_DIR, 'anime_merged.json.gz');
const LOCAL_MAPPING_JSON_PATH = path.join(DATA_DIR, 'anime_merged.json');

const UPSTREAM_MAPPING_URL =
  'https://raw.githubusercontent.com/enterxera/Resource-ExE-03/main/data/anime_merged.json.gz';
const UPSTREAM_JSON_URL =
  'https://raw.githubusercontent.com/enterxera/Resource-ExE-03/main/data/anime_merged.json';

const ALLOWED_EXACT_HOSTS = new Set([
  'image.tmdb.org',
  's4.anilist.co',
  'cdn.myanimelist.net',
]);
const MAX_ASSET_BYTES = 25 * 1024 * 1024;

interface RawAnimeEntry {
  mal_id?: number;
  anilist_id?: number | null;
  themoviedb_id?: unknown;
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

function isAllowedAssetHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (ALLOWED_EXACT_HOSTS.has(h)) return true;
  if (h === 'img1.ak.crunchyroll.com' || h.endsWith('.ak.crunchyroll.com') || h.endsWith('.crunchyroll.com')) {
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
    if (!isAllowedAssetHost(parsed.hostname)) return null;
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

async function fetchSafeAssetBuffer(
  initialUrl: URL,
  fallbackExt = '.jpg'
): Promise<{ buffer: Buffer; contentType: string; ext: string } | null> {
  let currentUrl: URL = initialUrl;
  for (let hop = 0; hop < 3; hop += 1) {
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
    if (!contentType.startsWith('image/')) return null;

    const declaredLength = Number.parseInt(resp.headers.get('content-length') || '0', 10);
    if (declaredLength > MAX_ASSET_BYTES) return null;

    const ab = await resp.arrayBuffer();
    if (ab.byteLength < 200 || ab.byteLength > MAX_ASSET_BYTES) return null;

    const ext = extFromContentTypeOrUrl(contentType, currentUrl.toString(), fallbackExt);
    return { buffer: Buffer.from(ab), contentType, ext };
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

async function scanSavedAnimeSources(malId: number) {
  const animeDir = safeResolveUnder(ASSETS_DIR, String(malId));
  const saved: {
    mal: { poster?: string };
    anilist: { cover?: string; banner?: string; avatars?: Array<{ name: string; url: string; file: string }> };
    tmdb: { poster?: string; backdrop?: string; logo?: string };
    custom: { poster?: string; backdrop?: string; banner?: string; logo?: string };
    seasons: Array<{ file: string; url: string }>;
    episodes: Array<{ file: string; url: string }>;
  } = {
    mal: {},
    anilist: {},
    tmdb: {},
    custom: {},
    seasons: [],
    episodes: [],
  };

  if (!animeDir) return saved;

  // 1. MAL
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

  // 2. AniList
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

  // 3. TMDB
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

  // 4. Custom Uploads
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

  // 5. Seasons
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

  // 6. Episodes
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

async function writeActiveSlots(malId: number, slots: Record<string, string>) {
  const animeDir = safeResolveUnder(ASSETS_DIR, String(malId));
  if (!animeDir) return;
  await fs.mkdir(animeDir, { recursive: true });
  const filePath = path.join(animeDir, 'active_slots.json');
  await fs.writeFile(filePath, `${JSON.stringify(slots, null, 2)}\n`, 'utf-8');
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '25mb' }));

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

  // 1. Comprehensive Anime Assets API (Now with Seasons & Episode Stills!)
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

      const [saved, activeStored] = await Promise.all([
        scanSavedAnimeSources(malId),
        readActiveSlots(malId),
      ]);

      const tmdbPair = extractPrimaryTmdb(entry.themoviedb_id);
      const apiKey = String(req.query?.tmdbApiKey || '').trim() || (process.env.TMDB_API_KEY || '').trim();

      // AniList query: includes full characters (up to 50) + voiceActors, staff (up to 50), relations (seasons), and streamingEpisodes (stills)
      const anilistPromise = (async () => {
        try {
          const query = `
            query ($idMal: Int) {
              Media(idMal: $idMal, type: ANIME) {
                id
                bannerImage
                coverImage { extraLarge large }
                c1: characters(sort: [ROLE, FAVOURITES_DESC], page: 1, perPage: 25) {
                  edges {
                    role
                    node {
                      id
                      name { full native }
                      image { large }
                    }
                    voiceActors(language: JAPANESE, sort: [FAVOURITES_DESC]) {
                      id
                      name { full native }
                      image { large }
                    }
                  }
                }
                c2: characters(sort: [ROLE, FAVOURITES_DESC], page: 2, perPage: 25) {
                  edges {
                    role
                    node {
                      id
                      name { full native }
                      image { large }
                    }
                    voiceActors(language: JAPANESE, sort: [FAVOURITES_DESC]) {
                      id
                      name { full native }
                      image { large }
                    }
                  }
                }
                s1: staff(sort: [RELEVANCE, FAVOURITES_DESC], page: 1, perPage: 25) {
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
                s2: staff(sort: [RELEVANCE, FAVOURITES_DESC], page: 2, perPage: 25) {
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
          `;
          const resp = await fetch('https://graphql.anilist.co', {
            method: 'POST',
            signal: AbortSignal.timeout(14000),
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json',
              'User-Agent': 'ClixAnimeAssetsDownloader/2.0',
            },
            body: JSON.stringify({ query, variables: { idMal: malId } }),
          });
          if (!resp.ok) return null;
          const payload = (await resp.json()) as any;
          return payload.data?.Media ?? null;
        } catch {
          return null;
        }
      })();

      // TMDB query: images + (if TV show) seasons & season episodes + credits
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
          let episodeStillsData: any = null;
          let creditsData: any = null;

          if (tmdbPair.mediaType === 'tv') {
            try {
              const tvUrl = `https://api.themoviedb.org/3/tv/${tmdbPair.tmdbId}?api_key=${apiKey}`;
              const tvResp = await fetch(tvUrl, { signal: AbortSignal.timeout(8000) });
              if (tvResp.ok) seasonsData = await tvResp.json();

              const seasonNum = Number(entry.tmdb_season || 1);
              const seasonUrl = `https://api.themoviedb.org/3/tv/${tmdbPair.tmdbId}/season/${seasonNum}?api_key=${apiKey}`;
              const sResp = await fetch(seasonUrl, { signal: AbortSignal.timeout(8000) });
              if (sResp.ok) episodeStillsData = await sResp.json();
            } catch {
              // ignore optional tv details error
            }
          }

          try {
            const credUrl = `https://api.themoviedb.org/3/${tmdbPair.mediaType}/${tmdbPair.tmdbId}/credits?api_key=${apiKey}`;
            const cResp = await fetch(credUrl, { signal: AbortSignal.timeout(8000) });
            if (cResp.ok) creditsData = await cResp.json();
          } catch {
            // ignore optional credits error
          }

          return { images: imagesData, seasons: seasonsData, seasonEpisodes: episodeStillsData, credits: creditsData };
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

      // Extract up to 50 paired characters + Japanese voice actors
      const rawCharEdges = [
        ...(alMedia?.c1?.edges || []),
        ...(alMedia?.c2?.edges || []),
      ];
      const seenChars = new Set<number>();
      const voiceActors: Array<any> = [];
      for (const edge of rawCharEdges) {
        if (!edge?.node?.id || seenChars.has(edge.node.id)) continue;
        if (!edge.node.image?.large || edge.node.image.large.includes('default.jpg')) continue;
        seenChars.add(edge.node.id);
        const va = edge.voiceActors?.[0];
        voiceActors.push({
          characterId: edge.node.id,
          characterName: edge.node.name?.full || 'Character',
          characterImage: edge.node.image.large,
          characterRole: edge.role || 'MAIN',
          actorId: va?.id,
          actorName: va?.name?.full,
          actorNativeName: va?.name?.native,
          actorImage: va?.image?.large,
        });
      }

      // Extract up to 50 key production staff members
      const rawStaffEdges = [
        ...(alMedia?.s1?.edges || []),
        ...(alMedia?.s2?.edges || []),
      ];
      const seenStaff = new Set<number>();
      const staff: Array<any> = [];
      for (const edge of rawStaffEdges) {
        if (!edge?.node?.id || seenStaff.has(edge.node.id)) continue;
        if (!edge.node.image?.large || edge.node.image.large.includes('default.jpg')) continue;
        seenStaff.add(edge.node.id);
        staff.push({
          id: edge.node.id,
          name: edge.node.name?.full || 'Staff',
          nativeName: edge.node.name?.native,
          role: edge.role || 'Staff',
          image: edge.node.image.large,
          occupations: edge.node.primaryOccupations || [],
        });
      }

      // ------------------------------------------------------------------
      // 3. Season Posters (Season 1, Season 2, Sequels, Prequels)
      // ------------------------------------------------------------------
      const seasonPosters: Array<any> = [];

      // Add TMDB seasons first if present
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

      // Add AniList related seasons (Sequel, Prequel, Spin-off)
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

      // ------------------------------------------------------------------
      // 4. Episode Stills / Thumbnails (16:9 Previews)
      // ------------------------------------------------------------------
      const episodeStills: Array<any> = [];

      // Add TMDB 16:9 episode screenshots if present
      if (tmdbResult?.seasonEpisodes?.episodes) {
        for (const ep of tmdbResult.seasonEpisodes.episodes) {
          if (ep.still_path) {
            episodeStills.push({
              episodeNumber: ep.episode_number,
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

      // Add AniList streaming episodes (Crunchyroll/Funimation 16:9 stills)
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

      // 5. TMDB Multi-Language Logos, Backdrops, Posters
      const tmdbPosters: Array<any> = (tmdbImgs?.posters || []).slice(0, 10).map((p: any, idx: number) => ({
        id: `tmdb-poster-${idx}`,
        url: `https://image.tmdb.org/t/p/original${p.file_path}`,
        previewUrl: `https://image.tmdb.org/t/p/w780${p.file_path}`,
        source: 'tmdb',
        language: p.iso_639_1 || 'null',
        width: p.width,
        height: p.height,
      }));

      const tmdbBackdrops: Array<any> = (tmdbImgs?.backdrops || []).slice(0, 12).map((b: any, idx: number) => ({
        id: `tmdb-bd-${idx}`,
        url: `https://image.tmdb.org/t/p/original${b.file_path}`,
        previewUrl: `https://image.tmdb.org/t/p/w1280${b.file_path}`,
        width: b.width,
        height: b.height,
        voteAverage: b.vote_average,
      }));

      const tmdbLogos: Array<any> = (tmdbImgs?.logos || []).slice(0, 15).map((l: any, idx: number) => {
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
        saved.custom.poster ||
        saved.tmdb.poster ||
        saved.anilist.cover ||
        saved.mal.poster ||
        tmdbPosters[0]?.previewUrl ||
        alCoverUrl ||
        malPosterUrl ||
        '';

      const defaultBackdrop =
        saved.custom.backdrop ||
        saved.tmdb.backdrop ||
        tmdbBackdrops[0]?.previewUrl ||
        '';

      const defaultBanner =
        saved.custom.banner ||
        saved.anilist.banner ||
        alBannerUrl ||
        '';

      const defaultLogo =
        saved.custom.logo ||
        saved.tmdb.logo ||
        tmdbLogos[0]?.previewUrl ||
        '';

      const activeSlots = {
        posterUrl: activeStored?.posterUrl || defaultPoster,
        backdropUrl: activeStored?.backdropUrl || defaultBackdrop,
        bannerUrl: activeStored?.bannerUrl || defaultBanner,
        logoUrl: activeStored?.logoUrl || defaultLogo,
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
            credits: tmdbResult?.credits ? {
              cast: (tmdbResult.credits.cast || []).slice(0, 30).map((c: any) => ({
                id: c.id,
                name: c.name,
                character: c.character,
                profileUrl: c.profile_path ? `https://image.tmdb.org/t/p/w185${c.profile_path}` : undefined,
              })),
              crew: (tmdbResult.credits.crew || []).slice(0, 30).map((cr: any) => ({
                id: cr.id,
                name: cr.name,
                job: cr.job,
                department: cr.department,
                profileUrl: cr.profile_path ? `https://image.tmdb.org/t/p/w185${cr.profile_path}` : undefined,
              })),
            } : undefined,
            saved: saved.tmdb,
          },
          custom: {
            poster: saved.custom.poster ? { dataUrl: saved.custom.poster, filename: 'custom_poster', filesize: 0 } : undefined,
            backdrop: saved.custom.backdrop ? { dataUrl: saved.custom.backdrop, filename: 'custom_backdrop', filesize: 0 } : undefined,
            banner: saved.custom.banner ? { dataUrl: saved.custom.banner, filename: 'custom_banner', filesize: 0 } : undefined,
            logo: saved.custom.logo ? { dataUrl: saved.custom.logo, filename: 'custom_logo', filesize: 0 } : undefined,
          },
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to inspect media assets.';
      return res.status(500).json({ error: msg });
    }
  });

  // 2. Custom Upload Endpoint
  app.post('/api/upload-asset/:malId', async (req, res) => {
    const malId = validateMalId(req.params.malId);
    if (!malId) return res.status(400).json({ error: 'Valid MAL ID required.' });

    const slot = String(req.body?.slot || '').trim().toLowerCase();
    if (!['poster', 'backdrop', 'banner', 'logo'].includes(slot)) {
      return res.status(400).json({ error: 'slot must be poster, backdrop, banner, or logo.' });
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

      await fs.mkdir(customDir, { recursive: true });
      const targetFile = safeResolveUnder(customDir, `${slot}${ext}`);
      if (!targetFile) return res.status(400).json({ error: 'Invalid destination.' });

      await fs.writeFile(targetFile, buf);
      const publicUrl = `./data/assets/${malId}/custom/${slot}${ext}`;

      const currentActive = (await readActiveSlots(malId)) || {};
      if (slot === 'poster') currentActive.posterUrl = publicUrl;
      if (slot === 'backdrop') currentActive.backdropUrl = publicUrl;
      if (slot === 'banner') currentActive.bannerUrl = publicUrl;
      if (slot === 'logo') currentActive.logoUrl = publicUrl;
      await writeActiveSlots(malId, currentActive);

      return res.json({ ok: true, slot, url: publicUrl });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save custom uploaded image.';
      return res.status(500).json({ error: msg });
    }
  });

  // 3. Set Active Slots
  app.post('/api/set-active-slots/:malId', async (req, res) => {
    const malId = validateMalId(req.params.malId);
    if (!malId) return res.status(400).json({ error: 'Valid MAL ID required.' });

    try {
      const slots = {
        posterUrl: String(req.body?.posterUrl || ''),
        backdropUrl: String(req.body?.backdropUrl || ''),
        bannerUrl: String(req.body?.bannerUrl || ''),
        logoUrl: String(req.body?.logoUrl || ''),
      };
      await writeActiveSlots(malId, slots);
      return res.json({ ok: true, activeSlots: slots });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save active slots.';
      return res.status(500).json({ error: msg });
    }
  });

  // 4. Save batch/source assets to data/assets/{malId}/{source}/
  app.post('/api/save-assets/:malId', async (req, res) => {
    const malId = validateMalId(req.params.malId);
    if (!malId) return res.status(400).json({ error: 'Provide a valid positive MAL ID.' });

    const animeDir = safeResolveUnder(ASSETS_DIR, String(malId));
    if (!animeDir) return res.status(400).json({ error: 'Invalid asset path.' });

    try {
      await fs.mkdir(animeDir, { recursive: true });
      const body = req.body || {};
      let savedCount = 0;

      // 1. MAL
      if (body.mal?.poster) {
        const safeUrl = validateSafeAssetUrl(body.mal.poster);
        if (safeUrl) {
          const fetched = await fetchSafeAssetBuffer(safeUrl, '.jpg');
          if (fetched) {
            const malDir = safeResolveUnder(animeDir, 'mal');
            if (malDir) {
              await fs.mkdir(malDir, { recursive: true });
              const dest = safeResolveUnder(malDir, `poster${fetched.ext}`);
              if (dest) {
                await fs.writeFile(dest, fetched.buffer);
                savedCount += 1;
              }
            }
          }
        }
      }

      // 2. AniList
      if (body.anilist) {
        const alDir = safeResolveUnder(animeDir, 'anilist');
        if (alDir) {
          await fs.mkdir(alDir, { recursive: true });
          if (body.anilist.cover) {
            const safeCoverUrl = validateSafeAssetUrl(body.anilist.cover);
            if (safeCoverUrl) {
              const fetched = await fetchSafeAssetBuffer(safeCoverUrl, '.jpg');
              if (fetched) {
                const dest = safeResolveUnder(alDir, `cover${fetched.ext}`);
                if (dest) {
                  await fs.writeFile(dest, fetched.buffer);
                  savedCount += 1;
                }
              }
            }
          }
          if (body.anilist.banner) {
            const safeBannerUrl = validateSafeAssetUrl(body.anilist.banner);
            if (safeBannerUrl) {
              const fetched = await fetchSafeAssetBuffer(safeBannerUrl, '.jpg');
              if (fetched) {
                const dest = safeResolveUnder(alDir, `banner${fetched.ext}`);
                if (dest) {
                  await fs.writeFile(dest, fetched.buffer);
                  savedCount += 1;
                }
              }
            }
          }
        }
      }

      // 3. TMDB
      if (body.tmdb) {
        const tmdbDir = safeResolveUnder(animeDir, 'tmdb');
        if (tmdbDir) {
          await fs.mkdir(tmdbDir, { recursive: true });
          for (const slot of ['poster', 'backdrop', 'logo'] as const) {
            const rawUrl = body.tmdb[slot];
            if (!rawUrl) continue;
            const safeUrl = validateSafeAssetUrl(rawUrl);
            if (!safeUrl) continue;
            const fetched = await fetchSafeAssetBuffer(safeUrl, slot === 'logo' ? '.png' : '.jpg');
            if (!fetched) continue;
            const dest = safeResolveUnder(tmdbDir, `${slot}${fetched.ext}`);
            if (!dest) continue;
            await fs.writeFile(dest, fetched.buffer);
            savedCount += 1;
          }
        }
      }

      // 4. Seasons
      if (Array.isArray(body.seasons) && body.seasons.length > 0) {
        const seasonsDir = safeResolveUnder(animeDir, 'seasons');
        if (seasonsDir) {
          await fs.mkdir(seasonsDir, { recursive: true });
          for (let i = 0; i < Math.min(body.seasons.length, 12); i++) {
            const s = body.seasons[i];
            const rawUrl = s?.posterUrl || s?.previewUrl;
            if (!rawUrl) continue;
            const safeUrl = validateSafeAssetUrl(rawUrl);
            if (!safeUrl) continue;
            const fetched = await fetchSafeAssetBuffer(safeUrl, '.jpg');
            if (!fetched) continue;
            const sName = s.seasonNumber ? `season_${s.seasonNumber}` : (s.title ? s.title.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 30) : `season_${i + 1}`);
            const dest = safeResolveUnder(seasonsDir, `${sName}${fetched.ext}`);
            if (dest) {
              await fs.writeFile(dest, fetched.buffer);
              savedCount += 1;
            }
          }
        }
      }

      // 5. Episode Stills
      if (Array.isArray(body.episodes) && body.episodes.length > 0) {
        const episodesDir = safeResolveUnder(animeDir, 'episodes');
        if (episodesDir) {
          await fs.mkdir(episodesDir, { recursive: true });
          for (let i = 0; i < Math.min(body.episodes.length, 30); i++) {
            const ep = body.episodes[i];
            const rawUrl = ep?.thumbnail || ep?.previewThumbnail;
            if (!rawUrl) continue;
            const safeUrl = validateSafeAssetUrl(rawUrl);
            if (!safeUrl) continue;
            const fetched = await fetchSafeAssetBuffer(safeUrl, '.jpg');
            if (!fetched) continue;
            const epNum = String(ep.episodeNumber || i + 1).padStart(2, '0');
            const dest = safeResolveUnder(episodesDir, `ep_${epNum}${fetched.ext}`);
            if (dest) {
              await fs.writeFile(dest, fetched.buffer);
              savedCount += 1;
            }
          }
        }
      }

      const saved = await scanSavedAnimeSources(malId);
      return res.json({ ok: true, savedCount, saved });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save assets.';
      return res.status(500).json({ error: msg });
    }
  });

  // 5. Allowlisted image proxy
  app.get('/api/asset-proxy', async (req, res) => {
    const safeUrl = validateSafeAssetUrl(req.query.url);
    if (!safeUrl) {
      return res.status(400).json({ error: 'Only allowlisted HTTPS anime media hosts are permitted.' });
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
