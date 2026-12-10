// En modo directo la app va por HTTPS (GitHub Pages) y muchas carátulas o
// logos están en `http://`: el navegador los bloquearía. Los pasamos por
// images.weserv.nl, una caché de imágenes pública y gratuita que los sirve
// por HTTPS (y además los redimensiona, lo que ahorra datos).

const secure = typeof location !== 'undefined' && location.protocol === 'https:'

export function imageUrl(u: string | null): string | null {
  if (!u) return null
  const s = u.trim()
  if (!s || s === 'null') return null
  if (s.startsWith('https://')) return s
  if (!s.startsWith('http://')) return null
  if (!secure) return s
  return `https://images.weserv.nl/?url=${encodeURIComponent(s.slice(7))}&w=400&we&output=webp`
}
