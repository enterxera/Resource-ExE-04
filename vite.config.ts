import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import {defineConfig} from 'vite';

export default defineConfig(() => {
  return {
    base: './',
    plugins: [
      react(),
      tailwindcss(),
      // Copies src/assets and static data/*.json(.gz) into dist/ so
      // GitHub Pages and production builds serve dataset files directly.
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const distDir = path.resolve(__dirname, 'dist');
          const srcAssets = path.resolve(__dirname, 'src/assets');
          const distAssets = path.resolve(distDir, 'src/assets');
          if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, {recursive: true, force: true});
          }
          const dataDir = path.resolve(__dirname, 'data');
          const distData = path.resolve(distDir, 'data');
          if (fs.existsSync(distDir) && fs.existsSync(dataDir)) {
            fs.mkdirSync(distData, {recursive: true});
            const mappingGz = path.join(dataDir, 'anime_merged.json.gz');
            if (fs.existsSync(mappingGz)) {
              fs.copyFileSync(mappingGz, path.join(distData, 'anime_merged.json.gz'));
            }
            const srcMediaAssets = path.join(dataDir, 'assets');
            const distMediaAssets = path.join(distData, 'assets');
            if (fs.existsSync(srcMediaAssets)) {
              fs.cpSync(srcMediaAssets, distMediaAssets, {recursive: true, force: true});
            }
          }
        },
      },
    ],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      host: '0.0.0.0',
      port: 3000,
      allowedHosts: true as const,
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
