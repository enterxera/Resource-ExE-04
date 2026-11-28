import { useCallback, useEffect, useState } from 'react';
import { Check, Copy, Download, FileCode2, FolderGit2, ShieldCheck, Sparkles } from 'lucide-react';
import { AnimeCatalogExplorer } from './components/AnimeCatalogExplorer';
import { REPO_FILES, type RepoFileItem } from './data/repoFiles';
import { type AnimeEntry, fetchGzippedJson } from './types/anime';
import { buildZipBlob } from './utils/zipBuilder';

const DEFAULT_REPO_SLUG = 'enterxera/Resource-ExE-04';
const REPO_SLUG_STORAGE_KEY = 'anime_assets_repo_slug_v3';

function detectInitialRepoSlug(): string {
  if (typeof window === 'undefined') return DEFAULT_REPO_SLUG;
  const stored = window.localStorage.getItem(REPO_SLUG_STORAGE_KEY);
  if (stored && stored.includes('/')) return stored;

  const host = window.location.hostname;
  if (host.endsWith('.github.io')) {
    const owner = host.replace(/\.github\.io$/, '');
    const seg = window.location.pathname.split('/').filter(Boolean)[0];
    if (owner && seg) return `${owner}/${seg}`;
  }
  return DEFAULT_REPO_SLUG;
}

