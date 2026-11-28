import readmeContent from '../../README.md?raw';
import gitignoreContent from '../../.gitignore?raw';
import downloadWorkflowContent from '../../.github/workflows/download-assets.yml?raw';
import pagesWorkflowContent from '../../.github/workflows/deploy-pages.yml?raw';
import downloadScriptContent from '../../scripts/download_assets.py?raw';
import gitkeepContent from '../../data/.gitkeep?raw';

export interface RepoFileItem {
  path: string;
  label: string;
  language: string;
  summary: string;
  content: string;
}

export const REPO_FILES: RepoFileItem[] = [
  {
    path: '.github/workflows/download-assets.yml',
    label: 'download-assets.yml',
    language: 'YAML',
    summary: 'GitHub Action to batch download and commit or release static assets from AniList, TMDB, and Official MAL',
    content: downloadWorkflowContent,
  },
  {
    path: '.github/workflows/deploy-pages.yml',
    label: 'deploy-pages.yml',
    language: 'YAML',
    summary: 'Builds static Vite assets browser and deploys directly to GitHub Pages',
    content: pagesWorkflowContent,
  },
  {
    path: 'scripts/download_assets.py',
    label: 'download_assets.py',
    language: 'Python',
    summary: 'Multi-source static asset downloader for AniList, TMDB, and Official MAL CDN (Zero pip dependencies)',
    content: downloadScriptContent,
  },
  {
    path: 'README.md',
    label: 'README.md',
    language: 'Markdown',
    summary: 'Dedicated Anime Media Assets Repository documentation, sources guide, and GitHub setup',
    content: readmeContent,
  },
  {
    path: '.gitignore',
    label: '.gitignore',
    language: 'Text',
    summary: 'Ignores build outputs, node_modules, cache folders, and local temporary files',
    content: gitignoreContent,
  },
  {
    path: 'data/.gitkeep',
    label: 'data/.gitkeep',
    language: 'Text',
    summary: 'Directory for anime_merged.json.gz mapping dataset and assets/ folder',
    content: gitkeepContent,
  },
];
