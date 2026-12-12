import { getState } from '../store'
import { ApiError, type Account, type Item, type Kind } from '../api'
import { epg, movieInfo, seriesInfo, vNum, vStr, type HomeRow } from './core'
import { imageUrl } from './images'
import { normalizeServerUrl, playlistId, type Backend, type Creds, type Facets, type SearchOpts } from './index'

interface Conn {
  base: string
  username: string
  password: string
  /** zona horaria del panel: las grabaciones se piden con su hora local */
  tz?: string
}

/**
 * La app en GitHub Pages va por HTTPS y el navegador no deja llamar a
 * `http://`. Si la URL del proveedor es http (puerto 80 o sin puerto),
 * probamos su versión https; muchos paneles están detrás de Cloudflare.
 */
/** Si hay relé configurado, el vídeo pasa por él (HTTPS + CORS). */
export function relayUrl(url: string): string {
  const r = getState().settings.relay
  if (!r?.url || !r.key) return url
  return `${r.url}/p?k=${encodeURIComponent(r.key)}&u=${encodeURIComponent(url)}`
}

function candidates(url: string): string[] {
  const base = normalizeServerUrl(url)
  if (location.protocol !== 'https:' || base.startsWith('https://')) return [base]
  const u = new URL(base)
  const out: string[] = []
  if (!u.port || u.port === '80') out.push(`https://${u.hostname}`)
  out.push(base)
  return out
}

export class DirectBackend implements Backend {
  mode = 'direct' as const
  canTranscode = false
  private conns = new Map<string, Conn>()
  private worker: Worker
  private seq = 0
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()

  constructor() {
    this.worker = new Worker(new URL('./catalog.worker.ts', import.meta.url), { type: 'module' })
    this.worker.onmessage = (e: MessageEvent<{ id: number; ok: boolean; data?: unknown; error?: string }>) => {
      const p = this.pending.get(e.data.id)
      if (!p) return
      this.pending.delete(e.data.id)
      if (e.data.ok) p.resolve(e.data.data)
      else p.reject(new ApiError(502, e.data.error ?? 'Error'))
    }
  }

