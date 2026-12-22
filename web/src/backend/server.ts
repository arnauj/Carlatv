import { ApiError, type Kind } from '../api'
import type { Backend, Facets } from './index'
import type { HomeRow } from './core'

/** Cliente del servidor CarlaTV en Rust (puede estar en otro dominio). */
export class ServerBackend implements Backend {
  mode = 'server' as const
  canTranscode: boolean
  /** p.ej. "https://carlatv.mi-red.ts.net" o "" si es el mismo origen */
  private base: string
  private token: string | null

  constructor(base: string, token: string | null, ffmpeg: boolean) {
    this.base = base.replace(/\/+$/, '')
    this.token = token
    this.canTranscode = ffmpeg
  }

  /** Las URLs que devuelve el servidor son relativas ("/api/img?…"). */
  private abs = (u: string | null): string | null => (u && u.startsWith('/api/') ? this.base + u : u)

  private async req<T>(path: string, init?: RequestInit): Promise<T> {
    const headers = new Headers(init?.headers)
    if (this.token) headers.set('authorization', `Bearer ${this.token}`)
    let res: Response
    try {
      res = await fetch(`${this.base}/api${path}`, { ...init, headers })
    } catch {
      throw new ApiError(0, 'No hay conexión con el servidor CarlaTV')
    }
    if (!res.ok) {
      let msg = `Error ${res.status}`
      try {
        const body = await res.json()
        if (body?.error) msg = body.error === 'auth' ? 'Contraseña del servidor CarlaTV no válida' : body.error
      } catch {
        /* sin cuerpo */
      }
      throw new ApiError(res.status, msg)
    }
    if (res.status === 204) return undefined as T
    return res.json()
  }

  private json(body: unknown): RequestInit {
    return { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
  }

  private fixItems<T extends { items: { icon: string | null }[] }>(p: T): T {
    p.items.forEach((i) => (i.icon = this.abs(i.icon)))
    return p
  }

  register(c: { url: string; username: string; password: string }) {
    return this.req<Awaited<ReturnType<Backend['register']>>>('/playlists', this.json(c))
  }
  account(pid: string) {
    return this.req<Awaited<ReturnType<Backend['account']>>>(`/p/${pid}/account`)
  }
  categories(pid: string, kind: Kind, refresh = false) {
    return this.req<Awaited<ReturnType<Backend['categories']>>>(
      `/p/${pid}/categories/${kind}${refresh ? '?refresh=true' : ''}`,
    )
  }
  async items(pid: string, kind: Kind, o: Parameters<Backend['items']>[2]) {
    const p = new URLSearchParams()
    for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null && v !== '') p.set(k, String(v))
    return this.fixItems(await this.req<Awaited<ReturnType<Backend['items']>>>(`/p/${pid}/items/${kind}?${p}`))
  }
  async genres(): Promise<Facets> {
    return { genres: [], ratings: [], years: [] } // el servidor Rust aún no los calcula
  }

  async home(): Promise<HomeRow[]> {
    return [] // el servidor Rust aún no los calcula
  }

  async search(pid: string, q: string, lang?: string, limit = 40) {
    const p = new URLSearchParams({ q, limit: String(limit) })
    if (lang) p.set('lang', lang)
    const r = await this.req<Awaited<ReturnType<Backend['search']>>>(`/p/${pid}/search?${p}`)
    ;(['live', 'movie', 'series'] as const).forEach((k) => r[k] && this.fixItems(r[k]))
    return r
  }
  async movie(pid: string, id: number) {
    const m = await this.req<Awaited<ReturnType<Backend['movie']>>>(`/p/${pid}/movie/${id}`)
    m.cover = this.abs(m.cover)
    m.backdrop = this.abs(m.backdrop)
    return m
  }
  async series(pid: string, id: number) {
    const s = await this.req<Awaited<ReturnType<Backend['series']>>>(`/p/${pid}/series/${id}`)
    s.cover = this.abs(s.cover)
    s.backdrop = this.abs(s.backdrop)
    s.seasons.forEach((x) => x.episodes.forEach((e) => (e.image = this.abs(e.image))))
    return s
  }
  epg(pid: string, id: number) {
    return this.req<Awaited<ReturnType<Backend['epg']>>>(`/p/${pid}/epg/${id}`)
  }
  guide(pid: string, id: number) {
    return this.epg(pid, id) // el servidor Rust solo da los próximos programas
  }
  timeshiftUrl() {
    return null
  }
  async similar() {
    return []
  }
  async byIds() {
    return []
  }
  async versions() {
    return []
  }
  playUrl(pid: string, kind: Kind, id: number, ext: string) {
    const k = this.token ? `?k=${encodeURIComponent(this.token)}` : ''
    return `${this.base}/api/p/${pid}/play/${kind}/${id}.${ext}${k}`
  }
  async transcode(pid: string, b: { kind: Kind; id: number; ext: string; start: number }) {
    const r = await this.req<{ url: string; start: number }>(`/p/${pid}/transcode`, this.json(b))
    return { ...r, url: this.abs(r.url)! }
  }
  stopTranscode(pid: string) {
    fetch(`${this.base}/api/p/${pid}/transcode`, {
      method: 'DELETE',
      keepalive: true,
      headers: this.token ? { authorization: `Bearer ${this.token}` } : {},
    }).catch(() => {})
  }
  async diagnose(src: string): Promise<string | null> {
    if (!src.startsWith(`${this.base}/api/`)) return null
    try {
      const r = await fetch(src, { headers: { Range: 'bytes=0-1' } })
      if (r.ok) {
        r.body?.cancel().catch(() => {})
        return null
      }
      const body = await r.json().catch(() => null)
      return body?.error ?? `Error ${r.status}`
    } catch {
      return 'No hay conexión con el servidor CarlaTV.'
    }
  }

  // ---------- acceso ----------

  static async health(base: string, token: string | null) {
    // sin límite, un servidor apagado dejaría la app en la pantalla de carga
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), base ? 10000 : 5000)
    const r = await fetch(`${base.replace(/\/+$/, '')}/api/health`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
      signal: ctrl.signal,
    })
      .catch(() => {
        throw new Error('no responde')
      })
      .finally(() => clearTimeout(timer))
    if (!r.ok) throw new Error(`Error ${r.status}`)
    const h = await r.json()
    if (typeof h?.ffmpeg !== 'boolean') throw new Error('No es un servidor CarlaTV')
    return h as { ok: boolean; ffmpeg: boolean; auth_required: boolean; authed: boolean }
  }

  static async login(base: string, password: string): Promise<string | null> {
    const r = await fetch(`${base.replace(/\/+$/, '')}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password }),
    })
    const body = await r.json().catch(() => null)
    if (!r.ok) throw new Error(body?.error ?? `Error ${r.status}`)
    return body?.token ?? null
  }
}
