import { useEffect, useState, useRef } from 'react';
import {
  Check,
  Download,
  ExternalLink,
  Film,
  FolderDown,
  Globe,
  HardDrive,
  Image as ImageIcon,
  Key,
  Languages,
  Layers,
  Loader2,
  Save,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Tv,
  Upload,
  UserCheck,
  Users,
} from 'lucide-react';
import {
  type AnimeEntry,
  type AnimeMultiSourceBundle,
  type ActiveSlots,
  type SeasonPosterItem,
  type EpisodeStillItem,
  type VoiceActorPair,
  type StaffMember,
  extractPrimaryTmdb,
} from '../types/anime';
import { buildZipBlob } from '../utils/zipBuilder';

interface AnimeAssetsPanelProps {
  selectedEntry: AnimeEntry | null;
  repoSlug: string;
}

const ANILIST_DETAILED_QUERY = `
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

export function AnimeAssetsPanel({ selectedEntry, repoSlug }: AnimeAssetsPanelProps) {
  const [bundle, setBundle] = useState<AnimeMultiSourceBundle | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [zipLoading, setZipLoading] = useState<string | null>(null);
  const [savingToDisk, setSavingToDisk] = useState(false);
  const [uploadingSlot, setUploadingSlot] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [brokenImages, setBrokenImages] = useState<Record<string, boolean>>({});

  // Source switcher: all, mal, anilist, tmdb
  type SourceTab = 'all' | 'mal' | 'anilist' | 'tmdb';
  const [activeSourceTab, setActiveSourceTab] = useState<SourceTab>('all');

  // TMDB API Key handling
  const [tmdbApiKey, setTmdbApiKey] = useState<string>(() => {
    return (typeof window !== 'undefined' ? window.localStorage.getItem('user_tmdb_api_key') : '') || '';
  });
  const [keyInput, setKeyInput] = useState<string>(() => {
    return (typeof window !== 'undefined' ? window.localStorage.getItem('user_tmdb_api_key') : '') || '';
  });
  const [showKeyModal, setShowKeyModal] = useState<boolean>(false);

  // Cast and Staff filters
  const [characterSearch, setCharacterSearch] = useState<string>('');
  const [characterRoleFilter, setCharacterRoleFilter] = useState<'ALL' | 'MAIN' | 'SUPPORTING'>('ALL');
  const [staffSearch, setStaffSearch] = useState<string>('');
  const [staffCategoryFilter, setStaffCategoryFilter] = useState<string>('ALL');

  // Quality preference: original (4K/1080p full) vs standard preview
  const [qualityMode, setQualityMode] = useState<'original' | 'standard'>('original');

  // Logo language filter
  const [logoLangFilter, setLogoLangFilter] = useState<string>('all');

  // File upload input refs
  const posterUploadRef = useRef<HTMLInputElement>(null);
  const backdropUploadRef = useRef<HTMLInputElement>(null);
  const bannerUploadRef = useRef<HTMLInputElement>(null);
  const logoUploadRef = useRef<HTMLInputElement>(null);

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
    setBrokenImages({});

    (async () => {
      // 1. Try Express backend first
      try {
        const queryParams = tmdbApiKey ? `?tmdbApiKey=${encodeURIComponent(tmdbApiKey)}` : '';
        const resp = await fetch(`/api/anime-assets/${malId}${queryParams}`);
        const ct = resp.headers.get('content-type') || '';
        if (resp.ok && ct.includes('application/json')) {
          const data = (await resp.json()) as AnimeMultiSourceBundle;
          if (!cancelled) {
            setBundle({
              ...data,
              seasonPosters: data.seasonPosters || [],
              episodeStills: data.episodeStills || [],
            });
            setLoading(false);
          }
          return;
        }
      } catch {
        // Static GitHub Pages fallback below
      }

      // 2. Static GitHub Pages fallback
      try {
        const alResp = await fetch('https://graphql.anilist.co', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ query: ANILIST_DETAILED_QUERY, variables: { idMal: malId } }),
        }).then((r) => (r.ok ? r.json() : null)).catch(() => null);

        const media = alResp?.data?.Media ?? null;
        const tmdbPair = extractPrimaryTmdb(selectedEntry.themoviedb_id);

        const malCover = selectedEntry.cover_image || null;
        const alCover = media?.coverImage?.extraLarge || media?.coverImage?.large || null;
        const alBanner = media?.bannerImage || null;

        // Parse up to 50 paired characters + voice actors from c1 & c2
        const rawCharEdges = [
          ...(media?.c1?.edges || []),
          ...(media?.c2?.edges || []),
          ...(media?.characters?.edges || []),
        ];
        const seenChars = new Set<number>();
        const voiceActors: VoiceActorPair[] = [];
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

        // Parse up to 50 key production staff members from s1 & s2
        const rawStaffEdges = [
          ...(media?.s1?.edges || []),
          ...(media?.s2?.edges || []),
          ...(media?.staff?.edges || []),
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

        // Parse AniList multi-season relations (Sequel, Prequel, etc.)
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

        // Parse AniList streaming episode thumbnails (16:9 previews)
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

        // Direct TMDB fallback if key exists in browser
        let tmdbPosters: any[] = [];
        let tmdbBackdrops: any[] = [];
        let tmdbLogos: any[] = [];
        if (tmdbApiKey && tmdbPair) {
          try {
            const tmdbResp = await fetch(
              `https://api.themoviedb.org/3/${tmdbPair.mediaType}/${tmdbPair.tmdbId}/images?api_key=${encodeURIComponent(tmdbApiKey)}&include_image_language=en,ja,null`
            ).then((r) => (r.ok ? r.json() : null));
            if (tmdbResp) {
              tmdbPosters = (tmdbResp.posters || []).slice(0, 10).map((p: any, idx: number) => ({
                id: `tmdb-poster-${idx}`,
                url: `https://image.tmdb.org/t/p/original${p.file_path}`,
                previewUrl: `https://image.tmdb.org/t/p/w780${p.file_path}`,
                source: 'tmdb',
                language: p.iso_639_1 || 'null',
                width: p.width,
                height: p.height,
              }));
              tmdbBackdrops = (tmdbResp.backdrops || []).slice(0, 12).map((b: any, idx: number) => ({
                id: `tmdb-bd-${idx}`,
                url: `https://image.tmdb.org/t/p/original${b.file_path}`,
                previewUrl: `https://image.tmdb.org/t/p/w1280${b.file_path}`,
                width: b.width,
                height: b.height,
                voteAverage: b.vote_average,
              }));
              tmdbLogos = (tmdbResp.logos || []).slice(0, 15).map((l: any, idx: number) => {
                const lang = (l.iso_639_1 || '').toLowerCase();
                const langLabel = lang === 'en' ? 'English' : lang === 'ja' ? 'Japanese' : lang ? lang.toUpperCase() : 'Textless / Neutral';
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

        const initialActive: ActiveSlots = {
          posterUrl: malCover || alCover || tmdbPosters[0]?.previewUrl || '',
          backdropUrl: tmdbBackdrops[0]?.previewUrl || '',
          bannerUrl: alBanner || '',
          logoUrl: tmdbLogos[0]?.previewUrl || '',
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

  const fetchImageBytes = async (
    preferredLocalUrl: string | undefined,
    remoteUrl: string | null | undefined,
    fallbackExt = '.jpg'
  ): Promise<{ bytes: Uint8Array; ext: string } | null> => {
    const candidates: string[] = [];
    if (preferredLocalUrl) candidates.push(preferredLocalUrl);
    if (remoteUrl) {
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

  const handleSetActiveSlot = async (slotKey: keyof ActiveSlots, url: string) => {
    if (!bundle || !selectedEntry) return;
    const nextSlots = { ...bundle.activeSlots, [slotKey]: url };
    setBundle((prev) => (prev ? { ...prev, activeSlots: nextSlots } : prev));
    setActionMessage(`Updated active ${slotKey.replace('Url', '')}.`);

    if (bundle.serverAssetsWritable) {
      try {
        await fetch(`/api/set-active-slots/${selectedEntry.mal_id}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(nextSlots),
        });
      } catch {
        // silent fallback
      }
    }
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
      // Client state update
      setBundle((prev) => {
        if (!prev) return prev;
        const customSlot = { dataUrl, filename: file.name, filesize: file.size };
        const slotKey =
          slot === 'poster'
            ? 'posterUrl'
            : slot === 'backdrop'
            ? 'backdropUrl'
            : slot === 'banner'
            ? 'bannerUrl'
            : 'logoUrl';
        return {
          ...prev,
          activeSlots: { ...prev.activeSlots, [slotKey]: dataUrl },
          sources: {
            ...prev.sources,
            custom: {
              ...prev.sources.custom,
              [slot]: customSlot,
            },
          },
        };
      });

      if (bundle.serverAssetsWritable) {
        try {
          const resp = await fetch(`/api/upload-asset/${selectedEntry.mal_id}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ slot, filename: file.name, dataUrl }),
          });
          const res = await resp.json();
          if (res.ok) {
            setActionMessage(`Custom ${slot} uploaded and saved to data/assets/${selectedEntry.mal_id}/custom/${slot}!`);
          }
        } catch {
          setActionMessage(`Custom ${slot} saved in browser preview.`);
        }
      } else {
        setActionMessage(`Custom ${slot} loaded in browser memory for ZIP packaging.`);
      }
      setUploadingSlot(null);
    };
    reader.readAsDataURL(file);
  };

  const handleDownloadAllSourcesZip = async () => {
    if (!selectedEntry || !bundle) return;
    setZipLoading('all');
    setActionMessage('Packing comprehensive media & metadata site ZIP...');

    try {
      const zipEntries: Array<{ path: string; content: string | Uint8Array }> = [];
      const mid = selectedEntry.mal_id;
      let totalCount = 0;

      // 1. Active Primary Slots (hero, poster, banner, logo)
      const activeSlotDownloads: Array<{ key: string; url: string; fallbackExt: string }> = [
        { key: 'active/poster', url: bundle.activeSlots.posterUrl, fallbackExt: '.jpg' },
        { key: 'active/hero_backdrop', url: bundle.activeSlots.backdropUrl, fallbackExt: '.jpg' },
        { key: 'active/banner', url: bundle.activeSlots.bannerUrl, fallbackExt: '.jpg' },
        { key: 'active/title_logo', url: bundle.activeSlots.logoUrl, fallbackExt: '.png' },
      ];

      await Promise.all(
        activeSlotDownloads.map(async (item) => {
          if (!item.url) return;
          if (item.url.startsWith('data:image/')) {
            const match = item.url.match(/^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/i);
            if (match) {
              const ext = match[1] === 'jpeg' ? '.jpg' : `.${match[1]}`;
              const bin = Uint8Array.from(atob(match[2]), (c) => c.charCodeAt(0));
              zipEntries.push({ path: `${mid}/${item.key}${ext}`, content: bin });
              totalCount += 1;
            }
          } else {
            const res = await fetchImageBytes(undefined, item.url, item.fallbackExt);
            if (res) {
              zipEntries.push({ path: `${mid}/${item.key}${res.ext}`, content: res.bytes });
              totalCount += 1;
            }
          }
        })
      );

      // 2. Official MAL
      const malRes = await fetchImageBytes(
        bundle.sources.mal.saved.poster,
        bundle.sources.mal.poster,
        '.jpg'
      );
      if (malRes) {
        zipEntries.push({ path: `${mid}/mal/poster${malRes.ext}`, content: malRes.bytes });
        totalCount += 1;
      }

      // 3. AniList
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

      // Voice Actors (Seiyuu)
      await Promise.all(
        bundle.sources.anilist.voiceActors.map(async (va, idx) => {
          const res = await fetchImageBytes(undefined, va.actorImage || va.characterImage, '.jpg');
          if (res) {
            const cleanName = (va.actorName || va.characterName).replace(/[^a-zA-Z0-9_-]/g, '_');
            zipEntries.push({ path: `${mid}/cast_voice_actors/${idx + 1}_${cleanName}${res.ext}`, content: res.bytes });
            totalCount += 1;
          }
        })
      );

      // Staff (Directors, Composers)
      await Promise.all(
        bundle.sources.anilist.staff.map(async (st, idx) => {
          const res = await fetchImageBytes(undefined, st.image, '.jpg');
          if (res) {
            const cleanRole = st.role.replace(/[^a-zA-Z0-9_-]/g, '_');
            const cleanName = st.name.replace(/[^a-zA-Z0-9_-]/g, '_');
            zipEntries.push({ path: `${mid}/production_staff/${idx + 1}_${cleanRole}_${cleanName}${res.ext}`, content: res.bytes });
            totalCount += 1;
          }
        })
      );

      // 4. TMDB Multi-Language Logos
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

      // TMDB Backdrops
      await Promise.all(
        bundle.sources.tmdb.backdrops.slice(0, 4).map(async (bd, idx) => {
          const url = qualityMode === 'original' ? bd.url : bd.previewUrl;
          const res = await fetchImageBytes(undefined, url, '.jpg');
          if (res) {
            zipEntries.push({ path: `${mid}/tmdb/backdrops/fanart_${idx + 1}${res.ext}`, content: res.bytes });
            totalCount += 1;
          }
        })
      );

      // 5. Season Posters & Related Seasons
      await Promise.all(
        (bundle.seasonPosters || []).map(async (sp, idx) => {
          const url = qualityMode === 'original' ? sp.posterUrl : sp.previewUrl;
          const res = await fetchImageBytes(undefined, url, '.jpg');
          if (res) {
            const cleanTitle = (sp.title || `season_${sp.seasonNumber || idx + 1}`).replace(/[^a-zA-Z0-9_-]/g, '_');
            const relPrefix = sp.relationType ? `${sp.relationType.toLowerCase()}_` : sp.seasonNumber ? `s${sp.seasonNumber}_` : '';
            zipEntries.push({ path: `${mid}/seasons/${relPrefix}${cleanTitle}${res.ext}`, content: res.bytes });
            totalCount += 1;
          }
        })
      );

      // 6. Episode Preview Stills (16:9 Screenshots)
      await Promise.all(
        (bundle.episodeStills || []).map(async (ep) => {
          const url = qualityMode === 'original' ? ep.thumbnail : ep.previewThumbnail;
          const res = await fetchImageBytes(undefined, url, '.jpg');
          if (res) {
            const paddedEp = String(ep.episodeNumber).padStart(2, '0');
            const cleanTitle = (ep.title || `episode_${ep.episodeNumber}`).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 30);
            zipEntries.push({ path: `${mid}/episodes/ep${paddedEp}_${cleanTitle}${res.ext}`, content: res.bytes });
            totalCount += 1;
          }
        })
      );

      // Metadata site JSON specification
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
            logos_count: bundle.sources.tmdb.logos.length,
            backdrops_count: bundle.sources.tmdb.backdrops.length,
            season_posters_count: (bundle.seasonPosters || []).length,
            episode_stills_count: (bundle.episodeStills || []).length,
            storage_layout: {
              active: `${mid}/active/`,
              mal: `${mid}/mal/`,
              anilist: `${mid}/anilist/`,
              tmdb: `${mid}/tmdb/`,
              cast: `${mid}/cast_voice_actors/`,
              staff: `${mid}/production_staff/`,
              seasons: `${mid}/seasons/`,
              episodes: `${mid}/episodes/`,
            },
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
    setActionMessage('Saving organized assets to data/assets/{mal_id}/ on server...');

    try {
      const resp = await fetch(`/api/save-assets/${selectedEntry.mal_id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: bundle.title,
          mal: { poster: bundle.sources.mal.poster },
          anilist: {
            cover: bundle.sources.anilist.cover,
            banner: bundle.sources.anilist.banner,
          },
          tmdb: {
            poster: bundle.sources.tmdb.posters[0]?.url || bundle.sources.tmdb.posters[0]?.previewUrl,
            backdrop: bundle.activeSlots.backdropUrl || bundle.sources.tmdb.backdrops[0]?.url,
            logo: bundle.activeSlots.logoUrl || bundle.sources.tmdb.logos[0]?.url,
          },
          seasons: bundle.seasonPosters || [],
          episodes: bundle.episodeStills || [],
        }),
      });
      const data = await resp.json();
      if (data.ok) {
        setActionMessage(`Saved static assets into server directory: data/assets/${selectedEntry.mal_id}/!`);
      }
    } finally {
      setSavingToDisk(false);
    }
  };

  if (!selectedEntry) return null;

  const title =
    selectedEntry.title_english || selectedEntry.title_romaji || `Anime #${selectedEntry.mal_id}`;
  const cleanSlug = repoSlug.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\/+$/, '');
  const workflowUrl = `https://github.com/${
    cleanSlug || 'enterxera/Resource-ExE-03'
  }/actions/workflows/download-assets.yml`;

  const filteredLogos = bundle?.sources.tmdb.logos.filter((l) => {
    if (logoLangFilter === 'all') return true;
    if (logoLangFilter === 'en') return l.language === 'en';
    if (logoLangFilter === 'ja') return l.language === 'ja';
    return l.language !== 'en' && l.language !== 'ja';
  }) || [];

  return (
    <div className="border border-zinc-800 rounded-xl bg-zinc-900/30 overflow-hidden space-y-0">
      {/* 1. Header Toolbar with Storage Destinations & Quality Toggle */}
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
          {/* Quality Mode Switcher */}
          <div className="inline-flex items-center p-1 bg-zinc-950 border border-zinc-800 rounded-lg text-xs">
            <button
              type="button"
              onClick={() => setQualityMode('original')}
              className={`px-2.5 py-1 rounded font-medium transition-colors ${
                qualityMode === 'original' ? 'bg-zinc-800 text-emerald-400' : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              Full Quality (4K / Original)
            </button>
            <button
              type="button"
              onClick={() => setQualityMode('standard')}
              className={`px-2.5 py-1 rounded font-medium transition-colors ${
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
              Save to data/assets/
            </button>
          )}

          <a
            href={workflowUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-zinc-200 rounded-lg transition-colors whitespace-nowrap shrink-0"
          >
            GitHub Action
            <ExternalLink className="w-3 h-3 text-zinc-400" />
          </a>
        </div>
      </div>

      {actionMessage && (
        <div className="px-5 py-2.5 border-b border-zinc-800 bg-zinc-950/70 text-xs text-emerald-300 flex items-center gap-2">
          <Check className="w-3.5 h-3.5 shrink-0" />
          <span>{actionMessage}</span>
        </div>
      )}

      {error && (
        <div className="px-5 py-3 border-b border-zinc-800 bg-red-950/30 text-xs text-red-300">
          {error}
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
              { id: 'anilist', label: '2. AniList (Staff/Cast/Seasons/Stills)' },
              { id: 'tmdb', label: '3. TMDB (Posters/Backdrops/Logos)' },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveSourceTab(tab.id)}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap ${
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
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors ${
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
            Provide your TMDB API Key to unlock official 4K/Original posters, high-res fanart backdrops, multi-language transparent logos, and season/episode stills directly from TMDB.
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

      {actionMessage && null}
      {error && null}

      <div className="p-5 space-y-8 divide-y divide-zinc-800/80">
        {/* 2. Active Slot Configuration (Hero, Poster, Banner, Title Logo) */}
        <div className="space-y-3 pt-1">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <h4 className="text-sm font-semibold text-zinc-100 flex items-center gap-2">
                <Sparkles className="w-4 h-4 text-emerald-400" />
                Active Site Display Slots (Hero, Backdrop, Poster &amp; Logo)
              </h4>
              <p className="text-xs text-zinc-400">
                You can assign or upload custom images for each slot separately. These become the primary media used in your site exports.
              </p>
            </div>
            <span className="text-xs text-zinc-500 font-mono">
              data/assets/{selectedEntry.mal_id}/active/
            </span>
          </div>

          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            {/* Active Poster */}
            <div className="p-3 rounded-lg border border-zinc-800 bg-zinc-950/50 space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-zinc-200">Active Poster</span>
                <label className="text-emerald-400 hover:text-emerald-300 cursor-pointer flex items-center gap-1">
                  <Upload className="w-3 h-3" />
                  {uploadingSlot === 'poster' ? 'Uploading...' : 'Upload'}
                  <input
                    ref={posterUploadRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    className="hidden"
                    onChange={(e) => handleFileUpload('poster', e.target.files?.[0])}
                  />
                </label>
              </div>
              <div className="aspect-[2/3] rounded border border-zinc-800 bg-zinc-900 overflow-hidden flex items-center justify-center">
                {bundle?.activeSlots.posterUrl ? (
                  <img
                    src={bundle.activeSlots.posterUrl}
                    alt="Active Poster"
                    referrerPolicy="no-referrer"
                    className="w-full h-full object-cover"
                  />
                ) : (
                  <div className="text-xs text-zinc-600">No poster set</div>
                )}
              </div>
            </div>

            {/* Active Hero Backdrop */}
            <div className="p-3 rounded-lg border border-zinc-800 bg-zinc-950/50 space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-zinc-200">Active Hero / Backdrop</span>
                <label className="text-emerald-400 hover:text-emerald-300 cursor-pointer flex items-center gap-1">
                  <Upload className="w-3 h-3" />
                  {uploadingSlot === 'backdrop' ? 'Uploading...' : 'Upload'}
                  <input
                    ref={backdropUploadRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    className="hidden"
                    onChange={(e) => handleFileUpload('backdrop', e.target.files?.[0])}
                  />
                </label>
              </div>
              <div className="aspect-[2/3] sm:aspect-auto sm:h-[calc(100%-28px)] rounded border border-zinc-800 bg-zinc-900 overflow-hidden flex items-center justify-center">
                {bundle?.activeSlots.backdropUrl ? (
                  <img
                    src={bundle.activeSlots.backdropUrl}
                    alt="Active Hero Backdrop"
                    referrerPolicy="no-referrer"
                    className="w-full h-full object-cover"
                  />
                ) : (
                  <div className="text-xs text-zinc-600 px-2 text-center">Select backdrop or upload</div>
                )}
              </div>
            </div>

            {/* Active Banner */}
            <div className="p-3 rounded-lg border border-zinc-800 bg-zinc-950/50 space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-zinc-200">Active Banner</span>
                <label className="text-emerald-400 hover:text-emerald-300 cursor-pointer flex items-center gap-1">
                  <Upload className="w-3 h-3" />
                  {uploadingSlot === 'banner' ? 'Uploading...' : 'Upload'}
                  <input
                    ref={bannerUploadRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    className="hidden"
                    onChange={(e) => handleFileUpload('banner', e.target.files?.[0])}
                  />
                </label>
              </div>
              <div className="aspect-[2/3] sm:aspect-auto sm:h-[calc(100%-28px)] rounded border border-zinc-800 bg-zinc-900 overflow-hidden flex items-center justify-center">
                {bundle?.activeSlots.bannerUrl ? (
                  <img
                    src={bundle.activeSlots.bannerUrl}
                    alt="Active Banner"
                    referrerPolicy="no-referrer"
                    className="w-full h-full object-cover"
                  />
                ) : (
                  <div className="text-xs text-zinc-600 px-2 text-center">Select banner or upload</div>
                )}
              </div>
            </div>

            {/* Active Title Logo */}
            <div className="p-3 rounded-lg border border-zinc-800 bg-zinc-950/50 space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-zinc-200">Active Title Logo</span>
                <label className="text-emerald-400 hover:text-emerald-300 cursor-pointer flex items-center gap-1">
                  <Upload className="w-3 h-3" />
                  {uploadingSlot === 'logo' ? 'Uploading...' : 'Upload'}
                  <input
                    ref={logoUploadRef}
                    type="file"
                    accept="image/png,image/webp"
                    className="hidden"
                    onChange={(e) => handleFileUpload('logo', e.target.files?.[0])}
                  />
                </label>
              </div>
              <div className="aspect-[2/3] sm:aspect-auto sm:h-[calc(100%-28px)] rounded border border-zinc-800 bg-zinc-900/70 p-3 overflow-hidden flex items-center justify-center">
                {bundle?.activeSlots.logoUrl ? (
                  <img
                    src={bundle.activeSlots.logoUrl}
                    alt="Active Title Logo"
                    referrerPolicy="no-referrer"
                    className="max-h-full max-w-full object-contain"
                  />
                ) : (
                  <div className="text-xs text-zinc-600 px-2 text-center">Pick logo or upload PNG</div>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* 3. Multi-Language Title Logos (English, Japanese Kanji/Katakana, Textless) */}
        <div className="space-y-4 pt-6">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h4 className="text-sm font-semibold text-zinc-100 flex items-center gap-2">
                <Languages className="w-4 h-4 text-sky-400" />
                Title Logos in Various Languages ({bundle?.sources.tmdb.logos.length || 0} logos)
              </h4>
              <p className="text-xs text-zinc-400">
                Transparent PNG logos in English, Japanese, and international versions from TMDB. Click &quot;Set as Active Logo&quot; on any item.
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
                  className={`px-2.5 py-1 rounded font-medium transition-colors ${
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
                        <span>{lg.width}×{lg.height}</span>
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
                        className={`px-2 py-1 text-[11px] font-medium rounded transition-colors ${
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
              <div className="text-zinc-600">You can upload a custom transparent PNG logo in the Active Slots section above!</div>
            </div>
          )}
        </div>

        {/* 4. Full Cast & Japanese Voice Actors (Seiyuu) */}
        <div className="space-y-4 pt-6">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <h4 className="text-sm font-semibold text-zinc-100 flex items-center gap-2">
                <Users className="w-4 h-4 text-emerald-400" />
                Cast &amp; Japanese Voice Actors (Seiyuu) ({bundle?.sources.anilist.voiceActors.length || 0} paired)
              </h4>
              <p className="text-xs text-zinc-400">
                Official character portraits paired with Japanese Voice Actors (Seiyuu), character roles, and names.
              </p>
            </div>
            <span className="text-xs text-zinc-500 font-mono">
              data/assets/{selectedEntry.mal_id}/cast_voice_actors/
            </span>
          </div>

          {bundle?.sources.anilist.voiceActors && bundle.sources.anilist.voiceActors.length > 0 ? (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              {bundle.sources.anilist.voiceActors.map((va, idx) => (
                <div
                  key={`${va.characterId}-${idx}`}
                  className="p-3 rounded-lg border border-zinc-800 bg-zinc-950/50 space-y-2.5"
                >
                  <div className="flex items-center gap-3">
                    {/* Character Avatar */}
                    <div className="w-12 h-14 rounded overflow-hidden border border-zinc-800 bg-zinc-900 shrink-0">
                      <img
                        src={va.characterImage}
                        alt={va.characterName}
                        referrerPolicy="no-referrer"
                        className="w-full h-full object-cover"
                      />
                    </div>
                    {/* Voice Actor Avatar */}
                    {va.actorImage ? (
                      <div className="w-12 h-14 rounded overflow-hidden border border-zinc-800 bg-zinc-900 shrink-0">
                        <img
                          src={va.actorImage}
                          alt={va.actorName || 'Actor'}
                          referrerPolicy="no-referrer"
                          className="w-full h-full object-cover"
                        />
                      </div>
                    ) : (
                      <div className="w-12 h-14 rounded border border-zinc-800 bg-zinc-900 shrink-0 flex items-center justify-center text-zinc-600">
                        <UserCheck className="w-4 h-4" />
                      </div>
                    )}
                  </div>

                  <div className="space-y-0.5 min-w-0">
                    <div className="text-xs font-semibold text-zinc-100 truncate">
                      {va.characterName}
                    </div>
                    <div className="text-[11px] text-emerald-400 truncate flex items-center gap-1">
                      <span>CV: {va.actorName || 'Japanese VA'}</span>
                      {va.actorNativeName && <span className="text-zinc-500">({va.actorNativeName})</span>}
                    </div>
                    <div className="text-[10px] text-zinc-500 uppercase tracking-wider font-mono">
                      {va.characterRole}
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() =>
                      handleDownloadSingleAsset(
                        'va',
                        va.characterName.replace(/\s+/g, '_'),
                        undefined,
                        va.actorImage || va.characterImage,
                        '.jpg'
                      )
                    }
                    className="w-full py-1 text-[11px] font-medium bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-zinc-300 rounded transition-colors inline-flex items-center justify-center gap-1"
                  >
                    <Download className="w-3 h-3" /> Save Portrait
                  </button>
                </div>
              ))}
            </div>
          ) : (
            <div className="p-6 rounded-lg border border-zinc-800 bg-zinc-950/50 text-xs text-zinc-500 text-center">
              No character or voice actor records found.
            </div>
          )}
        </div>

        {/* 5. Production Staff & Directors */}
        <div className="space-y-4 pt-6">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <h4 className="text-sm font-semibold text-zinc-100 flex items-center gap-2">
                <Globe className="w-4 h-4 text-amber-400" />
                Directors &amp; Key Production Staff ({bundle?.sources.anilist.staff.length || 0} crew)
              </h4>
              <p className="text-xs text-zinc-400">
                Directors, Series Composition, Character Designers, Music Composers, and Animation Studios.
              </p>
            </div>
            <span className="text-xs text-zinc-500 font-mono">
              data/assets/{selectedEntry.mal_id}/production_staff/
            </span>
          </div>

          {bundle?.sources.anilist.staff && bundle.sources.anilist.staff.length > 0 ? (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              {bundle.sources.anilist.staff.map((st, idx) => (
                <div
                  key={`${st.id}-${idx}`}
                  className="p-3 rounded-lg border border-zinc-800 bg-zinc-950/50 flex items-center gap-3"
                >
                  <div className="w-12 h-14 rounded overflow-hidden border border-zinc-800 bg-zinc-900 shrink-0">
                    <img
                      src={st.image}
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
              ))}
            </div>
          ) : (
            <div className="p-6 rounded-lg border border-zinc-800 bg-zinc-950/50 text-xs text-zinc-500 text-center">
              No staff records returned for this title.
            </div>
          )}
        </div>

        {/* 6. Fanart Backdrops & Posters Selection */}
        <div className="space-y-4 pt-6">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <h4 className="text-sm font-semibold text-zinc-100 flex items-center gap-2">
                <ImageIcon className="w-4 h-4 text-emerald-400" />
                Available Backdrops &amp; Fanart ({bundle?.sources.tmdb.backdrops.length || 0} images)
              </h4>
              <p className="text-xs text-zinc-400">
                High-resolution landscape backdrops for heroes, headers, and video player backgrounds. Click &quot;Set as Hero&quot; on any backdrop.
              </p>
            </div>
          </div>

          {bundle?.sources.tmdb.backdrops && bundle.sources.tmdb.backdrops.length > 0 ? (
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              {bundle.sources.tmdb.backdrops.slice(0, 6).map((bd) => {
                const isActive = bundle.activeSlots.backdropUrl === bd.url || bundle.activeSlots.backdropUrl === bd.previewUrl;
                const src = qualityMode === 'original' ? bd.url : bd.previewUrl;
                return (
                  <div
                    key={bd.id}
                    className={`p-3 rounded-lg border transition-all space-y-2 ${
                      isActive ? 'border-emerald-500 bg-emerald-950/20' : 'border-zinc-800 bg-zinc-950/50'
                    }`}
                  >
                    <div className="flex items-center justify-between text-[11px] text-zinc-400 font-mono">
                      <span>{bd.width ? `${bd.width}×${bd.height}` : 'Fanart'}</span>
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
                    <div className="flex items-center justify-between gap-2 pt-1">
                      <button
                        type="button"
                        onClick={() => handleSetActiveSlot('backdropUrl', src)}
                        className={`px-2.5 py-1 text-xs font-medium rounded transition-colors ${
                          isActive ? 'bg-emerald-500 text-zinc-950 font-semibold' : 'bg-zinc-800 hover:bg-zinc-700 text-zinc-200'
                        }`}
                      >
                        {isActive ? 'Active Hero' : 'Set as Hero'}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDownloadSingleAsset('tmdb', 'backdrop', undefined, src, '.jpg')}
                        className="p-1 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-300"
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
              No TMDB backdrops available without TMDB API key. You can upload a custom backdrop in Active Slots above!
            </div>
          )}
        </div>

        {/* 7. Multi-Season Posters (Season 1, Season 2, Sequels, Prequels) */}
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
            <span className="text-xs text-zinc-500 font-mono">
              data/assets/{selectedEntry.mal_id}/seasons/
            </span>
          </div>

          {bundle?.seasonPosters && bundle.seasonPosters.length > 0 ? (
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3.5">
              {bundle.seasonPosters.map((sp) => {
                const src = qualityMode === 'original' ? sp.posterUrl : sp.previewUrl;
                const isActive = bundle.activeSlots.posterUrl === src || bundle.activeSlots.posterUrl === sp.posterUrl;
                const badgeLabel = sp.seasonNumber
                  ? `Season ${sp.seasonNumber}`
                  : sp.relationType
                  ? sp.relationType.replace(/_/g, ' ')
                  : 'Season';
                const badgeColor =
                  sp.relationType === 'SEQUEL'
                    ? 'bg-emerald-950/70 text-emerald-300 border-emerald-800/80'
                    : sp.relationType === 'PREQUEL'
                    ? 'bg-amber-950/70 text-amber-300 border-amber-800/80'
                    : sp.seasonNumber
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
                          className="w-full h-full object-cover transition-transform duration-200 group-hover:scale-105"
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
                        className={`flex-1 py-1 text-[11px] font-medium rounded transition-colors ${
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
                            sp.seasonNumber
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

        {/* 8. Episode Preview Stills (16:9 Screenshots) */}
        <div className="space-y-4 pt-6">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <h4 className="text-sm font-semibold text-zinc-100 flex items-center gap-2">
                <Tv className="w-4 h-4 text-sky-400" />
                Episode Preview Stills (16:9 Screenshots) ({bundle?.episodeStills?.length || 0} episodes)
              </h4>
              <p className="text-xs text-zinc-400">
                16:9 video screenshots for media players, episode selectors, and streaming list thumbnails.
              </p>
            </div>
            <span className="text-xs text-zinc-500 font-mono">
              data/assets/{selectedEntry.mal_id}/episodes/
            </span>
          </div>

          {bundle?.episodeStills && bundle.episodeStills.length > 0 ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-3.5">
              {bundle.episodeStills.map((ep) => {
                const src = qualityMode === 'original' ? ep.thumbnail : ep.previewThumbnail;
                const isHero = bundle.activeSlots.backdropUrl === src;

                return (
                  <div
                    key={`${ep.episodeNumber}-${ep.title}`}
                    className={`p-3 rounded-lg border transition-all space-y-2 flex flex-col justify-between ${
                      isHero ? 'border-sky-500 bg-sky-950/20' : 'border-zinc-800 bg-zinc-950/50'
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
                          EP {ep.episodeNumber}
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
                        {ep.airDate && (
                          <div className="text-[11px] text-zinc-400 font-mono">
                            Air Date: {ep.airDate}
                          </div>
                        )}
                        {ep.overview && (
                          <p className="text-[11px] text-zinc-400 line-clamp-2 leading-relaxed">
                            {ep.overview}
                          </p>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-1.5 pt-1">
                      <button
                        type="button"
                        onClick={() => handleSetActiveSlot('backdropUrl', src)}
                        className={`flex-1 py-1 text-[11px] font-medium rounded transition-colors ${
                          isHero
                            ? 'bg-sky-500 text-zinc-950 font-semibold'
                            : 'bg-zinc-800 hover:bg-zinc-700 text-zinc-200'
                        }`}
                      >
                        {isHero ? 'Active Hero' : 'Set as Hero'}
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          handleDownloadSingleAsset(
                            'episode',
                            `ep_${ep.episodeNumber}`,
                            undefined,
                            src,
                            '.jpg'
                          )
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