  private rpc<T>(msg: Record<string, unknown>): Promise<T> {
    const id = ++this.seq
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject })
      this.worker.postMessage({ id, msg })
    })
  }

  private conn(pid: string): Conn {
    const c = this.conns.get(pid)
    if (!c) throw new ApiError(404, 'Lista no registrada')
    return c
  }

  private async call(pid: string, params: Record<string, string>) {
    const c = this.conn(pid)
    const u = new URL(`${c.base}/player_api.php`)
    u.searchParams.set('username', c.username)
    u.searchParams.set('password', c.password)
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v)
    let r: Response
    try {
      r = await fetch(u)
    } catch {
      throw new ApiError(0, 'No se pudo conectar con el servidor IPTV')
    }
    if (!r.ok) throw new ApiError(r.status, `El servidor IPTV respondió ${r.status}`)
    return r.json()
  }

  async register(c: Creds) {
    const id = await playlistId(c)
    let lastError = 'No se pudo conectar con el servidor IPTV'
    for (const base of candidates(c.url)) {
      const conn = { base, username: c.username.trim(), password: c.password.trim() }
      this.conns.set(id, conn)
      try {
        const account = await this.account(id)
        return { id, account }
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) throw e
        lastError = (e as Error).message
      }
    }
    this.conns.delete(id)
    const blocked = location.protocol === 'https:' && normalizeServerUrl(c.url).startsWith('http://')
    throw new ApiError(
      0,
      blocked
        ? `${lastError}. Tu proveedor no parece aceptar HTTPS: configura un servidor CarlaTV en Ajustes.`
        : lastError,
    )
  }

  async account(pid: string): Promise<Account> {
    const v = await this.call(pid, {})
    const info = (v?.user_info ?? {}) as Record<string, unknown>
    if (vNum(info.auth) !== 1) throw new ApiError(401, 'Usuario o contraseña incorrectos')
    const tz = vStr((v?.server_info ?? {}).timezone)
    if (tz) this.conn(pid).tz = tz
    return {
      status: vStr(info.status),
      exp_date: vNum(info.exp_date),
      max_connections: vNum(info.max_connections),
      active_cons: vNum(info.active_cons),
      message: vStr(info.message),
    }
  }

  private creds(pid: string) {
    return this.conn(pid)
  }

  categories(pid: string, kind: Kind, refresh = false) {
    return this.rpc<{ total: number; categories: { id: string; name: string; count: number }[] }>({
      op: 'categories',
      pid,
      creds: this.creds(pid),
      kind,
      refresh,
    })
  }

  items(pid: string, kind: Kind, q: Parameters<Backend['items']>[2]) {
    return this.rpc<Awaited<ReturnType<Backend['items']>>>({ op: 'items', pid, creds: this.creds(pid), kind, ...q })
  }

  search(pid: string, q: string, lang?: string, limit = 40, opts?: SearchOpts) {
    return this.rpc<Awaited<ReturnType<Backend['search']>>>({ op: 'search', pid, creds: this.creds(pid), q, lang, limit, ...opts })
  }

  genres(pid: string, kind: Kind, category?: string, lang?: string) {
    return this.rpc<Facets>({ op: 'genres', pid, creds: this.creds(pid), kind, category, lang })
  }

  home(pid: string, lang?: string) {
    return this.rpc<HomeRow[]>({ op: 'home', pid, creds: this.creds(pid), lang })
  }

  async movie(pid: string, id: number) {
    return movieInfo(await this.call(pid, { action: 'get_vod_info', vod_id: String(id) }), id, imageUrl)
  }

  async series(pid: string, id: number) {
    return seriesInfo(await this.call(pid, { action: 'get_series_info', series_id: String(id) }), id, imageUrl)
  }

  async epg(pid: string, id: number) {
    return epg(await this.call(pid, { action: 'get_short_epg', stream_id: String(id), limit: '6' }))
  }

  async guide(pid: string, id: number) {
    return epg(await this.call(pid, { action: 'get_simple_data_table', stream_id: String(id) }))
  }

  timeshiftUrl(pid: string, id: number, start: number, minutes: number) {
    const c = this.conn(pid)
    let parts: Record<string, string>
    try {
      parts = Object.fromEntries(
        new Intl.DateTimeFormat('en-GB', {
          timeZone: c.tz || 'UTC',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
          hourCycle: 'h23',
        })
          .formatToParts(new Date(start * 1000))
          .map((p) => [p.type, p.value]),
      )
    } catch {
      return null
    }
    const when = `${parts.year}-${parts.month}-${parts.day}:${parts.hour}-${parts.minute}`
    const url = `${c.base}/timeshift/${encodeURIComponent(c.username)}/${encodeURIComponent(c.password)}/${Math.max(1, Math.ceil(minutes))}/${when}/${id}.m3u8`
    return relayUrl(url)
  }

  similar(pid: string, kind: Kind, id: number, genre: string | null, year: number | null, lang?: string) {
    return this.rpc<Item[]>({ op: 'similar', pid, creds: this.creds(pid), kind, id, genre, year, lang })
  }

  versions(pid: string, kind: Kind, id: number) {
    return this.rpc<Item[]>({ op: 'versions', pid, creds: this.creds(pid), kind, id })
  }

  byIds(pid: string, kind: Kind, ids: number[]) {
    return this.rpc<Item[]>({ op: 'byIds', pid, creds: this.creds(pid), kind, ids })
  }

  playUrl(pid: string, kind: Kind, id: number, ext: string) {
    const c = this.conn(pid)
    const url = `${c.base}/${kind}/${encodeURIComponent(c.username)}/${encodeURIComponent(c.password)}/${id}.${ext}`
    return relayUrl(url)
  }

  async transcode(): Promise<{ url: string; start: number }> {
    throw new ApiError(501, 'El modo compatible necesita el servidor CarlaTV (Ajustes).')
  }

  stopTranscode() {}
}
