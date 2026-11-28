import { useEffect, useMemo, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  Film,
  Search,
  Sparkles,
} from 'lucide-react';
import {
  type AnimeEntry,
  extractPrimaryTmdb,
  formatTmdbSummary,
} from '../types/anime';
import { AnimeAssetsPanel } from './AnimeAssetsPanel';

interface AnimeCatalogExplorerProps {
  entries: AnimeEntry[];
  loading: boolean;
  loadError: string | null;
  repoSlug: string;
  onRepoSlugChange: (slug: string) => void;
  onReloadDataset: () => void;
}

type StatusFilter = 'all' | 'watchable' | 'has_tmdb' | 'has_anilist';
type FormatFilter = 'watchable' | 'all' | 'tv' | 'movie' | 'ova' | 'ona' | 'special';
type SortMode = 'popularity' | 'members' | 'year' | 'mal_id';

const WATCHABLE_FORMATS = new Set(['tv', 'movie', 'ova', 'ona', 'special', 'tv_special']);
const PAGE_SIZE = 20;

function escapeCsvCell(value: unknown): string {
  const str = value === null || value === undefined ? '' : String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function triggerFileDownload(content: string, filename: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function AnimeCatalogExplorer({
  entries,
  loading,
  loadError,
  repoSlug,
  onRepoSlugChange,
  onReloadDataset,
}: AnimeCatalogExplorerProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('watchable');
  const [formatFilter, setFormatFilter] = useState<FormatFilter>('watchable');
  const [sortMode, setSortMode] = useState<SortMode>('popularity');
  const [page, setPage] = useState(1);
  const [selectedMalId, setSelectedMalId] = useState<number | null>(null);
  const [queuedMalIds, setQueuedMalIds] = useState<number[]>(() => {
    if (typeof window === 'undefined') return [];
    try {
      const raw = window.localStorage.getItem('anime_assets_queued_ids_v1');
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.filter((n) => typeof n === 'number') : [];
    } catch {
      return [];
    }
  });

  useEffect(() => {
    try {
      window.localStorage.setItem('anime_assets_queued_ids_v1', JSON.stringify(queuedMalIds));
    } catch {
      // ignore
    }
  }, [queuedMalIds]);

  const toggleQueueId = (malId: number) => {
    setQueuedMalIds((prev) =>
      prev.includes(malId) ? prev.filter((id) => id !== malId) : [...prev, malId]
    );
  };

  const catalogStats = useMemo(() => {
    const total = entries.length;
    let withTmdb = 0;
    let withAnilist = 0;
    let withMalCover = 0;

    for (const item of entries) {
      if (item.themoviedb_id) withTmdb += 1;
      if (item.anilist_id) withAnilist += 1;
      if (item.cover_image) withMalCover += 1;
    }

    return {
      total,
      withTmdb,
      tmdbPct: total > 0 ? ((withTmdb / total) * 100).toFixed(1) : '0.0',
      withAnilist,
      anilistPct: total > 0 ? ((withAnilist / total) * 100).toFixed(1) : '0.0',
      withMalCover,
      malPct: total > 0 ? ((withMalCover / total) * 100).toFixed(1) : '0.0',
    };
  }, [entries]);

  const filteredEntries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const numericQuery = /^\d+$/.test(q) ? Number.parseInt(q, 10) : null;

    const list = entries.filter((entry) => {
      const hasTmdb = Boolean(entry.themoviedb_id);
      const hasAnilist = Boolean(entry.anilist_id);

      if (statusFilter === 'has_tmdb' && !hasTmdb) return false;
      if (statusFilter === 'has_anilist' && !hasAnilist) return false;

      const fmt = String(entry.format || 'unknown').toLowerCase();
      if ((statusFilter === 'watchable' || formatFilter === 'watchable') && !WATCHABLE_FORMATS.has(fmt)) {
        return false;
      }
      if (formatFilter !== 'watchable' && formatFilter !== 'all' && fmt !== formatFilter) {
        return false;
      }

      if (q) {
        if (numericQuery !== null && entry.mal_id === numericQuery) return true;
        const te = (entry.title_english || '').toLowerCase();
        const tr = (entry.title_romaji || '').toLowerCase();
        const tn = (entry.title_native || '').toLowerCase();
        if (!te.includes(q) && !tr.includes(q) && !tn.includes(q) && !String(entry.mal_id).includes(q)) {
          return false;
        }
      }

      return true;
    });

    list.sort((a, b) => {
      if (sortMode === 'mal_id') return a.mal_id - b.mal_id;
      if (sortMode === 'members') return (b.members || 0) - (a.members || 0);
      if (sortMode === 'year') {
        const ya = a.season_year || Number.parseInt(String(a.air_date || '').slice(0, 4), 10) || 0;
        const yb = b.season_year || Number.parseInt(String(b.air_date || '').slice(0, 4), 10) || 0;
        return yb - ya || (a.popularity || 999999) - (b.popularity || 999999);
      }
      const pa = a.popularity && a.popularity > 0 ? a.popularity : 999999;
      const pb = b.popularity && b.popularity > 0 ? b.popularity : 999999;
      if (pa !== pb) return pa - pb;
      return (b.members || 0) - (a.members || 0);
    });

    return list;
  }, [entries, statusFilter, formatFilter, searchQuery, sortMode]);

  const totalPages = Math.max(1, Math.ceil(filteredEntries.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);

  const pageRows = useMemo(() => {
    const start = (safePage - 1) * PAGE_SIZE;
    return filteredEntries.slice(start, start + PAGE_SIZE);
  }, [filteredEntries, safePage]);

  // Default selection
  useEffect(() => {
    if (filteredEntries.length === 0) return;
    if (selectedMalId === null || !entries.some((e) => e.mal_id === selectedMalId)) {
      setSelectedMalId(filteredEntries[0].mal_id);
    }
  }, [filteredEntries, selectedMalId, entries]);

  const selectedEntry = useMemo(() => {
    if (selectedMalId === null) return null;
    return entries.find((e) => e.mal_id === selectedMalId) || null;
  }, [entries, selectedMalId]);

  const handleExportCsv = () => {
    if (filteredEntries.length === 0) return;
    const headers = [
      'mal_id',
      'anilist_id',
      'format',
      'year',
      'title_english',
      'title_romaji',
      'tmdb_id',
      'official_mal_cover',
    ];
    const rows = filteredEntries.map((e) => [
      e.mal_id,
      e.anilist_id || '',
      e.format || '',
      e.season_year || '',
      e.title_english || '',
      e.title_romaji || '',
      formatTmdbSummary(e.themoviedb_id),
      e.cover_image || '',
    ].map(escapeCsvCell).join(','));

    const csv = `\uFEFF${[headers.join(','), ...rows].join('\r\n')}\r\n`;
    triggerFileDownload(csv, `anime-assets-list.csv`, 'text/csv;charset=utf-8');
  };

  const cleanSlug = repoSlug.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\/+$/, '');

  return (
    <div className="space-y-8">
      {/* 4-Column Live Metric Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 border border-zinc-800 rounded-xl divide-y lg:divide-y-0 lg:divide-x divide-zinc-800 bg-zinc-900/40">
        <div className="p-5 space-y-1">
          <div className="text-xs text-zinc-400">Total Anime Mapped</div>
          <div className="text-2xl font-semibold font-mono tabular-nums text-zinc-50">
            {catalogStats.total.toLocaleString()}
          </div>
          <div className="text-xs text-zinc-500">
            From Resource-ExE-03 canonical dataset
          </div>
        </div>

        <div className="p-5 space-y-1">
          <div className="text-xs text-zinc-400">Official MAL Covers</div>
          <div className="text-2xl font-semibold font-mono tabular-nums text-emerald-400">
            {catalogStats.withMalCover.toLocaleString()}{' '}
            <span className="text-sm font-normal text-zinc-400">({catalogStats.malPct}%)</span>
          </div>
          <div className="text-xs text-zinc-500">cdn.myanimelist.net (Direct, not Jikan)</div>
        </div>

        <div className="p-5 space-y-1">
          <div className="text-xs text-zinc-400">AniList Media Ready</div>
          <div className="text-2xl font-semibold font-mono tabular-nums text-sky-400">
            {catalogStats.withAnilist.toLocaleString()}{' '}
            <span className="text-sm font-normal text-zinc-400">({catalogStats.anilistPct}%)</span>
          </div>
          <div className="text-xs text-zinc-500">Banners, covers &amp; character avatars</div>
        </div>

        <div className="p-5 space-y-1">
          <div className="text-xs text-zinc-400">TMDB Fanart &amp; Logos</div>
          <div className="text-2xl font-semibold font-mono tabular-nums text-amber-400">
            {catalogStats.withTmdb.toLocaleString()}{' '}
            <span className="text-sm font-normal text-zinc-400">({catalogStats.tmdbPct}%)</span>
          </div>
          <div className="text-xs text-zinc-500">w780 posters, w1280 backdrops, PNG logos</div>
        </div>
      </div>

      {/* Main Workspace Section */}
      <section id="assets" className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
          <div className="space-y-1">
            <h2 className="text-xl font-semibold text-zinc-50">
              01. Anime Catalog &amp; Multi-Source Asset Explorer
            </h2>
            <p className="text-sm text-zinc-400">
              Browse anime, inspect assets from Official MAL CDN, AniList, and TMDB, and download packs.
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <span className="text-xs font-mono text-zinc-400 tabular-nums whitespace-nowrap shrink-0 mr-1">
              {filteredEntries.length.toLocaleString()} matching
            </span>
            <button
              type="button"
              disabled={loading || filteredEntries.length === 0}
              onClick={handleExportCsv}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-zinc-900 hover:bg-zinc-800 disabled:opacity-40 border border-zinc-800 text-zinc-200 rounded-lg transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <Download className="w-3.5 h-3.5" />
              Export List CSV
            </button>
          </div>
        </div>

        {loadError && (
          <div className="p-4 border border-red-900/60 bg-red-950/30 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="text-sm text-red-300">
              Failed to load mapping catalog: {loadError}
            </div>
            <button
              type="button"
              onClick={onReloadDataset}
              className="px-3 py-1.5 text-xs font-medium bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-100 rounded-lg transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              Retry Load
            </button>
          </div>
        )}

        <div className="border border-zinc-800 rounded-xl overflow-hidden bg-zinc-900/30">
          {/* Filter Toolbar */}
          <div className="p-4 border-b border-zinc-800 bg-zinc-900/50 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3 flex-1">
              <div className="relative flex-1 max-w-md">
                <Search className="w-4 h-4 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => {
                    setSearchQuery(e.target.value);
                    setPage(1);
                  }}
                  placeholder="Search title or MAL ID (e.g. 16498, Attack on Titan)"
                  aria-label="Search anime catalog"
                  className="w-full pl-9 pr-3 py-2 text-sm bg-zinc-950 border border-zinc-800 rounded-lg text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-emerald-500"
                />
              </div>

              <div className="inline-flex items-center p-1 bg-zinc-950 border border-zinc-800 rounded-lg shrink-0">
                {(
                  [
                    { id: 'watchable', label: 'Watchable' },
                    { id: 'has_tmdb', label: 'Has TMDB' },
                    { id: 'has_anilist', label: 'Has AniList' },
                    { id: 'all', label: 'All' },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => {
                      setStatusFilter(tab.id);
                      setPage(1);
                    }}
                    className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                      statusFilter === tab.id
                        ? 'bg-zinc-800 text-zinc-50'
                        : 'text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <select
                value={formatFilter}
                onChange={(e) => {
                  setFormatFilter(e.target.value as FormatFilter);
                  setPage(1);
                }}
                aria-label="Filter by format"
                className="px-3 py-2 text-xs font-medium bg-zinc-950 border border-zinc-800 rounded-lg text-zinc-200 focus:outline-none focus:border-emerald-500"
              >
                <option value="watchable">Watchable (TV/Movie/OVA/ONA)</option>
                <option value="all">All Formats</option>
                <option value="tv">TV</option>
                <option value="movie">Movie</option>
                <option value="ova">OVA</option>
                <option value="ona">ONA</option>
                <option value="special">Special</option>
              </select>

              <select
                value={sortMode}
                onChange={(e) => {
                  setSortMode(e.target.value as SortMode);
                  setPage(1);
                }}
                aria-label="Sort catalog"
                className="px-3 py-2 text-xs font-medium bg-zinc-950 border border-zinc-800 rounded-lg text-zinc-200 focus:outline-none focus:border-emerald-500"
              >
                <option value="popularity">Sort: Popularity</option>
                <option value="members">Sort: MAL Members</option>
                <option value="year">Sort: Newest Year</option>
                <option value="mal_id">Sort: MAL ID</option>
              </select>
            </div>
          </div>

          {/* Catalog Table */}
          {loading ? (
            <div className="p-6 space-y-3">
              {Array.from({ length: 8 }).map((_, i) => (
                <div key={i} className="h-12 bg-zinc-900/80 rounded animate-pulse" />
              ))}
            </div>
          ) : pageRows.length === 0 ? (
            <div className="p-12 text-center space-y-3">
              <Film className="w-6 h-6 text-zinc-500 mx-auto" />
              <div className="text-sm font-medium text-zinc-200">No matching anime entries</div>
              <p className="text-xs text-zinc-500">Try clearing filters or search keywords.</p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-zinc-800 bg-zinc-950/60 text-xs font-medium text-zinc-400">
                    <th className="py-2.5 px-3 w-10 text-center">Run</th>
                    <th className="py-2.5 px-4 w-16">MAL ID</th>
                    <th className="py-2.5 px-3">Title &amp; Format</th>
                    <th className="py-2.5 px-3 text-center w-28">AniList</th>
                    <th className="py-2.5 px-3 text-center w-28">TMDB</th>
                    <th className="py-2.5 px-4 text-right w-24">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-800/70">
                  {pageRows.map((entry) => {
                    const isSelected = selectedEntry?.mal_id === entry.mal_id;
                    const isQueued = queuedMalIds.includes(entry.mal_id);
                    const title =
                      entry.title_english || entry.title_romaji || `Anime #${entry.mal_id}`;
                    const yr =
                      entry.season_year ||
                      (entry.air_date ? String(entry.air_date).slice(0, 4) : null);
                    const primaryTmdb = extractPrimaryTmdb(entry.themoviedb_id);

                    return (
                      <tr
                        key={entry.mal_id}
                        onClick={() => setSelectedMalId(entry.mal_id)}
                        className={`cursor-pointer transition-colors ${
                          isSelected ? 'bg-zinc-800/70' : 'hover:bg-zinc-900/70'
                        }`}
                      >
                        <td
                          className="py-2.5 px-3 text-center align-middle"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <input
                            type="checkbox"
                            checked={isQueued}
                            onChange={() => toggleQueueId(entry.mal_id)}
                            aria-label={`Queue MAL ${entry.mal_id} for GitHub Run`}
                            className="accent-emerald-500 cursor-pointer"
                          />
                        </td>
                        <td className="py-2.5 px-4 font-mono text-xs tabular-nums text-zinc-400 align-middle">
                          {entry.mal_id}
                        </td>
                        <td className="py-2.5 px-3 align-middle">
                          <div className="text-sm font-medium text-zinc-100 truncate max-w-[340px] sm:max-w-[480px]">
                            {title}
                          </div>
                          <div className="text-xs text-zinc-500 flex items-center gap-1.5 flex-wrap">
                            <span>{String(entry.format || 'unknown').toUpperCase()}</span>
                            {yr && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="font-mono tabular-nums">{yr}</span>
                              </>
                            )}
                            {entry.members !== undefined && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="font-mono tabular-nums">
                                  {entry.members.toLocaleString()} members
                                </span>
                              </>
                            )}
                          </div>
                        </td>
                        <td className="py-2.5 px-3 text-center align-middle">
                          {entry.anilist_id ? (
                            <span className="text-sky-400 text-xs font-mono tabular-nums">
                              #{entry.anilist_id}
                            </span>
                          ) : (
                            <span className="text-zinc-600 text-xs">—</span>
                          )}
                        </td>
                        <td className="py-2.5 px-3 text-center align-middle">
                          {primaryTmdb ? (
                            <span className="text-amber-400 text-xs font-mono tabular-nums">
                              {primaryTmdb.mediaType.toUpperCase()} #{primaryTmdb.tmdbId}
                            </span>
                          ) : (
                            <span className="text-zinc-600 text-xs">—</span>
                          )}
                        </td>
                        <td className="py-2.5 px-4 text-right align-middle">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setSelectedMalId(entry.mal_id);
                            }}
                            className={`px-2.5 py-1 text-xs font-medium rounded transition-colors ${
                              isSelected
                                ? 'bg-emerald-500 text-zinc-950 font-semibold'
                                : 'bg-zinc-800 hover:bg-zinc-700 text-zinc-200'
                            }`}
                          >
                            Inspect
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {/* Pagination Footer */}
          <div className="px-4 py-3 border-t border-zinc-800 bg-zinc-950/50 flex items-center justify-between gap-4 text-xs text-zinc-400">
            <span className="font-mono tabular-nums">
              Page {safePage} of {totalPages.toLocaleString()}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={safePage <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-zinc-900 hover:bg-zinc-800 disabled:opacity-40 border border-zinc-800 rounded-md text-zinc-200 transition-colors cursor-pointer whitespace-nowrap"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
                Prev
              </button>
              <button
                type="button"
                disabled={safePage >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-zinc-900 hover:bg-zinc-800 disabled:opacity-40 border border-zinc-800 rounded-md text-zinc-200 transition-colors cursor-pointer whitespace-nowrap"
              >
                Next
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </div>

        {/* Selected Anime Multi-Source Asset Viewer */}
        <AnimeAssetsPanel
          selectedEntry={selectedEntry}
          repoSlug={cleanSlug || 'enterxera/Resource-ExE-04'}
          onRepoSlugChange={onRepoSlugChange}
          queuedMalIds={queuedMalIds}
          onClearQueue={() => setQueuedMalIds([])}
        />
      </section>
    </div>
  );
}
