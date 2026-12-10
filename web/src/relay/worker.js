// Relé de vídeo de CarlaTV para Cloudflare Workers (plan gratuito).
// Tu proveedor redirige el vídeo a un servidor http:// sin permiso CORS, que
// el iPhone no deja leer desde una web HTTPS. Este Worker lo pide por ti y lo
// devuelve por HTTPS con CORS. No guarda nada.
//
// La app genera este código con una clave propia ya puesta (Ajustes → Relé).
const KEY = '__CARLATV_KEY__'
const UA = 'VLC/3.0.20 LibVLC/3.0.20'

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, HEAD, OPTIONS',
  'access-control-allow-headers': 'range',
  'access-control-expose-headers': 'content-length, content-range, accept-ranges',
}
const PASS = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag']

export default {
  async fetch(req) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...CORS, 'access-control-max-age': '86400' } })
    const url = new URL(req.url)
    if (url.searchParams.get('k') !== KEY) return text('Clave incorrecta', 403)
    if (url.pathname === '/health') return text('carlatv-relay 1')
    const target = url.searchParams.get('u') ?? ''
    if (!/^https?:\/\//.test(target)) return text('URL no válida', 400)

    const headers = { 'user-agent': UA }
    const range = req.headers.get('range')
    if (range) headers.range = range
    let res
    try {
      res = await fetch(target, { headers, redirect: 'follow' })
    } catch (e) {
      return text(`No se pudo conectar con el proveedor: ${e.message}`, 502)
    }

    const type = res.headers.get('content-type') ?? ''
    const isList = /mpegurl/i.test(type) || /\.m3u8?(\?|$)/i.test(new URL(res.url).pathname)
    if (isList && res.ok) {
      // lista HLS: los segmentos también tienen que pasar por aquí
      const via = (u) => `${url.origin}/p?k=${encodeURIComponent(KEY)}&u=${encodeURIComponent(new URL(u, res.url).href)}`
      const body = (await res.text())
        .split('\n')
        .map((l) => {
          const t = l.trim()
          if (!t) return l
          if (t.startsWith('#')) return l.replace(/URI="([^"]+)"/g, (_, u) => `URI="${via(u)}"`)
          return via(t)
        })
        .join('\n')
      return new Response(body, { status: res.status, headers: { ...CORS, 'content-type': 'application/vnd.apple.mpegurl', 'cache-control': 'no-store' } })
    }

    const out = new Headers(CORS)
    for (const h of PASS) {
      const v = res.headers.get(h)
      if (v) out.set(h, v)
    }
    return new Response(req.method === 'HEAD' ? null : res.body, { status: res.status, headers: out })
  },
}

function text(s, status = 200) {
  return new Response(s, { status, headers: { ...CORS, 'content-type': 'text/plain; charset=utf-8' } })
}
