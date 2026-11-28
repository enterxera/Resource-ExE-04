export interface TmdbIdMap {
  tv?: number | number[];
  movie?: number | number[];
}

export interface AnimeRelation {
  mal_id?: number;
  relation_type?: string;
  relation_type_formatted?: string;
}

export interface AnimeEntry {
  mal_id: number;
  anilist_id?: number;
  kitsu_id?: number;
  anidb_id?: number;
  imdb_id?: string | string[];
  tvdb_id?: number;
  tvdb_season?: number;
  themoviedb_id?: TmdbIdMap | number;
  tmdb_season?: number;
  episode_offset?: number;
  title_english?: string;
  title_romaji?: string;
  title_native?: string;
  title_synonyms?: string[];
  format?: string;
  status?: string;
  episodes?: number;
  duration?: number;
  season?: string;
  season_year?: number;
  air_date?: string;
  popularity?: number;
  members?: number;
  score?: number;
  rating?: string;
  cover_image?: string;
  genres?: string[];
  studios?: string[];
  relations?: AnimeRelation[];
  [key: string]: unknown;
}

export interface VoiceActorInfo {
  id?: number;
  name?: string;
  nativeName?: string;
  image?: string;
  language?: string;
}

export interface VoiceActorPair {
  characterId: number;
  characterName: string;
  characterNativeName?: string;
  characterImage: string;
  characterRole: string;
  actorId?: number;
  actorName?: string;
  actorNativeName?: string;
  actorImage?: string;
  allVoiceActors?: VoiceActorInfo[];
}

export interface StaffMember {
  id: number;
  name: string;
  nativeName?: string;
  role: string;
  image: string;
  occupations?: string[];
}

export interface TitleLogoItem {
  id: string;
  url: string;
  previewUrl: string;
  language: string;
  languageLabel: string;
  width?: number;
  height?: number;
  voteAverage?: number;
}

export interface BackdropItem {
  id: string;
  url: string;
  previewUrl: string;
  width?: number;
  height?: number;
  voteAverage?: number;
}

export interface PosterItem {
  id: string;
  url: string;
  previewUrl: string;
  source: 'mal' | 'anilist' | 'tmdb' | 'custom';
  language?: string;
  width?: number;
  height?: number;
}

export interface SeasonPosterItem {
  id: string;
  seasonNumber?: number;
  title: string;
  posterUrl: string;
  previewUrl: string;
  relationType?: string;
  malId?: number;
  year?: number;
  source: 'tmdb' | 'anilist' | 'mal';
}

export interface EpisodeStillItem {
  episodeNumber: number;
  seasonNumber?: number;
  title: string;
  thumbnail: string;
  previewThumbnail: string;
  airDate?: string;
  overview?: string;
  site?: string;
  source: 'tmdb' | 'anilist' | 'custom';
}

export interface CustomUploadedSlot {
  dataUrl: string;
  filename: string;
  savedUrl?: string;
  filesize: number;
}

export interface AvatarOverride {
  characterId: number;
  characterName?: string;
  activeMode?: 'character' | 'actor' | 'custom';
  characterCustomUrl?: string;
  actorCustomUrl?: string;
  included?: boolean;
}

export interface StaffOverride {
  staffId: number;
  name?: string;
  customUrl?: string;
  included?: boolean;
}

export interface ActiveSlots {
  posterUrl: string;
  backdropUrl: string;
  bannerUrl: string;
  logoUrl: string;
  avatarOverrides?: Record<string, AvatarOverride>;
  staffOverrides?: Record<string, StaffOverride>;
}

export interface GitHubRunConfig {
  sources: string;
  quality: 'original' | 'standard';
  limit: string;
  offset: string;
  mal_ids: string;
  logo_langs: string;
  save_target: 'repo' | 'release_archive';
  selected_mal_ids: number[];
  updated_at?: string;
}

export interface UiSelectionsPayload {
  runConfig: GitHubRunConfig;
  animeOverrides: Record<string, ActiveSlots>;
  updatedAt?: string;
}

