import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { VitePWA } from 'vite-plugin-pwa'

// En GitHub Pages la app vive en /<repositorio>/ (lo define el workflow).
const base = process.env.VITE_BASE ?? '/'

const version = `${(process.env.GITHUB_SHA ?? 'dev').slice(0, 7)} · ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`

export default defineConfig({
  base,
  define: { __APP_VERSION__: JSON.stringify(version) },
  worker: { format: 'es' },
  // también para el navegador de las Smart TV (Samsung 2021+ ≈ Chromium 85-94)
  build: {
    target: ['es2020', 'chrome85', 'safari15', 'firefox91'],
    chunkSizeWarningLimit: 600, // hls.js, que solo se carga donde hace falta
    // React cambia poco: aparte, las actualizaciones de la app pesan menos
    rolldownOptions: {
      output: { codeSplitting: { groups: [{ name: 'react', test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/ }] } },
    },
  },
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['favicon.svg', 'apple-touch-icon.png'],
      manifest: {
        name: 'CarlaTV',
        short_name: 'CarlaTV',
        description: 'TV en vivo, películas y series de tu lista IPTV',
        lang: 'es',
        start_url: base,
        scope: base,
        id: base,
        display: 'standalone',
        orientation: 'any',
        background_color: '#0b0b0f',
        theme_color: '#0b0b0f',
        icons: [
          { src: 'pwa-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'pwa-512.png', sizes: '512x512', type: 'image/png' },
          { src: 'pwa-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        navigateFallback: `${base}index.html`,
        navigateFallbackDenylist: [/\/api\//],
        runtimeCaching: [
          {
            // carátulas: primero caché
            urlPattern: ({ url }) =>
              url.pathname.startsWith('/api/img') ||
              /image\.tmdb\.org|themoviedb\.org|images\.weserv\.nl/.test(url.hostname),
            handler: 'CacheFirst',
            options: {
              cacheName: 'covers',
              expiration: { maxEntries: 1500, maxAgeSeconds: 60 * 60 * 24 * 30 },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
        ],
      },
    }),
  ],
  server: {
    proxy: { '/api': 'http://localhost:8080' },
  },
})
