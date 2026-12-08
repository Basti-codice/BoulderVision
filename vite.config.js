import { defineConfig } from 'vite';
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';

/**
 * Writes dist/precache.json for the service worker: every built file plus the runtime files a phone needs offline
 * (MediaPipe, the lite pose model, icons). The full and heavy models are left out (9 / 30 MB): stored on first use.
 */
function precacheList() {
  const extra = ['./', 'index.html', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'mediapipe/vision_wasm_internal.js', 'mediapipe/vision_wasm_internal.wasm', 'models/pose_lite.task'];
  return {
    name: 'bv-precache',
    apply: 'build',
    generateBundle(_, bundle) {
      const files = [...extra, ...Object.keys(bundle).filter((f) => !f.endsWith('.map'))];
      // the version changes with any built file's content and any precached public file's size / date
      const h = createHash('sha1');
      for (const [name, out] of Object.entries(bundle)) h.update(name).update(out.type === 'chunk' ? out.code : out.source);
      for (const f of [...extra.slice(1), 'sw.js']) { try { const st = statSync(`public/${f}`); h.update(`${f}:${st.size}:${st.mtimeMs}`); } catch { /* built file */ } }
      const version = h.digest('hex').slice(0, 10);
      this.emitFile({ type: 'asset', fileName: 'precache.json', source: JSON.stringify({ version, files }) });
    },
  };
}

// Relative base so the build also works from a sub-path (e.g. GitHub Pages).
export default defineConfig({
  base: './',
  esbuild: { target: 'es2022' },
  build: { target: 'es2022', chunkSizeWarningLimit: 1500 },
  server: { host: true },
  preview: { host: true },
  plugins: [precacheList()],
});
