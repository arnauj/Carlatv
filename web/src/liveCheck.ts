// ¿Se puede ver este canal en el iPhone? Lo analiza live.php en el hosting
// (lee el principio de la emisión) y la respuesta se guarda en el móvil.

import { probeHls } from './hlsBridge'

export const isIOSDevice =
  /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)

export interface LiveCheck {
  ios: boolean
  problems: string[]
  at: number
}

const KEY = 'carlatv:livecheck'
const TTL = 7 * 86400 * 1000
let mem: Record<string, LiveCheck> | null = null

function all(): Record<string, LiveCheck> {
  if (!mem) {
    try {
      mem = JSON.parse(localStorage.getItem(KEY) ?? '{}')
    } catch {
      mem = {}
    }
  }
  return mem!
}

function save() {
  try {
    const m = all()
    // como mucho 2000 canales: fuera los más antiguos
    const keys = Object.keys(m)
    if (keys.length > 2000) keys.sort((a, b) => m[a].at - m[b].at).slice(0, keys.length - 2000).forEach((k) => delete m[k])
    localStorage.setItem(KEY, JSON.stringify(m))
  } catch {
    /* almacenamiento lleno */
  }
  listeners.forEach((l) => l())
}

const listeners = new Set<() => void>()
export function onLiveCheck(l: () => void) {
  listeners.add(l)
  return () => void listeners.delete(l)
}

export function cachedCheck(pid: string, id: number): LiveCheck | null {
  const c = all()[`${pid}:${id}`]
  return c && Date.now() - c.at < TTL ? c : null
}

/** Apunta a mano el resultado (p. ej. «solo se oye»). */
export function rememberCheck(pid: string, id: number, c: Omit<LiveCheck, 'at'>) {
  all()[`${pid}:${id}`] = { ...c, at: Date.now() }
  save()
}

/** Analiza el canal en el hosting (unos segundos la primera vez). null si no se pudo. */
export async function checkLive(pid: string, id: number, m3u8Url: string, timeoutMs = 8000): Promise<LiveCheck | null> {
  const c = cachedCheck(pid, id)
  if (c) return c
  if (!(await probeHls())) return null
  let u: URL
  try {
    u = new URL(m3u8Url)
  } catch {
    return null
  }
  const b64 = btoa(u.href).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const r = await fetch(new URL(`live.php?a=probe&u=${b64}`, location.href), { signal: ctrl.signal })
    if (!r.ok) return null
    const j = (await r.json()) as { ios?: boolean; problems?: string[] }
    if (typeof j.ios !== 'boolean') return null
    const res = { ios: j.ios, problems: j.problems ?? [], at: Date.now() }
    all()[`${pid}:${id}`] = res
    save()
    return res
  } catch {
    return null
  } finally {
    clearTimeout(t)
  }
}

/** Texto para el usuario: «imagen entrelazada y audio MP2». */
export function problemText(p: string[]) {
  if (!p.length) return 'un formato que el iPhone no admite'
  return p.length === 1 ? p[0] : `${p.slice(0, -1).join(', ')} y ${p[p.length - 1]}`
}
