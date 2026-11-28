import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vite';
import preact from '@preact/preset-vite';

/** Emits sw.js with the list of built files to precache (same approach as duka-storefront). */
function serviceWorker(): Plugin {
  return {
    name: 'kioskpay-service-worker',
    apply: 'build',
    generateBundle(_opts, bundle) {
      const files = Object.keys(bundle).filter((f) => !f.endsWith('.map'));
      const urls = [
        './',
        ...files,
        'manifest.webmanifest',
        'icons/icon-192.png',
        'icons/icon-512.png',
        'icons/icon.svg',
      ];
      const version = createHash('sha256').update(files.join('|')).digest('hex').slice(0, 10);
      const src = readFileSync(new URL('./web/sw/sw.js', import.meta.url), 'utf8')
        .replaceAll('__PRECACHE__', JSON.stringify(urls))
        .replaceAll('__VERSION__', version);
      this.emitFile({ type: 'asset', fileName: 'sw.js', source: src });
    },
  };
}

export default defineConfig({
  root: 'web',
  base: './',
  plugins: [preact(), serviceWorker()],
  build: { outDir: '../dist/web', emptyOutDir: true, target: 'es2022', sourcemap: false },
  server: { port: 5173, proxy: { '/api': 'http://localhost:8790' } },
});
