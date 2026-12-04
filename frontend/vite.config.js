import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => {
  // Derive the dev-proxy target from the same VITE_BACKEND_URL/VITE_API_URL
  // used by the app code (see src/utils/config.js), instead of a second,
  // independently hardcoded port — that drift is what caused the backend
  // port mismatch bug (.env vs vite.config.js vs the actual running backend).
  const env = loadEnv(mode, process.cwd(), '');
  const backendUrl =
    env.VITE_BACKEND_URL ||
    (env.VITE_API_URL ? env.VITE_API_URL.replace(/\/api$/, '') : '') ||
    'http://localhost:8080/gosuas-core';
  // Relative values (e.g. "/gosuas-core" in .env.production, .env.shopclaude-dev) mean
  // Nginx does the proxying in that deployment, not Vite's dev server — this proxy block
  // only matters for `vite`/`vite build` runs where the URL is absolute, so fall back to
  // the default dev target rather than failing `new URL()` on a path-only value.
  const proxyTarget = backendUrl.startsWith('http')
    ? new URL(backendUrl).origin
    : 'http://localhost:8080';

  return {
    plugins: [react()],
    server: {
      historyApiFallback: true,
      proxy: {
        '/gosuas-core': {
          target: proxyTarget,
          changeOrigin: true,
        },
      },
    },
    build: {
      rollupOptions: {
        output: {
          // Separate vendor libs into stable chunks — they change less often than
          // app code so browsers can cache them independently.
          manualChunks(id) {
            if (id.includes('node_modules/react') || id.includes('node_modules/react-dom')) {
              return 'vendor-react';
            }
            if (id.includes('node_modules/axios')) {
              return 'vendor-axios';
            }
          },
        },
      },
    },
  };
});
