import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  Film,
  FolderDown,
  GitBranch,
  Globe,
  HardDrive,
  Image as ImageIcon,
  Key,
  Languages,
  Layers,
  Link2,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  SlidersHorizontal,
  Sparkles,
  Tv,
  Upload,
  UserCheck,
  Users,
  X,
} from 'lucide-react';
import {
  type ActiveSlots,
  type AnimeEntry,
  type AnimeMultiSourceBundle,
  type AvatarOverride,
  type EpisodeStillItem,
  type GitHubRunConfig,
  type SeasonPosterItem,
  type StaffMember,
  type StaffOverride,
  type VoiceActorPair,
  extractPrimaryTmdb,
} from '../types/anime';
import { buildZipBlob } from '../utils/zipBuilder';

interface AnimeAssetsPanelProps {
  selectedEntry: AnimeEntry | null;
  repoSlug: string;
  onRepoSlugChange: (slug: string) => void;
  queuedMalIds: number[];
  onClearQueue: () => void;
}

const ANILIST_INITIAL_QUERY = `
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

const GITHUB_TOKEN_STORAGE_KEY = 'anime_assets_github_pat_v1';
const LOCAL_OVERRIDES_STORAGE_KEY = 'anime_assets_overrides_v1';
const LOCAL_RUN_CONFIG_STORAGE_KEY = 'anime_assets_run_config_v1';

function inferExtFromTypeOrUrl(contentType: string, url: string, fallback = '.jpg'): string {
  const ct = contentType.toLowerCase();
  if (ct.includes('png')) return '.png';
  if (ct.includes('webp')) return '.webp';
  if (ct.includes('jpeg') || ct.includes('jpg')) return '.jpg';
  const match = url.toLowerCase().match(/\.(png|webp|jpe?g)(?:\?|$)/);
  if (match) return match[1] === 'jpeg' ? '.jpg' : `.${match[1]}`;
  return fallback;
}

function triggerBlobDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1200);
}

function loadLocalOverridesMap(): Record<string, ActiveSlots> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(LOCAL_OVERRIDES_STORAGE_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function saveLocalOverride(malId: number, slots: ActiveSlots) {
  if (typeof window === 'undefined') return;
  try {
    const map = loadLocalOverridesMap();
    map[String(malId)] = slots;
    window.localStorage.setItem(LOCAL_OVERRIDES_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage quota
  }
}

function loadLocalRunConfig(): Partial<GitHubRunConfig> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(LOCAL_RUN_CONFIG_STORAGE_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function saveLocalRunConfig(cfg: GitHubRunConfig) {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(LOCAL_RUN_CONFIG_STORAGE_KEY, JSON.stringify(cfg));
  } catch {
    // ignore
  }
}

async function fetchAllAniListFallback(malId: number): Promise<any | null> {
  const first = await fetch('https://graphql.anilist.co', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ query: ANILIST_INITIAL_QUERY, variables: { idMal: malId } }),
  })
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);

  const media = first?.data?.Media ?? null;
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
    const q = `query ($idMal: Int, $page: Int) { Media(idMal: $idMal, type: ANIME) { ${parts.join('\n')} } }`;
    const pJson = await fetch('https://graphql.anilist.co', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ query: q, variables: { idMal: malId, page } }),
    })
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null);

    const pMedia = pJson?.data?.Media;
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
  }

  media._allCharEdges = allCharEdges;
  media._allStaffEdges = allStaffEdges;
  return media;
}

export function AnimeAssetsPanel({
  selectedEntry,
  repoSlug,
  onRepoSlugChange,
  queuedMalIds,
  onClearQueue,
}: AnimeAssetsPanelProps) {
  const [bundle, setBundle] = useState<AnimeMultiSourceBundle | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [zipLoading, setZipLoading] = useState<string | null>(null);
  const [savingToDisk, setSavingToDisk] = useState(false);
  const [uploadingSlot, setUploadingSlot] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);

  type SourceTab = 'all' | 'mal' | 'anilist' | 'tmdb';
  const [activeSourceTab, setActiveSourceTab] = useState<SourceTab>(() => {
    const saved = loadLocalRunConfig();
    if (saved.sources === 'mal' || saved.sources === 'anilist' || saved.sources === 'tmdb') {
      return saved.sources;
    }
    return 'all';
  });

  // TMDB API Key handling
  const [tmdbApiKey, setTmdbApiKey] = useState<string>(() => {
    return (typeof window !== 'undefined' ? window.localStorage.getItem('user_tmdb_api_key') : '') || '';
  });
  const [keyInput, setKeyInput] = useState<string>(() => {
    return (typeof window !== 'undefined' ? window.localStorage.getItem('user_tmdb_api_key') : '') || '';
  });
  const [showKeyModal, setShowKeyModal] = useState<boolean>(false);

  // GitHub Action Run & Sync Console state
  const [showRunConsole, setShowRunConsole] = useState<boolean>(true);
  const [githubToken, setGithubToken] = useState<string>(() => {
    return (typeof window !== 'undefined' ? window.localStorage.getItem(GITHUB_TOKEN_STORAGE_KEY) : '') || '';
  });
  const [githubBranch, setGithubBranch] = useState<string>('main');
  const [runLimit, setRunLimit] = useState<string>(() => loadLocalRunConfig().limit || '250');
  const [runOffset, setRunOffset] = useState<string>(() => loadLocalRunConfig().offset || '0');
  const [saveTarget, setSaveTarget] = useState<'repo' | 'release_archive'>(
    () => (loadLocalRunConfig().save_target === 'release_archive' ? 'release_archive' : 'repo')
  );
  const [customMalIdsInput, setCustomMalIdsInput] = useState<string>(() => loadLocalRunConfig().mal_ids || '');
  const [dispatchingRun, setDispatchingRun] = useState(false);
  const [runningLocalBatch, setRunningLocalBatch] = useState(false);
  const [localBatchLogs, setLocalBatchLogs] = useState<string | null>(null);
  const [recentRuns, setRecentRuns] = useState<
    Array<{ id: number; status: string; conclusion: string | null; html_url: string; created_at: string }>
  >([]);
  const [copiedCli, setCopiedCli] = useState(false);

  // Cast and Staff filters
  const [characterSearch, setCharacterSearch] = useState<string>('');
  const [characterRoleFilter, setCharacterRoleFilter] = useState<'ALL' | 'MAIN' | 'SUPPORTING' | 'CUSTOMIZED'>('ALL');
  const [staffSearch, setStaffSearch] = useState<string>('');
  const [staffCategoryFilter, setStaffCategoryFilter] = useState<string>('ALL');

  // Inline URL editors for Active Slots, Characters/Actors, and Staff
  const [slotUrlInputs, setSlotUrlInputs] = useState<{
    posterUrl: string;
    backdropUrl: string;
    bannerUrl: string;
    logoUrl: string;
  }>({ posterUrl: '', backdropUrl: '', bannerUrl: '', logoUrl: '' });
  const [editingAvatarKey, setEditingAvatarKey] = useState<string | null>(null);
  const [avatarUrlInput, setAvatarUrlInput] = useState<string>('');
  const [editingStaffId, setEditingStaffId] = useState<number | null>(null);
  const [staffUrlInput, setStaffUrlInput] = useState<string>('');

  // Quality preference & logo language filter
  const [qualityMode, setQualityMode] = useState<'original' | 'standard'>(() => {
    return loadLocalRunConfig().quality === 'standard' ? 'standard' : 'original';
  });
  const [logoLangFilter, setLogoLangFilter] = useState<string>(() => {
    const saved = loadLocalRunConfig().logo_langs;
    if (saved === 'en' || saved === 'ja' || saved === 'all') return saved;
    return 'all';
  });

  // File upload input refs
  const posterUploadRef = useRef<HTMLInputElement>(null);
  const backdropUploadRef = useRef<HTMLInputElement>(null);
  const bannerUploadRef = useRef<HTMLInputElement>(null);
  const logoUploadRef = useRef<HTMLInputElement>(null);

  const effectiveMalIds = useMemo(() => {
    if (customMalIdsInput.trim()) return customMalIdsInput.trim();
    const set = new Set<number>(queuedMalIds);
    if (selectedEntry?.mal_id) set.add(selectedEntry.mal_id);
    return Array.from(set).join(',');
  }, [customMalIdsInput, queuedMalIds, selectedEntry?.mal_id]);

  const effectiveLogoLangs = useMemo(() => {
    if (logoLangFilter === 'en') return 'en';
    if (logoLangFilter === 'ja') return 'ja';
    if (logoLangFilter === 'other') return 'all';
    return 'en,ja';
  }, [logoLangFilter]);

  const currentRunConfig: GitHubRunConfig = useMemo(
    () => ({
      sources: activeSourceTab,
      quality: qualityMode,
      limit: runLimit || '250',
      offset: runOffset || '0',
      mal_ids: effectiveMalIds,
      logo_langs: effectiveLogoLangs,
      save_target: saveTarget,
      selected_mal_ids: queuedMalIds,
      updated_at: new Date().toISOString(),
    }),
    [activeSourceTab, qualityMode, runLimit, runOffset, effectiveMalIds, effectiveLogoLangs, saveTarget, queuedMalIds]
  );

  // Sync runConfig automatically whenever UI selections change
  useEffect(() => {
    saveLocalRunConfig(currentRunConfig);
    const timer = window.setTimeout(() => {
      fetch('/api/ui-selections', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runConfig: currentRunConfig }),
      }).catch(() => {
        // static fallback ignores
      });
    }, 350);
    return () => window.clearTimeout(timer);
  }, [currentRunConfig]);

  // Load initial ui_selections from server on mount
  useEffect(() => {
    fetch('/api/ui-selections')
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!data || typeof data !== 'object') return;
        const rc = data.runConfig;
        if (rc && typeof rc === 'object') {
          if (rc.sources && ['all', 'mal', 'anilist', 'tmdb'].includes(rc.sources)) {
            setActiveSourceTab(rc.sources);
          }
          if (rc.quality === 'original' || rc.quality === 'standard') {
            setQualityMode(rc.quality);
          }
          if (rc.limit) setRunLimit(String(rc.limit));
          if (rc.offset) setRunOffset(String(rc.offset));
          if (rc.save_target === 'repo' || rc.save_target === 'release_archive') {
            setSaveTarget(rc.save_target);
          }
          if (typeof rc.mal_ids === 'string' && rc.mal_ids.trim()) {
            setCustomMalIdsInput(rc.mal_ids);
          }
        }
      })
      .catch(() => {
        // static fallback
      });
  }, []);

  const handleSaveTmdbApiKey = (key: string) => {
    const trimmed = key.trim();
    setTmdbApiKey(trimmed);
    if (typeof window !== 'undefined') {
      if (trimmed) {
        window.localStorage.setItem('user_tmdb_api_key', trimmed);
      } else {
        window.localStorage.removeItem('user_tmdb_api_key');
      }
    }
    setActionMessage(trimmed ? 'Saved TMDB API Key. Reloading media from TMDB API...' : 'Cleared TMDB API Key.');
  };

  const handleSaveGithubToken = (val: string) => {
    const trimmed = val.trim();
    setGithubToken(trimmed);
    if (typeof window !== 'undefined') {
      if (trimmed) window.localStorage.setItem(GITHUB_TOKEN_STORAGE_KEY, trimmed);
      else window.localStorage.removeItem(GITHUB_TOKEN_STORAGE_KEY);
    }
  };

  useEffect(() => {
    if (!selectedEntry) {
      setBundle(null);
      return;
    }

    let cancelled = false;
    const malId = selectedEntry.mal_id;
    setLoading(true);
    setError(null);
    setActionMessage(null);
    setEditingAvatarKey(null);
    setEditingStaffId(null);

    (async () => {
      try {
        const queryParams = tmdbApiKey ? `?tmdbApiKey=${encodeURIComponent(tmdbApiKey)}` : '';
        const resp = await fetch(`/api/anime-assets/${malId}${queryParams}`);
        const ct = resp.headers.get('content-type') || '';
        if (resp.ok && ct.includes('application/json')) {
          const data = (await resp.json()) as AnimeMultiSourceBundle;
          const localOv = loadLocalOverridesMap()[String(malId)];
          const mergedSlots: ActiveSlots = {
            posterUrl: data.activeSlots.posterUrl || localOv?.posterUrl || '',
            backdropUrl: data.activeSlots.backdropUrl || localOv?.backdropUrl || '',
            bannerUrl: data.activeSlots.bannerUrl || localOv?.bannerUrl || '',
            logoUrl: data.activeSlots.logoUrl || localOv?.logoUrl || '',
            avatarOverrides: { ...(localOv?.avatarOverrides || {}), ...(data.activeSlots.avatarOverrides || {}) },
            staffOverrides: { ...(localOv?.staffOverrides || {}), ...(data.activeSlots.staffOverrides || {}) },
          };
          if (!cancelled) {
            setBundle({
              ...data,
              activeSlots: mergedSlots,
              seasonPosters: data.seasonPosters || [],
              episodeStills: data.episodeStills || [],
            });
            setSlotUrlInputs({
              posterUrl: mergedSlots.posterUrl || '',
              backdropUrl: mergedSlots.backdropUrl || '',
              bannerUrl: mergedSlots.bannerUrl || '',
              logoUrl: mergedSlots.logoUrl || '',
            });
            setLoading(false);
          }
          return;
        }
      } catch {
        // Static GitHub Pages fallback below
      }

      try {
        const media = await fetchAllAniListFallback(malId);
        const tmdbPair = extractPrimaryTmdb(selectedEntry.themoviedb_id);

        const malCover = selectedEntry.cover_image || null;
        const alCover = media?.coverImage?.extraLarge || media?.coverImage?.large || null;
        const alBanner = media?.bannerImage || null;

        const rawCharEdges = media?._allCharEdges || [
          ...(media?.c1?.edges || []),
          ...(media?.c2?.edges || []),
        ];
        const seenChars = new Set<number>();
        const voiceActors: VoiceActorPair[] = [];
        for (const edge of rawCharEdges) {
          if (!edge?.node?.id || seenChars.has(edge.node.id)) continue;
          const charImg = edge.node.image?.large || '';
          const vaList = Array.isArray(edge.voiceActors) ? edge.voiceActors : [];
          const jpVa =
            vaList.find((v: any) => String(v?.languageV2 || '').toLowerCase() === 'japanese') || vaList[0];
          const vaImg = jpVa?.image?.large || '';
          if ((!charImg || charImg.includes('default.jpg')) && (!vaImg || vaImg.includes('default.jpg'))) continue;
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

        const rawStaffEdges = media?._allStaffEdges || [
          ...(media?.s1?.edges || []),
          ...(media?.s2?.edges || []),
        ];
        const seenStaff = new Set<number>();
        const staff: StaffMember[] = [];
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

        const seasonPosters: SeasonPosterItem[] = [];
        if (media?.relations?.edges) {
          for (const edge of media.relations.edges) {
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

        const episodeStills: EpisodeStillItem[] = [];
        if (media?.streamingEpisodes) {
          media.streamingEpisodes.forEach((ep: any, idx: number) => {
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

        let tmdbPosters: any[] = [];
        let tmdbBackdrops: any[] = [];
        let tmdbLogos: any[] = [];
        if (tmdbApiKey && tmdbPair) {
          try {
            const tmdbResp = await fetch(
              `https://api.themoviedb.org/3/${tmdbPair.mediaType}/${tmdbPair.tmdbId}/images?api_key=${encodeURIComponent(tmdbApiKey)}&include_image_language=en,ja,null`
            ).then((r) => (r.ok ? r.json() : null));
            if (tmdbResp) {
              tmdbPosters = (tmdbResp.posters || []).map((p: any, idx: number) => ({
                id: `tmdb-poster-${idx}`,
                url: `https://image.tmdb.org/t/p/original${p.file_path}`,
                previewUrl: `https://image.tmdb.org/t/p/w780${p.file_path}`,
                source: 'tmdb',
                language: p.iso_639_1 || 'null',
                width: p.width,
                height: p.height,
              }));
              tmdbBackdrops = (tmdbResp.backdrops || []).map((b: any, idx: number) => ({
                id: `tmdb-bd-${idx}`,
                url: `https://image.tmdb.org/t/p/original${b.file_path}`,
                previewUrl: `https://image.tmdb.org/t/p/w1280${b.file_path}`,
                width: b.width,
                height: b.height,
                voteAverage: b.vote_average,
              }));
              tmdbLogos = (tmdbResp.logos || []).map((l: any, idx: number) => {
                const lang = (l.iso_639_1 || '').toLowerCase();
                const langLabel =
                  lang === 'en' ? 'English' : lang === 'ja' ? 'Japanese' : lang ? lang.toUpperCase() : 'Textless / Neutral';
                return {
                  id: `tmdb-logo-${idx}`,
                  url: `https://image.tmdb.org/t/p/original${l.file_path}`,
                  previewUrl: `https://image.tmdb.org/t/p/w500${l.file_path}`,
                  language: lang || 'neutral',
                  languageLabel: langLabel,
                  width: l.width,
                  height: l.height,
                };
              });
            }
          } catch {
            // ignore
          }
        }

        const localOv = loadLocalOverridesMap()[String(malId)];
        const initialActive: ActiveSlots = {
          posterUrl: localOv?.posterUrl || malCover || alCover || tmdbPosters[0]?.previewUrl || '',
          backdropUrl: localOv?.backdropUrl || tmdbBackdrops[0]?.previewUrl || '',
          bannerUrl: localOv?.bannerUrl || alBanner || '',
          logoUrl: localOv?.logoUrl || tmdbLogos[0]?.previewUrl || '',
          avatarOverrides: localOv?.avatarOverrides || {},
          staffOverrides: localOv?.staffOverrides || {},
        };

        const nextBundle: AnimeMultiSourceBundle = {
          mal_id: malId,
          title: selectedEntry.title_english || selectedEntry.title_romaji || `Anime #${malId}`,
          serverAssetsWritable: false,
          activeSlots: initialActive,
          seasonPosters,
          episodeStills,
          sources: {
            mal: {
              source_name: 'Official MyAnimeList CDN',
              is_official_mal: true,
              jikan_used: false,
              poster: malCover,
              saved: {},
            },
            anilist: {
              source_name: 'AniList GraphQL',
              cover: alCover,
              banner: alBanner,
              voiceActors,
              staff,
              saved: {},
            },
            tmdb: {
              source_name: 'The Movie Database (TMDB API v3)',
              has_api_key: Boolean(tmdbApiKey),
              tmdb_pair: tmdbPair,
              posters: tmdbPosters,
              backdrops: tmdbBackdrops,
              logos: tmdbLogos,
              saved: {},
            },
            custom: {},
          },
        };

        if (!cancelled) {
          setBundle(nextBundle);
          setSlotUrlInputs({
            posterUrl: initialActive.posterUrl,
            backdropUrl: initialActive.backdropUrl,
            bannerUrl: initialActive.bannerUrl,
            logoUrl: initialActive.logoUrl,
          });
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Unable to inspect media assets.');
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [selectedEntry, tmdbApiKey]);

  const persistActiveSlots = useCallback(
    async (malId: number, nextSlots: ActiveSlots, msg?: string) => {
      saveLocalOverride(malId, nextSlots);
      setBundle((prev) => (prev ? { ...prev, activeSlots: nextSlots } : prev));
      setSlotUrlInputs({
        posterUrl: nextSlots.posterUrl || '',
        backdropUrl: nextSlots.backdropUrl || '',
        bannerUrl: nextSlots.bannerUrl || '',
        logoUrl: nextSlots.logoUrl || '',
      });
      if (msg) setActionMessage(msg);

      try {
        await fetch(`/api/set-active-slots/${malId}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(nextSlots),
        });
      } catch {
        // static fallback saved in localStorage
      }
    },
    []
  );

  const handleSetActiveSlot = async (
    slotKey: 'posterUrl' | 'backdropUrl' | 'bannerUrl' | 'logoUrl',
    url: string
  ) => {
    if (!bundle || !selectedEntry) return;
    const nextSlots: ActiveSlots = { ...bundle.activeSlots, [slotKey]: url };
    await persistActiveSlots(
      selectedEntry.mal_id,
      nextSlots,
      `Saved ${slotKey.replace('Url', '')} selection for MAL #${selectedEntry.mal_id}.`
    );
  };

  const handleUpdateAvatarOverride = async (
    va: VoiceActorPair,
    patch: Partial<AvatarOverride>,
    msg: string
  ) => {
    if (!bundle || !selectedEntry) return;
    const key = String(va.characterId);
    const existing = bundle.activeSlots.avatarOverrides?.[key] || {
      characterId: va.characterId,
      characterName: va.characterName,
      included: true,
    };
    const nextAvOverrides = {
      ...(bundle.activeSlots.avatarOverrides || {}),
      [key]: { ...existing, ...patch },
    };
    const nextSlots: ActiveSlots = {
      ...bundle.activeSlots,
      avatarOverrides: nextAvOverrides,
    };
    await persistActiveSlots(selectedEntry.mal_id, nextSlots, msg);
  };

  const handleUpdateStaffOverride = async (
    st: StaffMember,
    patch: Partial<StaffOverride>,
    msg: string
  ) => {
    if (!bundle || !selectedEntry) return;
    const key = String(st.id);
    const existing = bundle.activeSlots.staffOverrides?.[key] || {
      staffId: st.id,
      name: st.name,
      included: true,
    };
    const nextStaffOverrides = {
      ...(bundle.activeSlots.staffOverrides || {}),
      [key]: { ...existing, ...patch },
    };
    const nextSlots: ActiveSlots = {
      ...bundle.activeSlots,
      staffOverrides: nextStaffOverrides,
    };
    await persistActiveSlots(selectedEntry.mal_id, nextSlots, msg);
  };

  const handleFileUpload = async (
    slot: 'poster' | 'backdrop' | 'banner' | 'logo',
    file: File | undefined
  ) => {
    if (!file || !selectedEntry || !bundle) return;
    setUploadingSlot(slot);
    setActionMessage(`Processing custom ${slot}...`);

    const reader = new FileReader();
    reader.onload = async () => {
      const dataUrl = reader.result as string;
      const slotKey =
        slot === 'poster'
          ? 'posterUrl'
          : slot === 'backdrop'
          ? 'backdropUrl'
          : slot === 'banner'
          ? 'bannerUrl'
          : 'logoUrl';

      let resolvedUrl = dataUrl;
      if (bundle.serverAssetsWritable) {
        try {
          const resp = await fetch(`/api/upload-asset/${selectedEntry.mal_id}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ slot, filename: file.name, dataUrl }),
          });
          const res = await resp.json();
          if (res.ok && res.url) {
            resolvedUrl = res.url;
          }
        } catch {
          // keep dataUrl
        }
      }

      const nextSlots: ActiveSlots = { ...bundle.activeSlots, [slotKey]: resolvedUrl };
      saveLocalOverride(selectedEntry.mal_id, nextSlots);
      setBundle((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          activeSlots: nextSlots,
          sources: {
            ...prev.sources,
            custom: {
              ...prev.sources.custom,
              [slot]: { dataUrl: resolvedUrl, filename: file.name, filesize: file.size },
            },
          },
        };
      });
      setSlotUrlInputs((prev) => ({ ...prev, [slotKey]: resolvedUrl }));
      setActionMessage(`Custom ${slot} uploaded & saved to active slots!`);
      setUploadingSlot(null);
    };
    reader.readAsDataURL(file);
  };

  const handleAvatarFileUpload = async (
    va: VoiceActorPair,
    avatarRole: 'character' | 'actor',
    file: File | undefined
  ) => {
    if (!file || !selectedEntry || !bundle) return;
    setActionMessage(`Uploading custom ${avatarRole} avatar for ${va.characterName}...`);
    const reader = new FileReader();
    reader.onload = async () => {
      const dataUrl = reader.result as string;
      let resolvedUrl = dataUrl;
      if (bundle.serverAssetsWritable) {
        try {
          const resp = await fetch(`/api/upload-asset/${selectedEntry.mal_id}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              slot: 'avatar',
              targetId: String(va.characterId),
              avatarRole,
              dataUrl,
            }),
          });
          const res = await resp.json();
          if (res.ok && res.url) resolvedUrl = res.url;
        } catch {
          // keep dataUrl
        }
      }

      if (avatarRole === 'actor') {
        await handleUpdateAvatarOverride(
          va,
          { actorCustomUrl: resolvedUrl, activeMode: 'actor', included: true },
          `Custom VA avatar saved for ${va.actorName || va.characterName}.`
        );
      } else {
        await handleUpdateAvatarOverride(
          va,
          { characterCustomUrl: resolvedUrl, activeMode: 'custom', included: true },
          `Custom character avatar saved for ${va.characterName}.`
        );
      }
    };
    reader.readAsDataURL(file);
  };

  const handleStaffFileUpload = async (st: StaffMember, file: File | undefined) => {
    if (!file || !selectedEntry || !bundle) return;
    setActionMessage(`Uploading custom avatar for ${st.name}...`);
    const reader = new FileReader();
    reader.onload = async () => {
      const dataUrl = reader.result as string;
      let resolvedUrl = dataUrl;
      if (bundle.serverAssetsWritable) {
        try {
          const resp = await fetch(`/api/upload-asset/${selectedEntry.mal_id}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              slot: 'staff_avatar',
              targetId: String(st.id),
              dataUrl,
            }),
          });
          const res = await resp.json();
          if (res.ok && res.url) resolvedUrl = res.url;
        } catch {
          // keep dataUrl
        }
      }
      await handleUpdateStaffOverride(
        st,
        { customUrl: resolvedUrl, included: true },
        `Custom staff avatar saved for ${st.name}.`
      );
    };
    reader.readAsDataURL(file);
  };

  const fetchImageBytes = async (
    preferredLocalUrl: string | undefined,
    remoteUrl: string | null | undefined,
    fallbackExt = '.jpg'
  ): Promise<{ bytes: Uint8Array; ext: string } | null> => {
    const candidates: string[] = [];
    if (preferredLocalUrl) candidates.push(preferredLocalUrl);
    if (remoteUrl) {
      if (remoteUrl.startsWith('data:image/')) {
        const match = remoteUrl.match(/^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/i);
        if (match) {
          const ext = match[1].toLowerCase() === 'jpeg' ? '.jpg' : `.${match[1].toLowerCase()}`;
          const bin = Uint8Array.from(atob(match[2]), (c) => c.charCodeAt(0));
          return { bytes: bin, ext };
        }
      }
      if (bundle?.serverAssetsWritable && remoteUrl.startsWith('https://')) {
        candidates.push(`/api/asset-proxy?url=${encodeURIComponent(remoteUrl)}`);
      }
      candidates.push(remoteUrl);
    }

    for (const src of candidates) {
      try {
        const resp = await fetch(src);
        if (!resp.ok) continue;
        const ct = resp.headers.get('content-type') || '';
        if (ct && !ct.toLowerCase().startsWith('image/')) continue;
        const buf = new Uint8Array(await resp.arrayBuffer());
        if (buf.byteLength < 200) continue;
        return { bytes: buf, ext: inferExtFromTypeOrUrl(ct, src, fallbackExt) };
      } catch {
        // try next candidate
      }
    }
    return null;
  };

  const handleDownloadSingleAsset = async (
    sourceLabel: string,
    slotName: string,
    localUrl: string | undefined,
    remoteUrl: string | null | undefined,
    fallbackExt = '.jpg'
  ) => {
    if (!selectedEntry) return;
    setActionMessage(`Downloading ${sourceLabel} ${slotName}...`);
    const fetched = await fetchImageBytes(localUrl, remoteUrl, fallbackExt);
    if (!fetched) {
      setActionMessage(`Could not download ${sourceLabel} ${slotName} (CORS restricted or unavailable).`);
      return;
    }
    const blob = new Blob([new Uint8Array(fetched.bytes)], {
      type: fetched.ext === '.png' ? 'image/png' : fetched.ext === '.webp' ? 'image/webp' : 'image/jpeg',
    });
    triggerBlobDownload(blob, `${selectedEntry.mal_id}-${sourceLabel}-${slotName}${fetched.ext}`);
    setActionMessage(`Downloaded ${selectedEntry.mal_id}-${sourceLabel}-${slotName}${fetched.ext}`);
  };

  const handleDownloadAllSourcesZip = async () => {
    if (!selectedEntry || !bundle) return;
    setZipLoading('all');
    setActionMessage('Packing ALL media assets & custom overrides into ZIP (zero limits)...');

    try {
      const zipEntries: Array<{ path: string; content: string | Uint8Array }> = [];
      const mid = selectedEntry.mal_id;
      let totalCount = 0;

      // 1. Active Primary Slots
      const activeSlotDownloads: Array<{ key: string; url: string; fallbackExt: string }> = [
        { key: 'active/poster', url: bundle.activeSlots.posterUrl, fallbackExt: '.jpg' },
        { key: 'active/hero_backdrop', url: bundle.activeSlots.backdropUrl, fallbackExt: '.jpg' },
        { key: 'active/banner', url: bundle.activeSlots.bannerUrl, fallbackExt: '.jpg' },
        { key: 'active/title_logo', url: bundle.activeSlots.logoUrl, fallbackExt: '.png' },
      ];

      await Promise.all(
        activeSlotDownloads.map(async (item) => {
          if (!item.url) return;
          const res = await fetchImageBytes(undefined, item.url, item.fallbackExt);
          if (res) {
            zipEntries.push({ path: `${mid}/${item.key}${res.ext}`, content: res.bytes });
            totalCount += 1;
          }
        })
      );

      // 2. Official MAL
      const malRes = await fetchImageBytes(bundle.sources.mal.saved.poster, bundle.sources.mal.poster, '.jpg');
      if (malRes) {
        zipEntries.push({ path: `${mid}/mal/poster${malRes.ext}`, content: malRes.bytes });
        totalCount += 1;
      }

      // 3. AniList Cover & Banner
      const [alCoverRes, alBannerRes] = await Promise.all([
        fetchImageBytes(bundle.sources.anilist.saved.cover, bundle.sources.anilist.cover, '.jpg'),
        fetchImageBytes(bundle.sources.anilist.saved.banner, bundle.sources.anilist.banner, '.jpg'),
      ]);
      if (alCoverRes) {
        zipEntries.push({ path: `${mid}/anilist/cover${alCoverRes.ext}`, content: alCoverRes.bytes });
        totalCount += 1;
      }
      if (alBannerRes) {
        zipEntries.push({ path: `${mid}/anilist/banner${alBannerRes.ext}`, content: alBannerRes.bytes });
        totalCount += 1;
      }

      // ALL Characters & Voice Actors (honoring avatarOverrides!)
      const avatarOverrides = bundle.activeSlots.avatarOverrides || {};
      await Promise.all(
        bundle.sources.anilist.voiceActors.map(async (va, idx) => {
          const ov = avatarOverrides[String(va.characterId)];
          if (ov?.included === false) return;
          const charUrl = ov?.characterCustomUrl || va.characterImage;
          const actorUrl = ov?.actorCustomUrl || va.actorImage || charUrl;
          const chosenAvatarUrl =
            ov?.activeMode === 'actor'
              ? actorUrl
              : ov?.activeMode === 'custom'
              ? ov.characterCustomUrl || ov.actorCustomUrl || charUrl
              : charUrl;

          const [avRes, vaRes] = await Promise.all([
            chosenAvatarUrl ? fetchImageBytes(undefined, chosenAvatarUrl, '.jpg') : null,
            actorUrl ? fetchImageBytes(undefined, actorUrl, '.jpg') : null,
          ]);
          if (avRes) {
            zipEntries.push({
              path: `${mid}/anilist/avatars/${idx + 1}_${va.characterId}${avRes.ext}`,
              content: avRes.bytes,
            });
            totalCount += 1;
          }
          if (vaRes) {
            const cleanName = (va.actorName || va.characterName).replace(/[^a-zA-Z0-9_-]/g, '_');
            zipEntries.push({
              path: `${mid}/cast_voice_actors/${idx + 1}_${cleanName}${vaRes.ext}`,
              content: vaRes.bytes,
            });
            totalCount += 1;
          }
        })
      );

      // ALL Staff (honoring staffOverrides!)
      const staffOverrides = bundle.activeSlots.staffOverrides || {};
      await Promise.all(
        bundle.sources.anilist.staff.map(async (st, idx) => {
          const ov = staffOverrides[String(st.id)];
          if (ov?.included === false) return;
          const res = await fetchImageBytes(undefined, ov?.customUrl || st.image, '.jpg');
          if (res) {
            const cleanRole = st.role.replace(/[^a-zA-Z0-9_-]/g, '_');
            const cleanName = st.name.replace(/[^a-zA-Z0-9_-]/g, '_');
            zipEntries.push({
              path: `${mid}/production_staff/${idx + 1}_${cleanRole}_${cleanName}${res.ext}`,
              content: res.bytes,
            });
            totalCount += 1;
          }
        })
      );

      // 4. ALL TMDB Logos, Backdrops, Posters
      await Promise.all(
        bundle.sources.tmdb.logos.map(async (lg) => {
          const url = qualityMode === 'original' ? lg.url : lg.previewUrl;
          const res = await fetchImageBytes(undefined, url, '.png');
          if (res) {
            zipEntries.push({ path: `${mid}/tmdb/logos/${lg.language}_${lg.id}${res.ext}`, content: res.bytes });
            totalCount += 1;
          }
        })
      );

      await Promise.all(
        bundle.sources.tmdb.backdrops.map(async (bd, idx) => {
          const url = qualityMode === 'original' ? bd.url : bd.previewUrl;
          const res = await fetchImageBytes(undefined, url, '.jpg');
          if (res) {
            zipEntries.push({ path: `${mid}/tmdb/backdrops/fanart_${idx + 1}${res.ext}`, content: res.bytes });
            totalCount += 1;
          }
        })
      );

      await Promise.all(
        bundle.sources.tmdb.posters.map(async (pt, idx) => {
          const url = qualityMode === 'original' ? pt.url : pt.previewUrl;
          const res = await fetchImageBytes(undefined, url, '.jpg');
          if (res) {
            zipEntries.push({ path: `${mid}/tmdb/posters/poster_${idx + 1}${res.ext}`, content: res.bytes });
            totalCount += 1;
          }
        })
      );

      // 5. ALL Season Posters
      await Promise.all(
        (bundle.seasonPosters || []).map(async (sp, idx) => {
          const url = qualityMode === 'original' ? sp.posterUrl : sp.previewUrl;
          const res = await fetchImageBytes(undefined, url, '.jpg');
          if (res) {
            const cleanTitle = (sp.title || `season_${sp.seasonNumber || idx + 1}`).replace(/[^a-zA-Z0-9_-]/g, '_');
            const relPrefix = sp.relationType
              ? `${sp.relationType.toLowerCase()}_`
              : sp.seasonNumber
              ? `s${sp.seasonNumber}_`
              : '';
            zipEntries.push({ path: `${mid}/seasons/${relPrefix}${cleanTitle}${res.ext}`, content: res.bytes });
            totalCount += 1;
          }
        })
      );

      // 6. ALL Episode Preview Stills
      await Promise.all(
        (bundle.episodeStills || []).map(async (ep) => {
          const url = qualityMode === 'original' ? ep.thumbnail : ep.previewThumbnail;
          const res = await fetchImageBytes(undefined, url, '.jpg');
          if (res) {
            const sPrefix = ep.seasonNumber ? `s${String(ep.seasonNumber).padStart(2, '0')}_` : '';
            const paddedEp = String(ep.episodeNumber).padStart(2, '0');
            const cleanTitle = (ep.title || `episode_${ep.episodeNumber}`).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 30);
            zipEntries.push({ path: `${mid}/episodes/${sPrefix}ep${paddedEp}_${cleanTitle}${res.ext}`, content: res.bytes });
            totalCount += 1;
          }
        })
      );

      zipEntries.push({
        path: `${mid}/metadata_site_spec.json`,
        content: `${JSON.stringify(
          {
            mal_id: mid,
            title: bundle.title,
            quality: qualityMode,
            active_slots: bundle.activeSlots,
            cast_voice_actors: bundle.sources.anilist.voiceActors,
            production_staff: bundle.sources.anilist.staff,
            posters_count: bundle.sources.tmdb.posters.length,
            logos_count: bundle.sources.tmdb.logos.length,
            backdrops_count: bundle.sources.tmdb.backdrops.length,
            season_posters_count: (bundle.seasonPosters || []).length,
            episode_stills_count: (bundle.episodeStills || []).length,
            exported_at: new Date().toISOString(),
          },
          null,
          2
        )}\n`,
      });

      const blob = buildZipBlob(zipEntries);
      triggerBlobDownload(blob, `${mid}-metadata-site-assets.zip`);
      setActionMessage(`Downloaded ${mid}-metadata-site-assets.zip (${totalCount} files + metadata_site_spec.json).`);
    } finally {
      setZipLoading(null);
    }
  };

  const handleSaveAllToServerDisk = async () => {
    if (!selectedEntry || !bundle || !bundle.serverAssetsWritable) return;
    setSavingToDisk(true);
    setActionMessage(
      `Saving active slots, ALL sources, ALL ${bundle.sources.anilist.voiceActors.length} cast/avatars, ALL ${bundle.sources.anilist.staff.length} staff, and manifest.json to data/assets/${selectedEntry.mal_id}/...`
    );

    try {
      const resp = await fetch(`/api/save-assets/${selectedEntry.mal_id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: bundle.title,
          activeSlots: bundle.activeSlots,
          mal: { poster: bundle.sources.mal.poster },
          anilist: {
            cover: bundle.sources.anilist.cover,
            banner: bundle.sources.anilist.banner,
          },
          voiceActors: bundle.sources.anilist.voiceActors,
          staff: bundle.sources.anilist.staff,
          tmdb: {
            poster: bundle.activeSlots.posterUrl || bundle.sources.tmdb.posters[0]?.url,
            backdrop: bundle.activeSlots.backdropUrl || bundle.sources.tmdb.backdrops[0]?.url,
            logo: bundle.activeSlots.logoUrl || bundle.sources.tmdb.logos[0]?.url,
            logos: bundle.sources.tmdb.logos,
          },
          seasons: bundle.seasonPosters || [],
          episodes: bundle.episodeStills || [],
        }),
      });
      const data = await resp.json();
      if (data.ok) {
        setActionMessage(
          `Saved ${data.savedCount} files (including active slots, banners, avatars & manifest.json) into data/assets/${selectedEntry.mal_id}/!`
        );
      } else {
        setActionMessage(`Save error: ${data.error || 'Unknown error'}`);
      }
    } catch (err) {
      setActionMessage(`Save failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSavingToDisk(false);
    }
  };

  const handleSyncAndRunGitHubAction = async (dispatchWorkflow: boolean) => {
    const cleanSlug = repoSlug.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\/+$/, '');
    if (!cleanSlug || !cleanSlug.includes('/')) {
      setActionMessage('Enter a valid GitHub repository slug (e.g. enterxera/Resource-ExE-04).');
      return;
    }

    const overridesPayload = {
      ...loadLocalOverridesMap(),
      ...(selectedEntry && bundle ? { [String(selectedEntry.mal_id)]: bundle.activeSlots } : {}),
    };

    const fullUiSelections = {
      runConfig: currentRunConfig,
      animeOverrides: overridesPayload,
      updatedAt: new Date().toISOString(),
    };

    if (!githubToken.trim() && !bundle?.serverAssetsWritable) {
      // Static fallback: save locally and download ui_selections.json
      const blob = new Blob([`${JSON.stringify(fullUiSelections, null, 2)}\n`], {
        type: 'application/json',
      });
      triggerBlobDownload(blob, 'ui_selections.json');
      setActionMessage('Saved UI selections in browser & downloaded ui_selections.json. Add a GitHub PAT to dispatch directly!');
      return;
    }

    setDispatchingRun(true);
    setActionMessage(
      dispatchWorkflow
        ? `Syncing UI selections to ${cleanSlug} & dispatching GitHub Action...`
        : `Saving UI selections & overrides to ${cleanSlug}...`
    );

    try {
      if (bundle?.serverAssetsWritable) {
        if (!githubToken.trim()) {
          // Save locally on server even if no token
          const resp = await fetch('/api/ui-selections', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(fullUiSelections),
          });
          if (resp.ok) {
            if (dispatchWorkflow) {
              setActionMessage(
                'Saved selections locally to data/assets/ui_selections.json. Enter a GitHub Token (PAT) above to auto-commit & run the GitHub Action!'
              );
            } else {
              setActionMessage('Saved all UI selections & overrides to data/assets/ui_selections.json!');
            }
          }
          setDispatchingRun(false);
          return;
        }

        const resp = await fetch('/api/github/sync-and-dispatch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            repoSlug: cleanSlug,
            branch: githubBranch || 'main',
            token: githubToken.trim(),
            runConfig: currentRunConfig,
            uiSelections: fullUiSelections,
            commitSelections: true,
          }),
        });
        const data = await resp.json();
        if (!resp.ok) {
          throw new Error(data.error || `HTTP ${resp.status}`);
        }
        setActionMessage(
          `Synced ${(data.committedFiles || []).length} file(s) & triggered GitHub Action on ${cleanSlug}!`
        );
        // Refresh recent runs
        fetch(`/api/github/runs?repoSlug=${encodeURIComponent(cleanSlug)}`, {
          headers: { 'x-github-token': githubToken.trim() },
        })
          .then((r) => (r.ok ? r.json() : null))
          .then((rData) => {
            if (rData?.runs) setRecentRuns(rData.runs);
          })
          .catch(() => {});
      } else {
        // Pure browser GitHub API path (GitHub Pages mode)
        const [owner, repo] = cleanSlug.split('/');
        const headers = {
          Authorization: `Bearer ${githubToken.trim()}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
        };
        const fileUrl = `https://api.github.com/repos/${owner}/${repo}/contents/data/assets/ui_selections.json`;
        let sha: string | undefined;
        const getResp = await fetch(`${fileUrl}?ref=${encodeURIComponent(githubBranch || 'main')}`, { headers });
        if (getResp.ok) {
          const existing = await getResp.json();
          sha = existing.sha;
        }
        const jsonText = `${JSON.stringify(fullUiSelections, null, 2)}\n`;
        const b64 = btoa(unescape(encodeURIComponent(jsonText)));
        const putResp = await fetch(fileUrl, {
          method: 'PUT',
          headers,
          body: JSON.stringify({
            message: 'chore(assets): sync UI selections and overrides for workflow run',
            content: b64,
            branch: githubBranch || 'main',
            ...(sha ? { sha } : {}),
          }),
        });
        if (!putResp.ok) throw new Error(`Failed committing ui_selections.json (${putResp.status})`);

        if (dispatchWorkflow) {
          const dResp = await fetch(
            `https://api.github.com/repos/${owner}/${repo}/actions/workflows/download-assets.yml/dispatches`,
            {
              method: 'POST',
              headers,
              body: JSON.stringify({
                ref: githubBranch || 'main',
                inputs: {
                  sources: currentRunConfig.sources,
                  quality: currentRunConfig.quality,
                  limit: currentRunConfig.limit,
                  offset: currentRunConfig.offset,
                  mal_ids: currentRunConfig.mal_ids,
                  logo_langs: currentRunConfig.logo_langs,
                  save_target: currentRunConfig.save_target,
                },
              }),
            }
          );
          if (!dResp.ok) throw new Error(`Workflow dispatch failed (${dResp.status})`);
          setActionMessage(`Committed ui_selections.json & triggered GitHub Action on ${cleanSlug}!`);
        } else {
          setActionMessage(`Committed ui_selections.json to ${cleanSlug}!`);
        }
      }
    } catch (err) {
      setActionMessage(`GitHub sync error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setDispatchingRun(false);
    }
  };

  const handleRunLocalBatch = async () => {
    if (!bundle?.serverAssetsWritable) return;
    setRunningLocalBatch(true);
    setLocalBatchLogs(null);
    setActionMessage('Running download_assets.py locally on server with your UI selections...');
    try {
      const overridesPayload = {
        ...loadLocalOverridesMap(),
        ...(selectedEntry && bundle ? { [String(selectedEntry.mal_id)]: bundle.activeSlots } : {}),
      };
      const resp = await fetch('/api/run-local-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          runConfig: currentRunConfig,
          tmdbApiKey,
          uiSelections: {
            runConfig: currentRunConfig,
            animeOverrides: overridesPayload,
          },
        }),
      });
      const data = await resp.json();
      setLocalBatchLogs(data.logs || '');
      if (data.ok) {
        setActionMessage('Local batch run completed & saved to data/assets/ and manifest.json!');
      } else {
        setActionMessage(`Local batch finished with exit code ${data.exitCode}. Check logs below.`);
      }
    } catch (err) {
      setActionMessage(`Local run failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setRunningLocalBatch(false);
    }
  };

  const ghCliCommand = useMemo(() => {
    const cleanSlug = repoSlug.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\/+$/, '') || 'enterxera/Resource-ExE-04';
    return `gh workflow run download-assets.yml --repo ${cleanSlug} -f sources="${currentRunConfig.sources}" -f quality="${currentRunConfig.quality}" -f limit="${currentRunConfig.limit}" -f offset="${currentRunConfig.offset}" -f mal_ids="${currentRunConfig.mal_ids}" -f logo_langs="${currentRunConfig.logo_langs}" -f save_target="${currentRunConfig.save_target}"`;
  }, [repoSlug, currentRunConfig]);

  // Filtered Cast & Staff
  const filteredVoiceActors = useMemo(() => {
    const list = bundle?.sources.anilist.voiceActors || [];
    const q = characterSearch.trim().toLowerCase();
    const avOverrides = bundle?.activeSlots.avatarOverrides || {};
    return list.filter((va) => {
      if (characterRoleFilter === 'MAIN' && va.characterRole !== 'MAIN') return false;
      if (characterRoleFilter === 'SUPPORTING' && va.characterRole !== 'SUPPORTING') return false;
      if (characterRoleFilter === 'CUSTOMIZED' && !avOverrides[String(va.characterId)]) return false;
      if (q) {
        const hay = `${va.characterName} ${va.characterNativeName || ''} ${va.actorName || ''} ${va.actorNativeName || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [bundle, characterSearch, characterRoleFilter]);

  const staffRoles = useMemo(() => {
    const list = bundle?.sources.anilist.staff || [];
    const roles = new Set<string>();
    for (const s of list) {
      if (s.role) roles.add(s.role);
    }
    return Array.from(roles).slice(0, 12);
  }, [bundle]);

  const filteredStaff = useMemo(() => {
    const list = bundle?.sources.anilist.staff || [];
    const q = staffSearch.trim().toLowerCase();
    return list.filter((st) => {
      if (staffCategoryFilter !== 'ALL' && st.role !== staffCategoryFilter) return false;
      if (q) {
        const hay = `${st.name} ${st.nativeName || ''} ${st.role} ${(st.occupations || []).join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [bundle, staffSearch, staffCategoryFilter]);

  if (!selectedEntry) return null;

  const title =
    selectedEntry.title_english || selectedEntry.title_romaji || `Anime #${selectedEntry.mal_id}`;
  const cleanSlug = repoSlug.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\/+$/, '');
  const workflowUrl = `https://github.com/${
    cleanSlug || 'enterxera/Resource-ExE-04'
  }/actions/workflows/download-assets.yml`;

  const filteredLogos =
    bundle?.sources.tmdb.logos.filter((l) => {
      if (logoLangFilter === 'all') return true;
      if (logoLangFilter === 'en') return l.language === 'en';
      if (logoLangFilter === 'ja') return l.language === 'ja';
      return l.language !== 'en' && l.language !== 'ja';
    }) || [];

  const showMal = activeSourceTab === 'all' || activeSourceTab === 'mal';
  const showAnilist = activeSourceTab === 'all' || activeSourceTab === 'anilist';
  const showTmdb = activeSourceTab === 'all' || activeSourceTab === 'tmdb';

  return (
    <div className="border border-zinc-800 rounded-xl bg-zinc-900/30 overflow-hidden space-y-0">
      {/* 1. Header Toolbar */}
      <div className="p-5 border-b border-zinc-800 bg-zinc-900/60 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1 min-w-0">
          <div className="text-xs font-mono text-zinc-400 tabular-nums flex items-center gap-2 flex-wrap">
            <span>MAL #{selectedEntry.mal_id}</span>
            {selectedEntry.anilist_id && (
              <>
                <span aria-hidden="true">·</span>
                <span>AniList #{selectedEntry.anilist_id}</span>
              </>
            )}
            <span aria-hidden="true">·</span>
            <span className="text-emerald-400 flex items-center gap-1">
              <HardDrive className="w-3.5 h-3.5" />
              Saves to: data/assets/{selectedEntry.mal_id}/
            </span>
          </div>
          <h3 className="text-base font-semibold text-zinc-50 truncate">
            Metadata Site Assets &amp; Media Studio — {title}
          </h3>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <div className="inline-flex items-center p-1 bg-zinc-950 border border-zinc-800 rounded-lg text-xs">
            <button
              type="button"
              onClick={() => setQualityMode('original')}
              className={`px-2.5 py-1 rounded font-medium transition-colors cursor-pointer ${
                qualityMode === 'original' ? 'bg-zinc-800 text-emerald-400' : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              Full Quality (4K / Original)
            </button>
            <button
              type="button"
              onClick={() => setQualityMode('standard')}
              className={`px-2.5 py-1 rounded font-medium transition-colors cursor-pointer ${
                qualityMode === 'standard' ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              Standard (1080p/720p)
            </button>
          </div>

          <button
            type="button"
            disabled={loading || zipLoading !== null || !bundle}
            onClick={handleDownloadAllSourcesZip}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 text-zinc-950 rounded-lg transition-colors cursor-pointer whitespace-nowrap shrink-0"
          >
            {zipLoading === 'all' ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <FolderDown className="w-3.5 h-3.5" />
            )}
            Download Site Assets (ZIP)
          </button>

          {bundle?.serverAssetsWritable && (
            <button
              type="button"
              disabled={loading || savingToDisk}
              onClick={handleSaveAllToServerDisk}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium bg-zinc-100 hover:bg-zinc-200 disabled:opacity-50 text-zinc-950 rounded-lg transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              {savingToDisk ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
              Save All &amp; Active to Disk
            </button>
          )}

          <button
            type="button"
            onClick={() => setShowRunConsole((v) => !v)}
            className={`inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium border rounded-lg transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
              showRunConsole
                ? 'bg-emerald-950/50 border-emerald-500/60 text-emerald-300'
                : 'bg-zinc-900 hover:bg-zinc-800 border-zinc-800 text-zinc-200'
            }`}
          >
            <GitBranch className="w-3.5 h-3.5" />
            GitHub Run &amp; Sync
          </button>
        </div>
      </div>

      {actionMessage && (
        <div className="px-5 py-2.5 border-b border-zinc-800 bg-zinc-950/70 text-xs text-emerald-300 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <Check className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">{actionMessage}</span>
          </div>
          <button
            type="button"
            onClick={() => setActionMessage(null)}
            className="text-zinc-500 hover:text-zinc-300 shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {error && (
        <div className="px-5 py-3 border-b border-zinc-800 bg-red-950/30 text-xs text-red-300">{error}</div>
      )}

      {/* GitHub Action Run & UI Selections Auto-Sync Console */}
      {showRunConsole && (
        <div className="p-5 border-b border-zinc-800 bg-zinc-950/80 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="space-y-0.5">
              <h4 className="text-xs font-semibold text-zinc-100 flex items-center gap-2">
                <GitBranch className="w-4 h-4 text-emerald-400" />
                GitHub Action Run &amp; UI Selections Sync (Auto-Saved)
              </h4>
              <p className="text-[11px] text-zinc-400">
                Everything you select here &amp; in Active Slots / Avatars is auto-saved to{' '}
                <span className="font-mono text-zinc-300">data/assets/ui_selections.json</span> and synced into your GitHub workflow run.
              </p>
            </div>
            <a
              href={workflowUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-[11px] text-zinc-400 hover:text-emerald-300 whitespace-nowrap"
            >
              Open GitHub Actions Page
              <ExternalLink className="w-3 h-3" />
            </a>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
            <div className="space-y-1">
              <label className="text-[11px] text-zinc-400">GitHub Repository (owner/repo)</label>
              <input
                type="text"
                value={repoSlug}
                onChange={(e) => onRepoSlugChange(e.target.value)}
                placeholder="enterxera/Resource-ExE-04"
                className="w-full px-2.5 py-1.5 bg-zinc-900 border border-zinc-800 rounded text-zinc-100 font-mono text-xs focus:outline-none focus:border-emerald-500"
              />
            </div>

            <div className="space-y-1">
              <label className="text-[11px] text-zinc-400 flex items-center justify-between">
                <span>MAL IDs (Selected / Queued)</span>
                {queuedMalIds.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setCustomMalIdsInput('');
                      onClearQueue();
                    }}
                    className="text-[10px] text-amber-400 hover:underline"
                  >
                    Clear Queue ({queuedMalIds.length})
                  </button>
                )}
              </label>
              <input
                type="text"
                value={customMalIdsInput}
                onChange={(e) => setCustomMalIdsInput(e.target.value)}
                placeholder={`Auto: ${effectiveMalIds || selectedEntry.mal_id}`}
                className="w-full px-2.5 py-1.5 bg-zinc-900 border border-zinc-800 rounded text-zinc-100 font-mono text-xs focus:outline-none focus:border-emerald-500"
              />
            </div>

            <div className="space-y-1">
              <label className="text-[11px] text-zinc-400">Save Target</label>
              <select
                value={saveTarget}
                onChange={(e) => setSaveTarget(e.target.value as 'repo' | 'release_archive')}
                className="w-full px-2.5 py-1.5 bg-zinc-900 border border-zinc-800 rounded text-zinc-100 text-xs focus:outline-none focus:border-emerald-500"
              >
                <option value="repo">Commit directly to repo (data/assets/)</option>
                <option value="release_archive">GitHub Release Archive (.tar.gz)</option>
              </select>
            </div>

            <div className="space-y-1">
              <label className="text-[11px] text-zinc-400">GitHub Token (PAT for direct run)</label>
              <input
                type="password"
                value={githubToken}
                onChange={(e) => handleSaveGithubToken(e.target.value)}
                placeholder="ghp_... (repo + workflow scope)"
                className="w-full px-2.5 py-1.5 bg-zinc-900 border border-zinc-800 rounded text-zinc-100 font-mono text-xs focus:outline-none focus:border-emerald-500"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
            <div className="space-y-1">
              <label className="text-[11px] text-zinc-400">Branch</label>
              <input
                type="text"
                value={githubBranch}
                onChange={(e) => setGithubBranch(e.target.value)}
                className="w-full px-2.5 py-1.5 bg-zinc-900 border border-zinc-800 rounded text-zinc-100 font-mono text-xs"
              />
            </div>
            <div className="space-y-1">
              <label className="text-[11px] text-zinc-400">Batch Limit (0 = all)</label>
              <input
                type="text"
                value={runLimit}
                onChange={(e) => setRunLimit(e.target.value)}
                className="w-full px-2.5 py-1.5 bg-zinc-900 border border-zinc-800 rounded text-zinc-100 font-mono text-xs"
              />
            </div>
            <div className="space-y-1">
              <label className="text-[11px] text-zinc-400">Offset</label>
              <input
                type="text"
                value={runOffset}
                onChange={(e) => setRunOffset(e.target.value)}
                className="w-full px-2.5 py-1.5 bg-zinc-900 border border-zinc-800 rounded text-zinc-100 font-mono text-xs"
              />
            </div>
            <div className="space-y-1">
              <label className="text-[11px] text-zinc-400">Synced Inputs Summary</label>
              <div className="px-2.5 py-1.5 bg-zinc-900/60 border border-zinc-800/80 rounded font-mono text-[11px] text-emerald-300 truncate">
                {currentRunConfig.sources} · {currentRunConfig.quality} · {currentRunConfig.logo_langs}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              disabled={dispatchingRun}
              onClick={() => handleSyncAndRunGitHubAction(true)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 text-zinc-950 rounded-lg transition-colors cursor-pointer"
            >
              {dispatchingRun ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
              Save Selections &amp; Run GitHub Action
            </button>

            <button
              type="button"
              disabled={dispatchingRun}
              onClick={() => handleSyncAndRunGitHubAction(false)}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-zinc-800 hover:bg-zinc-700 disabled:opacity-50 text-zinc-100 rounded-lg transition-colors cursor-pointer"
            >
              <Save className="w-3.5 h-3.5" />
              Save Selections to Repo Only
            </button>

            {bundle?.serverAssetsWritable && (
              <button
                type="button"
                disabled={runningLocalBatch}
                onClick={handleRunLocalBatch}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-sky-500/20 hover:bg-sky-500/30 border border-sky-500/40 disabled:opacity-50 text-sky-200 rounded-lg transition-colors cursor-pointer"
              >
                {runningLocalBatch ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="w-3.5 h-3.5" />
                )}
                Run Script Locally Now
              </button>
            )}

            <button
              type="button"
              onClick={() => {
                navigator.clipboard.writeText(ghCliCommand).then(() => {
                  setCopiedCli(true);
                  window.setTimeout(() => setCopiedCli(false), 1800);
                });
              }}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-zinc-300 rounded-lg transition-colors cursor-pointer"
            >
              {copiedCli ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
              {copiedCli ? 'Copied gh CLI!' : 'Copy gh workflow run CLI'}
            </button>
          </div>

          {recentRuns.length > 0 && (
            <div className="pt-2 space-y-1.5">
              <div className="text-[11px] font-medium text-zinc-400">Recent GitHub Action Runs:</div>
              <div className="flex flex-wrap gap-2">
                {recentRuns.map((run) => (
                  <a
                    key={run.id}
                    href={run.html_url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded border border-zinc-800 bg-zinc-900 text-[11px] text-zinc-300 hover:border-emerald-500/50"
                  >
                    <span className="font-mono">#{run.id}</span>
                    <span className="text-emerald-400">{run.conclusion || run.status}</span>
                    <ExternalLink className="w-3 h-3 text-zinc-500" />
                  </a>
                ))}
              </div>
            </div>
          )}

          {localBatchLogs && (
            <pre className="p-3 rounded-lg bg-zinc-900 border border-zinc-800 text-[11px] font-mono text-zinc-300 max-h-48 overflow-auto whitespace-pre-wrap">
              {localBatchLogs}
            </pre>
          )}
        </div>
      )}

      {/* Source Switcher & TMDB API Key Bar */}
      <div className="px-5 py-3 border-b border-zinc-800 bg-zinc-950/40 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-center gap-1.5 overflow-x-auto pb-1 sm:pb-0">
          <span className="text-xs font-medium text-zinc-400 mr-2 flex items-center gap-1">
            <SlidersHorizontal className="w-3.5 h-3.5 text-emerald-400" /> Source:
          </span>
          {(
            [
              { id: 'all', label: 'All Sources Combined' },
              { id: 'mal', label: '1. Official MAL CDN' },
              { id: 'anilist', label: '2. AniList (Covers/Banners/Cast/Staff)' },
              { id: 'tmdb', label: '3. TMDB (Posters/Backdrops/Logos)' },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveSourceTab(tab.id)}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                activeSourceTab === tab.id
                  ? 'bg-emerald-500 text-zinc-950 font-semibold'
                  : 'bg-zinc-900 hover:bg-zinc-800 text-zinc-300 border border-zinc-800'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setShowKeyModal(!showKeyModal)}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors cursor-pointer ${
              tmdbApiKey
                ? 'bg-emerald-950/40 border-emerald-500/50 text-emerald-300'
                : 'bg-zinc-900 hover:bg-zinc-800 border-zinc-800 text-zinc-300'
            }`}
          >
            <Key className="w-3.5 h-3.5 text-amber-400" />
            {tmdbApiKey ? 'TMDB API Configured' : 'Configure TMDB API Key'}
          </button>
        </div>
      </div>

      {showKeyModal && (
        <div className="px-5 py-4 border-b border-zinc-800 bg-zinc-950/90 space-y-3">
          <div className="flex items-center justify-between">
            <h5 className="text-xs font-semibold text-zinc-100 flex items-center gap-2">
              <Key className="w-4 h-4 text-amber-400" />
              Configure Optional TMDB API Key (v3)
            </h5>
            <button
              type="button"
              onClick={() => setShowKeyModal(false)}
              className="text-xs text-zinc-400 hover:text-zinc-200"
            >
              Close
            </button>
          </div>
          <p className="text-xs text-zinc-400">
            Provide your TMDB API Key to unlock ALL official 4K/Original posters, fanart backdrops, multi-language transparent logos, and season/episode stills directly from TMDB.
          </p>
          <div className="flex items-center gap-2">
            <input
              type="password"
              placeholder="Paste your TMDB API key..."
              value={keyInput}
              onChange={(e) => setKeyInput(e.target.value)}
              className="flex-1 px-3 py-2 text-xs bg-zinc-900 border border-zinc-800 rounded-lg text-zinc-100 focus:outline-none focus:border-emerald-500"
            />
            <button
              type="button"
              onClick={() => {
                handleSaveTmdbApiKey(keyInput);
                setShowKeyModal(false);
              }}
              className="px-4 py-2 text-xs font-semibold bg-emerald-500 hover:bg-emerald-400 text-zinc-950 rounded-lg transition-colors cursor-pointer"
            >
              Save Key
            </button>
            {tmdbApiKey && (
              <button
                type="button"
                onClick={() => {
                  setKeyInput('');
                  handleSaveTmdbApiKey('');
                  setShowKeyModal(false);
                }}
                className="px-3 py-2 text-xs font-medium bg-red-950/40 hover:bg-red-950/60 border border-red-900/50 text-red-300 rounded-lg transition-colors"
              >
                Clear
              </button>
            )}
          </div>
        </div>
      )}

      <div className="p-5 space-y-8 divide-y divide-zinc-800/80">
        {/* 2. Active Slot Configuration (Hero, Poster, Banner, Title Logo) with Upload + Custom URL */}
        <div className="space-y-3 pt-1">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <h4 className="text-sm font-semibold text-zinc-100 flex items-center gap-2">
                <Sparkles className="w-4 h-4 text-emerald-400" />
                Active Site Display Slots (Poster, Hero Backdrop, Banner &amp; Logo)
              </h4>
              <p className="text-xs text-zinc-400">
                Upload a custom file, paste any HTTPS image URL, or pick from the galleries below. Every change auto-saves!
              </p>
            </div>
            <span className="text-xs text-zinc-500 font-mono">data/assets/{selectedEntry.mal_id}/active/</span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            {(
              [
                {
                  slot: 'poster' as const,
                  slotKey: 'posterUrl' as const,
                  label: 'Active Poster',
                  accept: 'image/png,image/jpeg,image/webp',
                  ref: posterUploadRef,
                  aspect: 'aspect-[2/3]',
                  fit: 'object-cover',
                },
                {
                  slot: 'backdrop' as const,
                  slotKey: 'backdropUrl' as const,
                  label: 'Active Hero / Backdrop',
                  accept: 'image/png,image/jpeg,image/webp',
                  ref: backdropUploadRef,
                  aspect: 'aspect-video',
                  fit: 'object-cover',
                },
                {
                  slot: 'banner' as const,
                  slotKey: 'bannerUrl' as const,
                  label: 'Active Banner',
                  accept: 'image/png,image/jpeg,image/webp',
                  ref: bannerUploadRef,
                  aspect: 'aspect-video',
                  fit: 'object-cover',
                },
                {
                  slot: 'logo' as const,
                  slotKey: 'logoUrl' as const,
                  label: 'Active Title Logo',
                  accept: 'image/png,image/webp',
                  ref: logoUploadRef,
                  aspect: 'aspect-video',
                  fit: 'object-contain p-2',
                },
              ] as const
            ).map((cfg) => {
              const currentUrl = bundle?.activeSlots[cfg.slotKey] || '';
              return (
                <div
                  key={cfg.slot}
                  className="p-3 rounded-lg border border-zinc-800 bg-zinc-950/50 space-y-2.5 flex flex-col justify-between"
                >
                  <div className="space-y-2">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-medium text-zinc-200">{cfg.label}</span>
                      <div className="flex items-center gap-2">
                        {currentUrl && (
                          <button
                            type="button"
                            onClick={() => handleSetActiveSlot(cfg.slotKey, '')}
                            title="Clear slot"
                            className="text-zinc-500 hover:text-red-400"
                          >
                            <RotateCcw className="w-3 h-3" />
                          </button>
                        )}
                        <label className="text-emerald-400 hover:text-emerald-300 cursor-pointer flex items-center gap-1">
                          <Upload className="w-3 h-3" />
                          {uploadingSlot === cfg.slot ? 'Saving...' : 'Upload'}
                          <input
                            ref={cfg.ref}
                            type="file"
                            accept={cfg.accept}
                            className="hidden"
                            onChange={(e) => handleFileUpload(cfg.slot, e.target.files?.[0])}
                          />
                        </label>
                      </div>
                    </div>
                    <div
                      className={`${cfg.aspect} rounded border border-zinc-800 bg-zinc-900 overflow-hidden flex items-center justify-center`}
                    >
                      {currentUrl ? (
                        <img
                          src={currentUrl}
                          alt={cfg.label}
                          referrerPolicy="no-referrer"
                          className={`w-full h-full ${cfg.fit}`}
                        />
                      ) : (
                        <div className="text-xs text-zinc-600 px-2 text-center">No {cfg.slot} set</div>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-1 pt-1">
                    <input
                      type="text"
                      value={slotUrlInputs[cfg.slotKey]}
                      onChange={(e) =>
                        setSlotUrlInputs((prev) => ({ ...prev, [cfg.slotKey]: e.target.value }))
                      }
                      placeholder={`Paste custom ${cfg.slot} URL...`}
                      className="flex-1 min-w-0 px-2 py-1 text-[11px] bg-zinc-900 border border-zinc-800 rounded text-zinc-200 font-mono focus:outline-none focus:border-emerald-500"
                    />
                    <button
                      type="button"
                      onClick={() => handleSetActiveSlot(cfg.slotKey, slotUrlInputs[cfg.slotKey].trim())}
                      className="px-2 py-1 text-[11px] font-medium bg-zinc-800 hover:bg-emerald-500 hover:text-zinc-950 text-zinc-200 rounded transition-colors shrink-0 cursor-pointer"
                    >
                      Set
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* 2b. Posters & Covers Gallery (Official MAL + AniList + ALL TMDB Posters) */}
        <div className="space-y-4 pt-6">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <h4 className="text-sm font-semibold text-zinc-100 flex items-center gap-2">
                <Film className="w-4 h-4 text-emerald-400" />
                Posters &amp; Covers ({(bundle?.sources.mal.poster ? 1 : 0) + (bundle?.sources.anilist.cover ? 1 : 0) + (bundle?.sources.tmdb.posters.length || 0)} options)
              </h4>
              <p className="text-xs text-zinc-400">
                Choose your preferred vertical poster from Official MAL CDN, AniList, or TMDB.
              </p>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 gap-3.5">
            {showMal && bundle?.sources.mal.poster && (
              <div
                className={`p-2.5 rounded-lg border space-y-2 flex flex-col justify-between ${
                  bundle.activeSlots.posterUrl === bundle.sources.mal.poster
                    ? 'border-emerald-500 bg-emerald-950/20'
                    : 'border-zinc-800 bg-zinc-950/50'
                }`}
              >
                <div className="space-y-1.5">
                  <div className="text-[10px] font-mono text-emerald-400 uppercase">Official MAL CDN</div>
                  <div className="aspect-[2/3] rounded overflow-hidden border border-zinc-800 bg-zinc-900">
                    <img
                      src={bundle.sources.mal.poster}
                      alt="MAL Poster"
                      referrerPolicy="no-referrer"
                      className="w-full h-full object-cover"
                    />
                  </div>
                </div>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => handleSetActiveSlot('posterUrl', bundle.sources.mal.poster!)}
                    className={`flex-1 py-1 text-[11px] font-medium rounded cursor-pointer ${
                      bundle.activeSlots.posterUrl === bundle.sources.mal.poster
                        ? 'bg-emerald-500 text-zinc-950 font-semibold'
                        : 'bg-zinc-800 hover:bg-zinc-700 text-zinc-200'
                    }`}
                  >
                    {bundle.activeSlots.posterUrl === bundle.sources.mal.poster ? 'Active Poster' : 'Set as Poster'}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      handleDownloadSingleAsset('mal', 'poster', bundle.sources.mal.saved.poster, bundle.sources.mal.poster, '.jpg')
                    }
                    className="p-1 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-300"
                  >
                    <Download className="w-3 h-3" />
                  </button>
                </div>
              </div>
            )}

            {showAnilist && bundle?.sources.anilist.cover && (
              <div
                className={`p-2.5 rounded-lg border space-y-2 flex flex-col justify-between ${
                  bundle.activeSlots.posterUrl === bundle.sources.anilist.cover
                    ? 'border-emerald-500 bg-emerald-950/20'
                    : 'border-zinc-800 bg-zinc-950/50'
                }`}
              >
                <div className="space-y-1.5">
                  <div className="text-[10px] font-mono text-sky-400 uppercase">AniList Cover</div>
                  <div className="aspect-[2/3] rounded overflow-hidden border border-zinc-800 bg-zinc-900">
                    <img
                      src={bundle.sources.anilist.cover}
                      alt="AniList Cover"
                      referrerPolicy="no-referrer"
                      className="w-full h-full object-cover"
                    />
                  </div>
                </div>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => handleSetActiveSlot('posterUrl', bundle.sources.anilist.cover!)}
                    className={`flex-1 py-1 text-[11px] font-medium rounded cursor-pointer ${
                      bundle.activeSlots.posterUrl === bundle.sources.anilist.cover
                        ? 'bg-emerald-500 text-zinc-950 font-semibold'
                        : 'bg-zinc-800 hover:bg-zinc-700 text-zinc-200'
                    }`}
                  >
                    {bundle.activeSlots.posterUrl === bundle.sources.anilist.cover ? 'Active Poster' : 'Set as Poster'}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      handleDownloadSingleAsset('anilist', 'cover', bundle.sources.anilist.saved.cover, bundle.sources.anilist.cover, '.jpg')
                    }
                    className="p-1 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-300"
                  >
                    <Download className="w-3 h-3" />
                  </button>
                </div>
              </div>
            )}

            {showTmdb &&
              bundle?.sources.tmdb.posters.map((pt) => {
                const src = qualityMode === 'original' ? pt.url : pt.previewUrl;
                const isActive = bundle.activeSlots.posterUrl === pt.url || bundle.activeSlots.posterUrl === pt.previewUrl;
                return (
                  <div
                    key={pt.id}
                    className={`p-2.5 rounded-lg border space-y-2 flex flex-col justify-between ${
                      isActive ? 'border-emerald-500 bg-emerald-950/20' : 'border-zinc-800 bg-zinc-950/50'
                    }`}
                  >
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between text-[10px] font-mono text-amber-400">
                        <span>TMDB ({pt.language || 'null'})</span>
                        {pt.width && pt.height && (
                          <span className="text-zinc-500">
                            {pt.width}×{pt.height}
                          </span>
                        )}
                      </div>
                      <div className="aspect-[2/3] rounded overflow-hidden border border-zinc-800 bg-zinc-900">
                        <img
                          src={src}
                          alt="TMDB Poster"
                          referrerPolicy="no-referrer"
                          className="w-full h-full object-cover"
                        />
                      </div>
                    </div>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => handleSetActiveSlot('posterUrl', src)}
                        className={`flex-1 py-1 text-[11px] font-medium rounded cursor-pointer ${
                          isActive
                            ? 'bg-emerald-500 text-zinc-950 font-semibold'
                            : 'bg-zinc-800 hover:bg-zinc-700 text-zinc-200'
                        }`}
                      >
                        {isActive ? 'Active Poster' : 'Set as Poster'}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDownloadSingleAsset('tmdb', pt.id, undefined, src, '.jpg')}
                        className="p-1 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-300"
                      >
                        <Download className="w-3 h-3" />
                      </button>
                    </div>
                  </div>
                );
              })}
          </div>
        </div>

        {/* 3. Multi-Language Title Logos */}
        {showTmdb && (
          <div className="space-y-4 pt-6">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h4 className="text-sm font-semibold text-zinc-100 flex items-center gap-2">
                  <Languages className="w-4 h-4 text-sky-400" />
                  Title Logos in Various Languages ({bundle?.sources.tmdb.logos.length || 0} logos)
                </h4>
                <p className="text-xs text-zinc-400">
                  Transparent PNG logos in English, Japanese, and international versions from TMDB.
                </p>
              </div>

              <div className="flex items-center gap-1.5 p-1 bg-zinc-950 border border-zinc-800 rounded-lg text-xs shrink-0">
                {(
                  [
                    { id: 'all', label: 'All Logos' },
                    { id: 'en', label: 'English' },
                    { id: 'ja', label: 'Japanese' },
                    { id: 'other', label: 'Neutral/Other' },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setLogoLangFilter(tab.id)}
                    className={`px-2.5 py-1 rounded font-medium transition-colors cursor-pointer ${
                      logoLangFilter === tab.id ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
            </div>

            {filteredLogos.length > 0 ? (
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
                {filteredLogos.map((lg) => {
                  const isActive = bundle?.activeSlots.logoUrl === lg.url || bundle?.activeSlots.logoUrl === lg.previewUrl;
                  const src = qualityMode === 'original' ? lg.url : lg.previewUrl;
                  return (
                    <div
                      key={lg.id}
                      className={`p-3 rounded-lg border transition-all space-y-2 relative group ${
                        isActive ? 'border-emerald-500 bg-emerald-950/20' : 'border-zinc-800 bg-zinc-950/50'
                      }`}
                    >
                      <div className="flex items-center justify-between text-[11px] text-zinc-400 font-mono">
                        <span>{lg.languageLabel}</span>
                        {lg.width && lg.height && (
                          <span>
                            {lg.width}×{lg.height}
                          </span>
                        )}
                      </div>
                      <div className="aspect-video rounded bg-zinc-900/80 p-2 flex items-center justify-center overflow-hidden">
                        <img
                          src={src}
                          alt={`${title} logo (${lg.languageLabel})`}
                          referrerPolicy="no-referrer"
                          className="max-h-full max-w-full object-contain"
                        />
                      </div>
                      <div className="flex items-center justify-between gap-1 pt-1">
                        <button
                          type="button"
                          onClick={() => handleSetActiveSlot('logoUrl', src)}
                          className={`px-2 py-1 text-[11px] font-medium rounded transition-colors cursor-pointer ${
                            isActive ? 'bg-emerald-500 text-zinc-950 font-semibold' : 'bg-zinc-800 hover:bg-zinc-700 text-zinc-200'
                          }`}
                        >
                          {isActive ? 'Active Logo' : 'Set as Active'}
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDownloadSingleAsset('tmdb', `logo_${lg.language}`, undefined, src, '.png')}
                          title="Download this logo"
                          className="p-1 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-300 transition-colors"
                        >
                          <Download className="w-3 h-3" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="p-6 rounded-lg border border-zinc-800 bg-zinc-950/50 text-xs text-zinc-500 text-center space-y-1">
                <div>No TMDB logos available in this filter.</div>
                <div className="text-zinc-600">Upload a custom transparent PNG logo or paste a logo URL in Active Slots above!</div>
              </div>
            )}
          </div>
        )}

        {/* 4. Banners & Fanart Backdrops (AniList Banner + ALL TMDB Backdrops — Zero Limits!) */}
        <div className="space-y-4 pt-6">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <h4 className="text-sm font-semibold text-zinc-100 flex items-center gap-2">
                <ImageIcon className="w-4 h-4 text-emerald-400" />
                Banners &amp; Backdrops ({(bundle?.sources.anilist.banner ? 1 : 0) + (bundle?.sources.tmdb.backdrops.length || 0)} images)
              </h4>
              <p className="text-xs text-zinc-400">
                Assign ANY AniList wide banner or TMDB backdrop to either your <strong>Active Banner</strong> or <strong>Active Hero Backdrop</strong>.
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {showAnilist && bundle?.sources.anilist.banner && (
              <div
                className={`p-3 rounded-lg border space-y-2 ${
                  bundle.activeSlots.bannerUrl === bundle.sources.anilist.banner ||
                  bundle.activeSlots.backdropUrl === bundle.sources.anilist.banner
                    ? 'border-emerald-500 bg-emerald-950/20'
                    : 'border-zinc-800 bg-zinc-950/50'
                }`}
              >
                <div className="flex items-center justify-between text-[11px] font-mono text-sky-400">
                  <span>AniList Wide Banner</span>
                  <span>Header / Banner</span>
                </div>
                <div className="aspect-video rounded overflow-hidden border border-zinc-800 bg-zinc-900">
                  <img
                    src={bundle.sources.anilist.banner}
                    alt="AniList Banner"
                    referrerPolicy="no-referrer"
                    className="w-full h-full object-cover"
                  />
                </div>
                <div className="flex items-center gap-1.5 pt-1">
                  <button
                    type="button"
                    onClick={() => handleSetActiveSlot('bannerUrl', bundle.sources.anilist.banner!)}
                    className={`flex-1 px-2 py-1 text-[11px] font-medium rounded transition-colors cursor-pointer ${
                      bundle.activeSlots.bannerUrl === bundle.sources.anilist.banner
                        ? 'bg-emerald-500 text-zinc-950 font-semibold'
                        : 'bg-zinc-800 hover:bg-zinc-700 text-zinc-200'
                    }`}
                  >
                    {bundle.activeSlots.bannerUrl === bundle.sources.anilist.banner ? 'Active Banner' : 'Set as Banner'}
                  </button>
                  <button
                    type="button"
                    onClick={() => handleSetActiveSlot('backdropUrl', bundle.sources.anilist.banner!)}
                    className={`flex-1 px-2 py-1 text-[11px] font-medium rounded transition-colors cursor-pointer ${
                      bundle.activeSlots.backdropUrl === bundle.sources.anilist.banner
                        ? 'bg-sky-500 text-zinc-950 font-semibold'
                        : 'bg-zinc-800 hover:bg-zinc-700 text-zinc-200'
                    }`}
                  >
                    {bundle.activeSlots.backdropUrl === bundle.sources.anilist.banner ? 'Active Hero' : 'Set as Hero'}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      handleDownloadSingleAsset('anilist', 'banner', bundle.sources.anilist.saved.banner, bundle.sources.anilist.banner, '.jpg')
                    }
                    className="p-1.5 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-300"
                  >
                    <Download className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            )}

            {showTmdb &&
              bundle?.sources.tmdb.backdrops.map((bd) => {
                const src = qualityMode === 'original' ? bd.url : bd.previewUrl;
                const isHero = bundle.activeSlots.backdropUrl === bd.url || bundle.activeSlots.backdropUrl === bd.previewUrl;
                const isBanner = bundle.activeSlots.bannerUrl === bd.url || bundle.activeSlots.bannerUrl === bd.previewUrl;
                return (
                  <div
                    key={bd.id}
                    className={`p-3 rounded-lg border transition-all space-y-2 ${
                      isHero || isBanner ? 'border-emerald-500 bg-emerald-950/20' : 'border-zinc-800 bg-zinc-950/50'
                    }`}
                  >
                    <div className="flex items-center justify-between text-[11px] text-zinc-400 font-mono">
                      <span>{bd.width ? `${bd.width}×${bd.height}` : 'TMDB Fanart'}</span>
                      {bd.voteAverage !== undefined && <span>Score: {bd.voteAverage.toFixed(1)}</span>}
                    </div>
                    <div className="aspect-video rounded overflow-hidden border border-zinc-800 bg-zinc-900">
                      <img
                        src={src}
                        alt="Backdrop fanart"
                        referrerPolicy="no-referrer"
                        className="w-full h-full object-cover"
                      />
                    </div>
                    <div className="flex items-center gap-1.5 pt-1">
                      <button
                        type="button"
                        onClick={() => handleSetActiveSlot('bannerUrl', src)}
                        className={`flex-1 px-2 py-1 text-[11px] font-medium rounded transition-colors cursor-pointer ${
                          isBanner
                            ? 'bg-emerald-500 text-zinc-950 font-semibold'
                            : 'bg-zinc-800 hover:bg-zinc-700 text-zinc-200'
                        }`}
                      >
                        {isBanner ? 'Active Banner' : 'Set as Banner'}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleSetActiveSlot('backdropUrl', src)}
                        className={`flex-1 px-2 py-1 text-[11px] font-medium rounded transition-colors cursor-pointer ${
                          isHero
                            ? 'bg-sky-500 text-zinc-950 font-semibold'
                            : 'bg-zinc-800 hover:bg-zinc-700 text-zinc-200'
                        }`}
                      >
                        {isHero ? 'Active Hero' : 'Set as Hero'}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDownloadSingleAsset('tmdb', bd.id, undefined, src, '.jpg')}
                        className="p-1.5 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-300"
                      >
                        <Download className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}
          </div>

          {!bundle?.sources.anilist.banner && (!bundle?.sources.tmdb.backdrops || bundle.sources.tmdb.backdrops.length === 0) && (
            <div className="p-6 rounded-lg border border-zinc-800 bg-zinc-950/50 text-xs text-zinc-500 text-center">
              No AniList banner or TMDB backdrops returned. Upload a custom banner/backdrop or paste a URL in Active Slots above!
            </div>
          )}
        </div>

        {/* 5. Full Cast & Japanese Voice Actors (NO Limits + Full Avatar Swap/Upload/URL Edit) */}
        {showAnilist && (
          <div className="space-y-4 pt-6">
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
              <div>
                <h4 className="text-sm font-semibold text-zinc-100 flex items-center gap-2">
                  <Users className="w-4 h-4 text-emerald-400" />
                  Cast &amp; Japanese Voice Actors (Seiyuu) ({filteredVoiceActors.length} of{' '}
                  {bundle?.sources.anilist.voiceActors.length || 0} shown — Unlimited)
                </h4>
                <p className="text-xs text-zinc-400">
                  Swap between Character &amp; Voice Actor portraits, upload custom avatars, paste custom URLs, or toggle inclusion.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={characterSearch}
                    onChange={(e) => setCharacterSearch(e.target.value)}
                    placeholder="Filter character or VA..."
                    className="pl-8 pr-2.5 py-1.5 text-xs bg-zinc-950 border border-zinc-800 rounded-lg text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-emerald-500"
                  />
                </div>
                <select
                  value={characterRoleFilter}
                  onChange={(e) => setCharacterRoleFilter(e.target.value as any)}
                  className="px-2.5 py-1.5 text-xs bg-zinc-950 border border-zinc-800 rounded-lg text-zinc-200 focus:outline-none focus:border-emerald-500"
                >
                  <option value="ALL">All Roles</option>
                  <option value="MAIN">Main Only</option>
                  <option value="SUPPORTING">Supporting Only</option>
                  <option value="CUSTOMIZED">Customized Only</option>
                </select>
              </div>
            </div>

            {filteredVoiceActors.length > 0 ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                {filteredVoiceActors.map((va, idx) => {
                  const ov = bundle?.activeSlots.avatarOverrides?.[String(va.characterId)];
                  const isIncluded = ov?.included !== false;
                  const activeMode = ov?.activeMode || 'character';
                  const charDisplayUrl = ov?.characterCustomUrl || va.characterImage;
                  const actorDisplayUrl = ov?.actorCustomUrl || va.actorImage;
                  const activePortraitUrl =
                    activeMode === 'actor'
                      ? actorDisplayUrl || charDisplayUrl
                      : activeMode === 'custom'
                      ? ov?.characterCustomUrl || ov?.actorCustomUrl || charDisplayUrl
                      : charDisplayUrl;

                  const editKeyChar = `char-${va.characterId}`;
                  const editKeyActor = `actor-${va.characterId}`;
                  const isEditingThis = editingAvatarKey === editKeyChar || editingAvatarKey === editKeyActor;

                  return (
                    <div
                      key={`${va.characterId}-${idx}`}
                      className={`p-3 rounded-lg border space-y-2.5 transition-all ${
                        !isIncluded
                          ? 'border-zinc-800/50 bg-zinc-950/20 opacity-55'
                          : ov
                          ? 'border-emerald-500/60 bg-emerald-950/15'
                          : 'border-zinc-800 bg-zinc-950/50'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2.5">
                          {/* Character Avatar */}
                          <button
                            type="button"
                            title="Use Character Portrait as Active Avatar"
                            onClick={() =>
                              handleUpdateAvatarOverride(
                                va,
                                { activeMode: ov?.characterCustomUrl ? 'custom' : 'character' },
                                `Set ${va.characterName} character portrait as active avatar.`
                              )
                            }
                            className={`relative w-12 h-14 rounded overflow-hidden border-2 bg-zinc-900 shrink-0 cursor-pointer ${
                              activeMode !== 'actor' ? 'border-emerald-500' : 'border-zinc-800 hover:border-zinc-600'
                            }`}
                          >
                            <img
                              src={charDisplayUrl}
                              alt={va.characterName}
                              referrerPolicy="no-referrer"
                              className="w-full h-full object-cover"
                            />
                            <span className="absolute bottom-0 inset-x-0 bg-black/75 text-[8px] font-mono text-zinc-200 text-center py-0.5">
                              CHAR
                            </span>
                          </button>

                          {/* Voice Actor Avatar */}
                          {actorDisplayUrl ? (
                            <button
                              type="button"
                              title="Use Voice Actor Portrait as Active Avatar"
                              onClick={() =>
                                handleUpdateAvatarOverride(
                                  va,
                                  { activeMode: 'actor' },
                                  `Set ${va.actorName || 'VA'} portrait as active avatar for ${va.characterName}.`
                                )
                              }
                              className={`relative w-12 h-14 rounded overflow-hidden border-2 bg-zinc-900 shrink-0 cursor-pointer ${
                                activeMode === 'actor' ? 'border-sky-400' : 'border-zinc-800 hover:border-zinc-600'
                              }`}
                            >
                              <img
                                src={actorDisplayUrl}
                                alt={va.actorName || 'Actor'}
                                referrerPolicy="no-referrer"
                                className="w-full h-full object-cover"
                              />
                              <span className="absolute bottom-0 inset-x-0 bg-black/75 text-[8px] font-mono text-sky-300 text-center py-0.5">
                                SEIYUU
                              </span>
                            </button>
                          ) : (
                            <div className="w-12 h-14 rounded border border-zinc-800 bg-zinc-900 shrink-0 flex items-center justify-center text-zinc-600">
                              <UserCheck className="w-4 h-4" />
                            </div>
                          )}
                        </div>

                        <label className="flex items-center gap-1 text-[10px] text-zinc-400 cursor-pointer select-none">
                          <input
                            type="checkbox"
                            checked={isIncluded}
                            onChange={(e) =>
                              handleUpdateAvatarOverride(
                                va,
                                { included: e.target.checked },
                                `${e.target.checked ? 'Included' : 'Excluded'} ${va.characterName} in saved avatars.`
                              )
                            }
                            className="accent-emerald-500"
                          />
                          Save
                        </label>
                      </div>

                      <div className="space-y-0.5 min-w-0">
                        <div className="text-xs font-semibold text-zinc-100 truncate">{va.characterName}</div>
                        <div className="text-[11px] text-emerald-400 truncate flex items-center gap-1">
                          <span>CV: {va.actorName || 'Japanese VA'}</span>
                        </div>
                        <div className="text-[10px] text-zinc-500 uppercase tracking-wider font-mono flex items-center justify-between">
                          <span>{va.characterRole}</span>
                          <span className="text-zinc-400">
                            Active: {activeMode === 'actor' ? 'VA' : ov?.characterCustomUrl ? 'Custom' : 'Char'}
                          </span>
                        </div>
                      </div>

                      {/* Avatar Upload / URL Swap Controls */}
                      <div className="grid grid-cols-3 gap-1 pt-0.5">
                        <label className="py-1 px-1.5 text-[10px] font-medium bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-emerald-300 rounded cursor-pointer text-center flex items-center justify-center gap-1">
                          <Upload className="w-2.5 h-2.5" />
                          Char
                          <input
                            type="file"
                            accept="image/png,image/jpeg,image/webp"
                            className="hidden"
                            onChange={(e) => handleAvatarFileUpload(va, 'character', e.target.files?.[0])}
                          />
                        </label>
                        <label className="py-1 px-1.5 text-[10px] font-medium bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-sky-300 rounded cursor-pointer text-center flex items-center justify-center gap-1">
                          <Upload className="w-2.5 h-2.5" />
                          VA
                          <input
                            type="file"
                            accept="image/png,image/jpeg,image/webp"
                            className="hidden"
                            onChange={(e) => handleAvatarFileUpload(va, 'actor', e.target.files?.[0])}
                          />
                        </label>
                        <button
                          type="button"
                          onClick={() => {
                            if (isEditingThis) {
                              setEditingAvatarKey(null);
                            } else {
                              setEditingAvatarKey(editKeyChar);
                              setAvatarUrlInput(charDisplayUrl || '');
                            }
                          }}
                          className="py-1 px-1.5 text-[10px] font-medium bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-zinc-300 rounded cursor-pointer flex items-center justify-center gap-1"
                        >
                          <Link2 className="w-2.5 h-2.5" />
                          URL
                        </button>
                      </div>

                      {isEditingThis && (
                        <div className="space-y-1.5 p-2 rounded bg-zinc-900 border border-zinc-700">
                          <div className="flex items-center gap-1 text-[10px]">
                            <button
                              type="button"
                              onClick={() => {
                                setEditingAvatarKey(editKeyChar);
                                setAvatarUrlInput(charDisplayUrl || '');
                              }}
                              className={`px-1.5 py-0.5 rounded ${
                                editingAvatarKey === editKeyChar
                                  ? 'bg-emerald-500 text-zinc-950 font-semibold'
                                  : 'bg-zinc-800 text-zinc-300'
                              }`}
                            >
                              Character URL
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setEditingAvatarKey(editKeyActor);
                                setAvatarUrlInput(actorDisplayUrl || '');
                              }}
                              className={`px-1.5 py-0.5 rounded ${
                                editingAvatarKey === editKeyActor
                                  ? 'bg-sky-500 text-zinc-950 font-semibold'
                                  : 'bg-zinc-800 text-zinc-300'
                              }`}
                            >
                              VA URL
                            </button>
                          </div>
                          <div className="flex items-center gap-1">
                            <input
                              type="text"
                              value={avatarUrlInput}
                              onChange={(e) => setAvatarUrlInput(e.target.value)}
                              placeholder="https://..."
                              className="flex-1 min-w-0 px-2 py-1 text-[10px] bg-zinc-950 border border-zinc-800 rounded text-zinc-100 font-mono"
                            />
                            <button
                              type="button"
                              onClick={() => {
                                const trimmed = avatarUrlInput.trim();
                                if (!trimmed) return;
                                if (editingAvatarKey === editKeyActor) {
                                  handleUpdateAvatarOverride(
                                    va,
                                    { actorCustomUrl: trimmed, activeMode: 'actor', included: true },
                                    `Updated VA avatar URL for ${va.actorName || va.characterName}.`
                                  );
                                } else {
                                  handleUpdateAvatarOverride(
                                    va,
                                    { characterCustomUrl: trimmed, activeMode: 'custom', included: true },
                                    `Updated character avatar URL for ${va.characterName}.`
                                  );
                                }
                                setEditingAvatarKey(null);
                              }}
                              className="px-2 py-1 text-[10px] font-semibold bg-emerald-500 text-zinc-950 rounded cursor-pointer"
                            >
                              Save
                            </button>
                          </div>
                        </div>
                      )}

                      <button
                        type="button"
                        onClick={() =>
                          handleDownloadSingleAsset(
                            'avatar',
                            va.characterName.replace(/\s+/g, '_'),
                            undefined,
                            activePortraitUrl,
                            '.jpg'
                          )
                        }
                        className="w-full py-1 text-[11px] font-medium bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-zinc-300 rounded transition-colors inline-flex items-center justify-center gap-1 cursor-pointer"
                      >
                        <Download className="w-3 h-3" /> Save Active Portrait
                      </button>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="p-6 rounded-lg border border-zinc-800 bg-zinc-950/50 text-xs text-zinc-500 text-center">
                No matching character or voice actor records found.
              </div>
            )}
          </div>
        )}

        {/* 6. Production Staff & Directors (NO Limits + Upload/URL Swap) */}
        {showAnilist && (
          <div className="space-y-4 pt-6">
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
              <div>
                <h4 className="text-sm font-semibold text-zinc-100 flex items-center gap-2">
                  <Globe className="w-4 h-4 text-amber-400" />
                  Directors &amp; Key Production Staff ({filteredStaff.length} of{' '}
                  {bundle?.sources.anilist.staff.length || 0} crew — Unlimited)
                </h4>
                <p className="text-xs text-zinc-400">
                  Directors, Series Composition, Character Designers, Music Composers, and Animation Studios.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={staffSearch}
                    onChange={(e) => setStaffSearch(e.target.value)}
                    placeholder="Filter staff or role..."
                    className="pl-8 pr-2.5 py-1.5 text-xs bg-zinc-950 border border-zinc-800 rounded-lg text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-emerald-500"
                  />
                </div>
                {staffRoles.length > 0 && (
                  <select
                    value={staffCategoryFilter}
                    onChange={(e) => setStaffCategoryFilter(e.target.value)}
                    className="px-2.5 py-1.5 text-xs bg-zinc-950 border border-zinc-800 rounded-lg text-zinc-200 max-w-[180px]"
                  >
                    <option value="ALL">All Staff Roles</option>
                    {staffRoles.map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            </div>

            {filteredStaff.length > 0 ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                {filteredStaff.map((st, idx) => {
                  const stOv = bundle?.activeSlots.staffOverrides?.[String(st.id)];
                  const displayUrl = stOv?.customUrl || st.image;
                  const isIncluded = stOv?.included !== false;
                  return (
                    <div
                      key={`${st.id}-${idx}`}
                      className={`p-3 rounded-lg border space-y-2 ${
                        !isIncluded
                          ? 'border-zinc-800/50 bg-zinc-950/20 opacity-55'
                          : stOv?.customUrl
                          ? 'border-amber-500/60 bg-amber-950/15'
                          : 'border-zinc-800 bg-zinc-950/50'
                      }`}
                    >
                      <div className="flex items-center gap-3">
                        <div className="w-12 h-14 rounded overflow-hidden border border-zinc-800 bg-zinc-900 shrink-0">
                          <img
                            src={displayUrl}
                            alt={st.name}
                            referrerPolicy="no-referrer"
                            className="w-full h-full object-cover"
                          />
                        </div>
                        <div className="min-w-0 space-y-0.5 flex-1">
                          <div className="text-xs font-semibold text-zinc-100 truncate">{st.name}</div>
                          <div className="text-[11px] text-amber-400 truncate">{st.role}</div>
                          {st.occupations && st.occupations.length > 0 && (
                            <div className="text-[10px] text-zinc-500 truncate">{st.occupations.join(', ')}</div>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-1">
                        <label className="flex-1 py-1 px-1.5 text-[10px] font-medium bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-amber-300 rounded cursor-pointer text-center flex items-center justify-center gap-1">
                          <Upload className="w-2.5 h-2.5" />
                          Upload
                          <input
                            type="file"
                            accept="image/png,image/jpeg,image/webp"
                            className="hidden"
                            onChange={(e) => handleStaffFileUpload(st, e.target.files?.[0])}
                          />
                        </label>
                        <button
                          type="button"
                          onClick={() => {
                            if (editingStaffId === st.id) {
                              setEditingStaffId(null);
                            } else {
                              setEditingStaffId(st.id);
                              setStaffUrlInput(displayUrl);
                            }
                          }}
                          className="flex-1 py-1 px-1.5 text-[10px] font-medium bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-zinc-300 rounded cursor-pointer flex items-center justify-center gap-1"
                        >
                          <Link2 className="w-2.5 h-2.5" />
                          URL
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            handleDownloadSingleAsset('staff', st.name.replace(/\s+/g, '_'), undefined, displayUrl, '.jpg')
                          }
                          className="p-1 rounded bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-zinc-300"
                        >
                          <Download className="w-3 h-3" />
                        </button>
                      </div>

                      {editingStaffId === st.id && (
                        <div className="flex items-center gap-1 pt-1">
                          <input
                            type="text"
                            value={staffUrlInput}
                            onChange={(e) => setStaffUrlInput(e.target.value)}
                            placeholder="https://..."
                            className="flex-1 min-w-0 px-2 py-1 text-[10px] bg-zinc-950 border border-zinc-800 rounded text-zinc-100 font-mono"
                          />
                          <button
                            type="button"
                            onClick={() => {
                              if (staffUrlInput.trim()) {
                                handleUpdateStaffOverride(
                                  st,
                                  { customUrl: staffUrlInput.trim(), included: true },
                                  `Updated staff avatar URL for ${st.name}.`
                                );
                              }
                              setEditingStaffId(null);
                            }}
                            className="px-2 py-1 text-[10px] font-semibold bg-amber-500 text-zinc-950 rounded cursor-pointer"
                          >
                            Save
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="p-6 rounded-lg border border-zinc-800 bg-zinc-950/50 text-xs text-zinc-500 text-center">
                No staff records matching filter.
              </div>
            )}
          </div>
        )}

        {/* 7. Multi-Season Posters */}
        <div className="space-y-4 pt-6">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <h4 className="text-sm font-semibold text-zinc-100 flex items-center gap-2">
                <Layers className="w-4 h-4 text-violet-400" />
                Season Posters &amp; Related Releases ({bundle?.seasonPosters?.length || 0} posters)
              </h4>
              <p className="text-xs text-zinc-400">
                Multi-season posters (Season 1, Season 2, Sequels, Prequels) for your media library and season selectors.
              </p>
            </div>
            <span className="text-xs text-zinc-500 font-mono">data/assets/{selectedEntry.mal_id}/seasons/</span>
          </div>

          {bundle?.seasonPosters && bundle.seasonPosters.length > 0 ? (
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3.5">
              {bundle.seasonPosters.map((sp) => {
                const src = qualityMode === 'original' ? sp.posterUrl : sp.previewUrl;
                const isActive = bundle.activeSlots.posterUrl === src || bundle.activeSlots.posterUrl === sp.posterUrl;
                const badgeLabel =
                  sp.seasonNumber !== undefined
                    ? `Season ${sp.seasonNumber}`
                    : sp.relationType
                    ? sp.relationType.replace(/_/g, ' ')
                    : 'Season';
                const badgeColor =
                  sp.relationType === 'SEQUEL'
                    ? 'bg-emerald-950/70 text-emerald-300 border-emerald-800/80'
                    : sp.relationType === 'PREQUEL'
                    ? 'bg-amber-950/70 text-amber-300 border-amber-800/80'
                    : sp.seasonNumber !== undefined
                    ? 'bg-sky-950/70 text-sky-300 border-sky-800/80'
                    : 'bg-violet-950/70 text-violet-300 border-violet-800/80';

                return (
                  <div
                    key={sp.id}
                    className={`p-3 rounded-lg border transition-all space-y-2.5 flex flex-col justify-between ${
                      isActive ? 'border-emerald-500 bg-emerald-950/20' : 'border-zinc-800 bg-zinc-950/50'
                    }`}
                  >
                    <div className="space-y-2">
                      <div className="flex items-center justify-between text-[10px] font-mono">
                        <span className={`px-1.5 py-0.5 rounded border uppercase font-medium ${badgeColor}`}>
                          {badgeLabel}
                        </span>
                        {sp.year && <span className="text-zinc-500">{sp.year}</span>}
                      </div>

                      <div className="aspect-[2/3] rounded overflow-hidden border border-zinc-800 bg-zinc-900">
                        <img
                          src={src}
                          alt={sp.title}
                          referrerPolicy="no-referrer"
                          className="w-full h-full object-cover"
                        />
                      </div>

                      <div className="text-xs font-semibold text-zinc-100 truncate" title={sp.title}>
                        {sp.title}
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-1.5 pt-1">
                      <button
                        type="button"
                        onClick={() => handleSetActiveSlot('posterUrl', src)}
                        className={`flex-1 py-1 text-[11px] font-medium rounded transition-colors cursor-pointer ${
                          isActive
                            ? 'bg-emerald-500 text-zinc-950 font-semibold'
                            : 'bg-zinc-800 hover:bg-zinc-700 text-zinc-200'
                        }`}
                      >
                        {isActive ? 'Active Poster' : 'Set as Poster'}
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          handleDownloadSingleAsset(
                            'season',
                            sp.seasonNumber !== undefined
                              ? `s${sp.seasonNumber}`
                              : (sp.title || 'season').replace(/\s+/g, '_').slice(0, 30),
                            undefined,
                            src,
                            '.jpg'
                          )
                        }
                        title="Download season poster"
                        className="p-1 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-300 transition-colors"
                      >
                        <Download className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="p-6 rounded-lg border border-zinc-800 bg-zinc-950/50 text-xs text-zinc-500 text-center">
              No distinct multi-season posters found for this specific title.
            </div>
          )}
        </div>

        {/* 8. Episode Preview Stills (16:9 Screenshots - Set as Hero OR Banner) */}
        <div className="space-y-4 pt-6">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <h4 className="text-sm font-semibold text-zinc-100 flex items-center gap-2">
                <Tv className="w-4 h-4 text-sky-400" />
                Episode Preview Stills (16:9 Screenshots) ({bundle?.episodeStills?.length || 0} episodes)
              </h4>
              <p className="text-xs text-zinc-400">
                16:9 video screenshots for media players, episode selectors, hero backdrops, or banners.
              </p>
            </div>
            <span className="text-xs text-zinc-500 font-mono">data/assets/{selectedEntry.mal_id}/episodes/</span>
          </div>

          {bundle?.episodeStills && bundle.episodeStills.length > 0 ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-3.5">
              {bundle.episodeStills.map((ep, idx) => {
                const src = qualityMode === 'original' ? ep.thumbnail : ep.previewThumbnail;
                const isHero = bundle.activeSlots.backdropUrl === src;
                const isBanner = bundle.activeSlots.bannerUrl === src;

                return (
                  <div
                    key={`${ep.seasonNumber || 0}-${ep.episodeNumber}-${idx}`}
                    className={`p-3 rounded-lg border transition-all space-y-2 flex flex-col justify-between ${
                      isHero || isBanner ? 'border-sky-500 bg-sky-950/20' : 'border-zinc-800 bg-zinc-950/50'
                    }`}
                  >
                    <div className="space-y-2">
                      <div className="relative aspect-video rounded overflow-hidden border border-zinc-800 bg-zinc-900">
                        <img
                          src={src}
                          alt={ep.title}
                          referrerPolicy="no-referrer"
                          className="w-full h-full object-cover"
                        />
                        <div className="absolute bottom-2 left-2 px-1.5 py-0.5 rounded bg-black/80 backdrop-blur-sm text-[10px] font-mono font-semibold text-zinc-100 border border-white/10">
                          {ep.seasonNumber ? `S${ep.seasonNumber} · ` : ''}EP {ep.episodeNumber}
                        </div>
                        {ep.site && (
                          <div className="absolute top-2 right-2 px-1.5 py-0.5 rounded bg-black/70 backdrop-blur-sm text-[9px] font-mono text-zinc-300 border border-white/10">
                            {ep.site}
                          </div>
                        )}
                      </div>

                      <div className="space-y-0.5">
                        <div className="text-xs font-semibold text-zinc-100 truncate" title={ep.title}>
                          {ep.title}
                        </div>
                        {ep.airDate && <div className="text-[11px] text-zinc-400 font-mono">Air Date: {ep.airDate}</div>}
                        {ep.overview && (
                          <p className="text-[11px] text-zinc-400 line-clamp-2 leading-relaxed">{ep.overview}</p>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-1 pt-1">
                      <button
                        type="button"
                        onClick={() => handleSetActiveSlot('backdropUrl', src)}
                        className={`flex-1 py-1 text-[10px] font-medium rounded transition-colors cursor-pointer ${
                          isHero ? 'bg-sky-500 text-zinc-950 font-semibold' : 'bg-zinc-800 hover:bg-zinc-700 text-zinc-200'
                        }`}
                      >
                        {isHero ? 'Active Hero' : 'Hero'}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleSetActiveSlot('bannerUrl', src)}
                        className={`flex-1 py-1 text-[10px] font-medium rounded transition-colors cursor-pointer ${
                          isBanner
                            ? 'bg-emerald-500 text-zinc-950 font-semibold'
                            : 'bg-zinc-800 hover:bg-zinc-700 text-zinc-200'
                        }`}
                      >
                        {isBanner ? 'Active Banner' : 'Banner'}
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          handleDownloadSingleAsset('episode', `ep_${ep.episodeNumber}`, undefined, src, '.jpg')
                        }
                        title="Download episode still"
                        className="p-1 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-300 transition-colors"
                      >
                        <Download className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="p-6 rounded-lg border border-zinc-800 bg-zinc-950/50 text-xs text-zinc-500 text-center">
              No episode preview stills loaded for this title yet.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