export interface AnimeMultiSourceBundle {
  mal_id: number;
  title: string;
  serverAssetsWritable: boolean;
  activeSlots: ActiveSlots;
  seasonPosters: SeasonPosterItem[];
  episodeStills: EpisodeStillItem[];
  sources: {
    mal: {
      source_name: string;
      is_official_mal: boolean;
      jikan_used: boolean;
      poster: string | null;
      saved: { poster?: string };
    };
    anilist: {
      source_name: string;
      cover: string | null;
      banner: string | null;
      voiceActors: VoiceActorPair[];
      staff: StaffMember[];
      saved: {
        cover?: string;
        banner?: string;
        avatars?: Array<{ name: string; url: string; file: string }>;
      };
    };
    tmdb: {
      source_name: string;
      has_api_key?: boolean;
      tmdb_pair?: { mediaType: 'tv' | 'movie'; tmdbId: number } | null;
      posters: PosterItem[];
      backdrops: BackdropItem[];
      logos: TitleLogoItem[];
      credits?: {
        cast: Array<{ id: number; name: string; character: string; profileUrl?: string }>;
        crew: Array<{ id: number; name: string; job: string; department: string; profileUrl?: string }>;
      };
      saved: {
        poster?: string;
        backdrop?: string;
        logo?: string;
      };
    };
    custom: {
      poster?: CustomUploadedSlot;
      backdrop?: CustomUploadedSlot;
      banner?: CustomUploadedSlot;
      logo?: CustomUploadedSlot;
    };
  };
}

export function formatTmdbSummary(val: TmdbIdMap | number | undefined): string {
  if (!val) return 'Missing';
  if (typeof val === 'number') return `TV ${val}`;
  const parts: string[] = [];
  if (val.tv !== undefined) {
    const tv = Array.isArray(val.tv) ? val.tv[0] : val.tv;
    if (tv) parts.push(`TV ${tv}`);
  }
  if (val.movie !== undefined) {
    const mv = Array.isArray(val.movie) ? val.movie[0] : val.movie;
    if (mv) parts.push(`Movie ${mv}`);
  }
  return parts.length > 0 ? parts.join(' / ') : 'Missing';
}

export function extractPrimaryTmdb(
  val: TmdbIdMap | number | undefined
): { mediaType: 'tv' | 'movie'; tmdbId: number } | null {
  if (!val) return null;
  if (typeof val === 'number') return { mediaType: 'tv', tmdbId: val };
  if (val.movie !== undefined) {
    const mv = Array.isArray(val.movie) ? val.movie[0] : val.movie;
    if (typeof mv === 'number' && mv > 0) return { mediaType: 'movie', tmdbId: mv };
  }
  if (val.tv !== undefined) {
    const tv = Array.isArray(val.tv) ? val.tv[0] : val.tv;
    if (typeof tv === 'number' && tv > 0) return { mediaType: 'tv', tmdbId: tv };
  }
  return null;
}

export async function fetchGzippedJson<T>(urls: string[]): Promise<T> {
  let lastErr: Error | null = null;
  for (const url of urls) {
    try {
      const resp = await fetch(url);
      if (!resp.ok) {
        lastErr = new Error(`HTTP ${resp.status} for ${url}`);
        continue;
      }
      const ct = (resp.headers.get('content-type') || '').toLowerCase();
      if (url.endsWith('.json') || ct.includes('application/json')) {
        return (await resp.json()) as T;
      }
      if (!resp.body || typeof DecompressionStream === 'undefined') {
        throw new Error('Browser does not support DecompressionStream gzip decoding.');
      }
      const ds = new DecompressionStream('gzip');
      const decompressedStream = resp.body.pipeThrough(ds);
      const text = await new Response(decompressedStream).text();
      return JSON.parse(text) as T;
    } catch (err) {
      lastErr = err instanceof Error ? err : new Error(String(err));
    }
  }
  throw lastErr ?? new Error('Failed to load dataset.');
}