export default function App() {
  const [repoSlug, setRepoSlug] = useState<string>(detectInitialRepoSlug);
  const [entries, setEntries] = useState<AnimeEntry[]>([]);
  const [datasetLoading, setDatasetLoading] = useState<boolean>(true);
  const [datasetError, setDatasetError] = useState<string | null>(null);

  const [selectedFile, setSelectedFile] = useState<RepoFileItem>(REPO_FILES[0]);
  const [copiedPath, setCopiedPath] = useState<string | null>(null);

  const loadCatalogData = useCallback(async () => {
    setDatasetLoading(true);
    setDatasetError(null);

    const slug = (repoSlug || DEFAULT_REPO_SLUG)
      .trim()
      .replace(/^https?:\/\/github\.com\//i, '')
      .replace(/\/+$/, '');
    const rawBase = `https://raw.githubusercontent.com/${slug}/main/data`;

    try {
      const loadedEntries = await fetchGzippedJson<AnimeEntry[]>([
        '/api/anime-catalog',
        './data/anime_merged.json',
        `${rawBase}/anime_merged.json`,
        './data/anime_merged.json.gz',
        `${rawBase}/anime_merged.json.gz`,
        'https://raw.githubusercontent.com/enterxera/Resource-ExE-03/main/data/anime_merged.json.gz',
      ]);

      setEntries(Array.isArray(loadedEntries) ? loadedEntries : []);
    } catch (err) {
      setDatasetError(err instanceof Error ? err.message : 'Unable to load mapping catalog dataset.');
    } finally {
      setDatasetLoading(false);
    }
  }, [repoSlug]);

  useEffect(() => {
    loadCatalogData();
  }, [loadCatalogData]);

  const handleRepoSlugChange = (next: string) => {
    setRepoSlug(next);
    try {
      window.localStorage.setItem(REPO_SLUG_STORAGE_KEY, next);
    } catch {
      // ignore
    }
  };

  const handleCopyFile = async (file: RepoFileItem) => {
    try {
      await navigator.clipboard.writeText(file.content);
      setCopiedPath(file.path);
      window.setTimeout(() => {
        setCopiedPath((prev) => (prev === file.path ? null : prev));
      }, 1800);
    } catch {
      setCopiedPath(null);
    }
  };

  const handleDownloadRepoZip = () => {
    const blob = buildZipBlob(
      REPO_FILES.map((file) => ({
        path: file.path,
        content: file.content,
      }))
    );
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'anime-media-assets-repo.zip';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100">
      {/* Three-Zone Top Bar Contract */}
      <header className="border-b border-zinc-800/80 bg-zinc-950/90 backdrop-blur-sm sticky top-0 z-20">
        <div className="max-w-7xl mx-auto px-6 py-4 flex items-center justify-between gap-8">
          <a
            href="#top"
            className="text-lg font-semibold tracking-tight text-zinc-50 whitespace-nowrap shrink-0"
          >
            Anime Media Assets Hub
          </a>

          <nav className="hidden md:flex items-center gap-6 text-sm font-medium text-zinc-400">
            <a href="#assets" className="hover:text-zinc-100 transition-colors whitespace-nowrap shrink-0">
              Media Catalog
            </a>
            <a href="#sources" className="hover:text-zinc-100 transition-colors whitespace-nowrap shrink-0">
              3 Sources Guide
            </a>
            <a href="#files" className="hover:text-zinc-100 transition-colors whitespace-nowrap shrink-0">
              Repo Files
            </a>
            <a href="#setup" className="hover:text-zinc-100 transition-colors whitespace-nowrap shrink-0">
              GitHub Actions
            </a>
          </nav>

          <div className="flex items-center shrink-0">
            <button
              type="button"
              onClick={handleDownloadRepoZip}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold bg-emerald-500 text-zinc-950 rounded-lg hover:bg-emerald-400 transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <Download className="w-3.5 h-3.5" />
              Download Repo Files (ZIP)
            </button>
          </div>
        </div>
      </header>

      <main id="top" className="max-w-7xl mx-auto px-6 py-12 space-y-16">
        {/* Hero Section */}
        <section className="max-w-3xl space-y-4">
          <p className="text-xs font-medium text-emerald-400 tracking-wide flex items-center gap-2 flex-wrap">
            <span>Canonical Mapping: Resource-ExE-03</span>
            <span aria-hidden="true">·</span>
            <span>3 Separate Sources: Official MAL · AniList · TMDB</span>
            <span aria-hidden="true">·</span>
            <span>Static CDN Ready</span>
          </p>
          <h1 className="text-3xl sm:text-4xl font-semibold tracking-tight text-zinc-50 [text-wrap:balance]">
            Static Anime Media Assets Downloader &amp; Storage Hub
          </h1>
          <p className="text-base text-zinc-400 leading-relaxed">
            Download and organize high-resolution anime posters, wide banners, cinematic backdrops, transparent title
            logos, and character portrait avatars cleanly separated across three independent sources.
          </p>
        </section>

        {/* 01. Catalog & Multi-Source Explorer */}
        <AnimeCatalogExplorer
          entries={entries}
          loading={datasetLoading}
          loadError={datasetError}
          repoSlug={repoSlug}
          onRepoSlugChange={handleRepoSlugChange}
          onReloadDataset={loadCatalogData}
        />

        {/* 02. Three Sources Architecture Guide */}
        <section id="sources" className="space-y-6">
          <div className="space-y-1">
            <h2 className="text-xl font-semibold text-zinc-50">02. Three Independent Media Sources</h2>
            <p className="text-sm text-zinc-400">
              Assets are fetched and stored in dedicated subdirectories without overlapping or mixing keys.
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
            <div className="p-5 border border-zinc-800 rounded-xl bg-zinc-900/30 space-y-3">
              <div className="flex items-center gap-2 text-emerald-400 text-xs font-semibold uppercase tracking-wide">
                <ShieldCheck className="w-4 h-4" />
                1. Official MAL CDN
              </div>
              <div className="text-sm font-semibold text-zinc-100">cdn.myanimelist.net (Direct)</div>
              <p className="text-xs text-zinc-400 leading-relaxed">
                Fetches official anime cover art directly from the MyAnimeList CDN with zero dependency on the Jikan API. Automatically upgrades small thumbnails to official full-size covers.
              </p>
              <div className="font-mono text-xs text-zinc-400 pt-2 border-t border-zinc-800/80">
                data/assets/&#123;id&#125;/mal/poster.jpg
              </div>
            </div>

            <div className="p-5 border border-zinc-800 rounded-xl bg-zinc-900/30 space-y-3">
              <div className="flex items-center gap-2 text-sky-400 text-xs font-semibold uppercase tracking-wide">
                <Sparkles className="w-4 h-4" />
                2. AniList GraphQL
              </div>
              <div className="text-sm font-semibold text-zinc-100">graphql.anilist.co (Batch Queries)</div>
              <p className="text-xs text-zinc-400 leading-relaxed">
                Fetches extra-large high-resolution covers, wide 16:4 horizontal banners, and top character portrait avatars sorted by popularity.
              </p>
              <div className="font-mono text-xs text-zinc-400 pt-2 border-t border-zinc-800/80">
                data/assets/&#123;id&#125;/anilist/&#123;cover,banner,avatars/&#125;
              </div>
            </div>

            <div className="p-5 border border-zinc-800 rounded-xl bg-zinc-900/30 space-y-3">
              <div className="flex items-center gap-2 text-amber-400 text-xs font-semibold uppercase tracking-wide">
                <Download className="w-4 h-4" />
                3. The Movie Database (TMDB)
              </div>
              <div className="text-sm font-semibold text-zinc-100">api.themoviedb.org (v3 API)</div>
              <p className="text-xs text-zinc-400 leading-relaxed">
                Fetches highest-rated vertical posters (w780), cinematic fanart backdrops (w1280), and transparent title logo PNGs (w500).
              </p>
              <div className="font-mono text-xs text-zinc-400 pt-2 border-t border-zinc-800/80">
                data/assets/&#123;id&#125;/tmdb/&#123;poster,backdrop,logo.png&#125;
              </div>
            </div>
          </div>
        </section>

        {/* 03. Repository Files */}
        <section id="files" className="space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
            <div className="space-y-1">
              <h2 className="text-xl font-semibold text-zinc-50">03. Repository Files</h2>
              <p className="text-sm text-zinc-400">
                Zero legacy overrides or fill scripts. Purely focused on static assets download and hosting.
              </p>
            </div>
            <div className="text-xs font-mono text-zinc-400 tabular-nums">
              {REPO_FILES.length} repository files · root/
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 border border-zinc-800 rounded-xl overflow-hidden bg-zinc-900/30">
            <aside className="lg:col-span-4 border-b lg:border-b-0 lg:border-r border-zinc-800 divide-y divide-zinc-800/70">
              {REPO_FILES.map((file) => {
                const active = selectedFile.path === file.path;
                return (
                  <button
                    key={file.path}
                    type="button"
                    onClick={() => setSelectedFile(file)}
                    className={`w-full text-left px-4 py-3.5 transition-colors cursor-pointer flex items-start gap-3 ${
                      active ? 'bg-zinc-800/70 text-zinc-50' : 'hover:bg-zinc-900 text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    <FileCode2
                      className={`w-4 h-4 mt-0.5 shrink-0 ${active ? 'text-emerald-400' : 'text-zinc-500'}`}
                    />
                    <div className="min-w-0 space-y-1">
                      <div className="text-xs font-mono font-medium truncate">{file.path}</div>
                      <div className="text-xs text-zinc-500 line-clamp-2">{file.summary}</div>
                    </div>
                  </button>
                );
              })}
            </aside>

            <div className="lg:col-span-8 flex flex-col min-w-0">
              <div className="px-4 py-3 border-b border-zinc-800 flex items-center justify-between gap-4 bg-zinc-900/60">
                <div className="flex items-center gap-2 text-xs text-zinc-300 font-mono truncate">
                  <FolderGit2 className="w-4 h-4 text-zinc-500 shrink-0" />
                  <span className="truncate">{selectedFile.path}</span>
                  <span className="text-zinc-600" aria-hidden="true">·</span>
                  <span className="text-zinc-500 font-sans">{selectedFile.language}</span>
                </div>
                <button
                  type="button"
                  onClick={() => handleCopyFile(selectedFile)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-zinc-200 bg-zinc-800 hover:bg-zinc-700 rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0"
                >
                  {copiedPath === selectedFile.path ? (
                    <>
                      <Check className="w-3.5 h-3.5 text-emerald-400" />
                      Copied
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5" />
                      Copy File
                    </>
                  )}
                </button>
              </div>

              <div className="overflow-auto max-h-[520px] p-4 bg-zinc-950/80">
                <pre className="text-xs font-mono leading-relaxed text-zinc-300 whitespace-pre">
                  {selectedFile.content || '# Empty placeholder file (.gitkeep)'}
                </pre>
              </div>
            </div>
          </div>
        </section>

        {/* 04. GitHub Actions Setup Guide */}
        <section id="setup" className="space-y-5">
          <div className="space-y-1">
            <h2 className="text-xl font-semibold text-zinc-50">04. GitHub Actions &amp; Repository Setup</h2>
            <p className="text-sm text-zinc-400">
              How to configure your new GitHub repository for automated static asset downloads.
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="p-5 border border-zinc-800 rounded-xl bg-zinc-900/30 space-y-2">
              <div className="text-sm font-semibold text-zinc-100">1. Create New GitHub Repository</div>
              <p className="text-sm text-zinc-400 leading-relaxed">
                Push these files to your new GitHub repository (e.g. <span className="font-mono text-zinc-200">Anime-Static-Assets</span>). It connects to <span className="text-zinc-200 font-medium">enterxera/Resource-ExE-03</span> for mapping data.
              </p>
            </div>

            <div className="p-5 border border-zinc-800 rounded-xl bg-zinc-900/30 space-y-2">
              <div className="text-sm font-semibold text-zinc-100">2. Add Optional TMDB_API_KEY</div>
              <p className="text-sm text-zinc-400 leading-relaxed">
                Under <span className="text-zinc-200">Settings · Secrets and variables · Actions</span>, add <span className="font-mono text-zinc-200">TMDB_API_KEY</span> to enable downloading TMDB posters, backdrops, and logos. Official MAL and AniList work with zero keys.
              </p>
            </div>

            <div className="p-5 border border-zinc-800 rounded-xl bg-zinc-900/30 space-y-2">
              <div className="text-sm font-semibold text-zinc-100">3. Grant Workflow Write Access</div>
              <p className="text-sm text-zinc-400 leading-relaxed">
                Under <span className="text-zinc-200">Settings · Actions · General</span>, enable <span className="text-zinc-200">Read and write permissions</span> so the workflow can commit downloaded assets to <span className="font-mono text-zinc-300">data/assets/</span> or publish GitHub Release archives.
              </p>
            </div>

            <div className="p-5 border border-zinc-800 rounded-xl bg-zinc-900/30 space-y-2">
              <div className="text-sm font-semibold text-zinc-100">4. Run Workflow Dispatch</div>
              <p className="text-sm text-zinc-400 leading-relaxed">
                Go to <span className="text-zinc-200 font-medium">Actions · Download Static Anime Media Assets · Run workflow</span> and select which sources (<span className="font-mono text-zinc-300">all</span>, <span className="font-mono text-zinc-300">mal</span>, <span className="font-mono text-zinc-300">anilist</span>, or <span className="font-mono text-zinc-300">tmdb</span>) to download!
              </p>
            </div>
          </div>
        </section>
      </main>
    </div>
  );
}
