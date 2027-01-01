// Estado persistente en el dispositivo (localStorage): listas, favoritos,
// progreso de reproducción y ajustes. Sin dependencias externas.

import { useSyncExternalStore } from 'react'
import type { Kind } from './api'
import { cleanBackup } from './backup'

export interface Playlist {
  localId: string
  name: string
  icon: string
  url: string
  username: string
  password: string
  /** id que asigna el servidor Rust al registrarla */
  serverId?: string
}

export interface SavedItem {
  kind: Kind
  id: number
  name: string
  icon: string | null
  ext?: string | null
}

export interface Progress extends SavedItem {
  position: number
  duration: number
  updated: number
  /** para episodios: la serie a la que pertenecen */
  series?: { id: number; name: string; icon: string | null; season: number }
  /** "T1 · E3 · Título" */
  sub?: string
}

export interface SeriesRef {
  id: number
  name: string
  icon: string | null
}

/** Algo visto entero (episodios y películas). */
export interface Watched {
  at: number
  /** serie a la que pertenece el episodio */
  series?: number
  seriesName?: string
  seriesIcon?: string | null
}

export interface Settings {
  lang: string
  sortMovies: string
  sortSeries: string
  /** orden de la búsqueda ('' = relevancia) */
  sortSearch: string
  forceCompat: boolean
  /** Servidor CarlaTV opcional (Rust). Vacío = modo directo. */
  server: { url: string; token: string | null }
  /** Relé de vídeo opcional (Cloudflare Worker) para proveedores que redirigen a http:// */
  relay: { url: string; key: string }
  /** idioma de audio preferido ("es", "en"…) */
  audioLang: string
  /** idioma de subtítulos preferido ("" = sin subtítulos) */
  subLang: string
  /** pasar solo al siguiente episodio */
  autoNext: boolean
  /** .mkv en el iPhone: convertir aquí, en el hosting, o decidirlo solo */
  mkvVia: 'auto' | 'local' | 'host'
}

/** Serie en «Mi lista»: avisamos cuando tenga episodios nuevos. */
export interface Follow {
  id: number
  name: string
  icon: string | null
  /** episodios que tenía la última vez que la miramos */
  episodes: number
  /** marca de actualización del catálogo en esa revisión */
  stamp: number
  /** episodios nuevos sin abrir */
  fresh: number
  /** cuándo llegaron */
  freshAt?: number
  since: number
}

/** Aviso de un programa de TV. */
export interface Reminder {
  pid: string
  channel: number
  channelName: string
  icon: string | null
  title: string
  start: number
  end: number
}

export interface State {
  playlists: Playlist[]
  active: string | null
  favorites: Record<string, SavedItem[]>
  progress: Record<string, Record<string, Progress>>
  watched: Record<string, Record<string, Watched>>
  /** quitados de «Continuar viendo»: clave → instante (vuelven si se ven después) */
  hidden: Record<string, Record<string, number>>
  /** búsquedas recientes */
  searches: string[]
  /** categoría elegida en cada sección, por lista */
  cats: Record<string, string>
  /** filtros de Películas y Series (género, nota, años) */
  filters: Partial<Record<Kind | 'search', Filters>>
  /** «Mi lista»: series seguidas, por lista */
  follows: Record<string, Record<string, Follow>>
  /** fin de la intro de cada serie (segundos), por lista */
  intros: Record<string, Record<string, { start: number; end: number }>>
  reminders: Reminder[]
  settings: Settings
}

/** Todo admite varios valores (vale cualquiera de ellos). */
export interface Filters {
  genres: string[]
  /** tramos de nota: 0 = menos de 5, 5 = de 5 a 6, … 9 = 9 o más */
  ratings: number[]
  years: number[]
}
export const NO_FILTERS: Filters = { genres: [], ratings: [], years: [] }

/** Filtros guardados por versiones anteriores (nota mínima, año único). */
export function cleanFilters(f: unknown): Filters {
  const o = (f ?? {}) as Record<string, unknown>
  const arr = (v: unknown) => (Array.isArray(v) ? v : [])
  return {
    genres: arr(o.genres).filter((x): x is string => typeof x === 'string'),
    ratings: arr(o.ratings).filter((x): x is number => typeof x === 'number'),
    years: arr(o.years).filter((x): x is number => typeof x === 'number'),
  }
}

const KEY = 'carlatv:v1'

export const defaults: State = {
  playlists: [],
  active: null,
  favorites: {},
  progress: {},
  watched: {},
  hidden: {},
  searches: [],
  cats: {},
  filters: {},
  follows: {},
  intros: {},
  reminders: [],
  settings: { lang: '', sortMovies: 'added', sortSeries: 'added', sortSearch: '', forceCompat: false, server: { url: '', token: null }, relay: { url: '', key: '' }, audioLang: 'es', subLang: '', autoNext: true, mkvVia: 'auto' },
}

function load(): State {
  try {
    const raw = localStorage.getItem(KEY)
    if (raw) {
      const s = JSON.parse(raw)
      return { ...defaults, ...s, settings: { ...defaults.settings, ...s.settings } }
    }
  } catch {
    /* corrupto: empezamos de cero */
  }
  return defaults
}

let state: State = load()
const listeners = new Set<() => void>()

function set(patch: Partial<State> | ((s: State) => Partial<State>), quiet = false) {
  const p = typeof patch === 'function' ? patch(state) : patch
  state = { ...state, ...p }
  // varios cambios seguidos (marcar una temporada entera) se guardan de una vez
  if (!saving) {
    saving = true
    queueMicrotask(persist)
  }
  if (!quiet) listeners.forEach((l) => l())
}

let saving = false
function persist() {
  saving = false
  try {
    localStorage.setItem(KEY, JSON.stringify(state))
  } catch {
    /* almacenamiento lleno */
  }
}

// la app abierta en otra pestaña: tomamos sus cambios para no pisarlos al
// guardar (la lista activa de esta pestaña no cambia)
window.addEventListener('storage', (e) => {
  if (e.key !== KEY || !e.newValue) return
  const next = load()
  const keep = next.playlists.some((p) => p.localId === state.active)
  state = { ...next, active: keep ? state.active : next.active }
  listeners.forEach((l) => l())
})

const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => listeners.delete(l)
}

export function useStore<T>(sel: (s: State) => T): T {
  return useSyncExternalStore(subscribe, () => sel(state))
}

export const getState = () => state

export const itemKey = (kind: Kind, id: number) => `${kind}:${id}`

/**
 * El identificador de una lista sale de su URL, usuario y contraseña: si cambian,
 * lo guardado con el anterior (favoritos, progreso…) pasa al nuevo. Si ya había
 * algo en el nuevo se juntan y manda lo más reciente.
 */
function movePid(s: State, from: string, to: string, keepOld: boolean): Partial<State> {
  const move = <T,>(all: Record<string, T>, join: (a: T, b: T) => T): Record<string, T> => {
    if (!all[from]) return all
    const out = { ...all, [to]: all[to] ? join(all[from], all[to]) : all[from] }
    if (!keepOld) delete out[from]
    return out
  }
  const newest = <T,>(at: (v: T) => number) => (a: Record<string, T>, b: Record<string, T>) => {
    const out = { ...a }
    for (const [k, v] of Object.entries(b)) if (!out[k] || at(v) >= at(out[k])) out[k] = v
    return out
  }
  const cats = { ...s.cats }
  for (const kind of ['live', 'movie', 'series']) {
    const old = cats[`${from}:${kind}`]
    if (old && !cats[`${to}:${kind}`]) cats[`${to}:${kind}`] = old
    if (!keepOld) delete cats[`${from}:${kind}`]
  }
  return {
    favorites: move(s.favorites, (a, b) => [...b, ...a.filter((x) => !b.some((y) => y.kind === x.kind && y.id === x.id))]),
    progress: move(s.progress, newest((v) => v.updated)),
    watched: move(s.watched, newest((v) => v.at)),
    hidden: move(s.hidden, newest((v) => v)),
    follows: move(s.follows, (a, b) => ({ ...a, ...b })),
    intros: move(s.intros, (a, b) => ({ ...a, ...b })),
    cats,
    reminders: keepOld ? s.reminders : s.reminders.map((r) => (r.pid === from ? { ...r, pid: to } : r)),
  }
}

export const store = {
  activePlaylist(): Playlist | undefined {
    return state.playlists.find((p) => p.localId === state.active) ?? state.playlists[0]
  },
  /** Si cambia el identificador de la lista, conserva favoritos, progreso y vistos. */
  savePlaylist(p: Playlist) {
    set((s) => {
      const old = s.playlists.find((x) => x.localId === p.localId)
      const exists = !!old
      const from = old?.serverId
      const moved =
        from && p.serverId && from !== p.serverId
          ? movePid(s, from, p.serverId, s.playlists.some((x) => x !== old && x.serverId === from))
          : {}
      return {
        ...moved,
        playlists: exists ? s.playlists.map((x) => (x.localId === p.localId ? p : x)) : [...s.playlists, p],
        active: p.localId,
      }
    })
  },
  removePlaylist(localId: string) {
    set((s) => {
      const playlists = s.playlists.filter((p) => p.localId !== localId)
      return { playlists, active: s.active === localId ? (playlists[0]?.localId ?? null) : s.active }
    })
  },
  /** Sustituye todo por el contenido de una copia de seguridad. Lanza un error si no es válida. */
  importBackup(text: string) {
    set(cleanBackup(text, defaults))
  },
  setActive(localId: string) {
    set({ active: localId })
  },
  setSettings(patch: Partial<Settings>) {
    set((s) => ({ settings: { ...s.settings, ...patch } }))
  },
  toggleFavorite(pid: string, item: SavedItem) {
    set((s) => {
      const list = s.favorites[pid] ?? []
      const has = list.some((f) => f.kind === item.kind && f.id === item.id)
      return {
        favorites: {
          ...s.favorites,
          [pid]: has ? list.filter((f) => !(f.kind === item.kind && f.id === item.id)) : [item, ...list],
        },
      }
    })
  },
  /** `quiet`: se guarda sin avisar a las pantallas (mientras se ve el vídeo no se ven) */
  saveProgress(pid: string, p: Progress, quiet = false) {
    set((s) => {
      const map = { ...(s.progress[pid] ?? {}) }
      map[itemKey(p.kind, p.id)] = p
      // limitamos el historial a 200 entradas
      const entries = Object.entries(map).sort((a, b) => b[1].updated - a[1].updated)
      return { progress: { ...s.progress, [pid]: Object.fromEntries(entries.slice(0, 200)) } }
    }, quiet)
  },
  /** Marca (o desmarca) algo como visto; al marcarlo se borra su progreso. */
  setWatched(pid: string, kind: Kind, id: number, on: boolean, series?: SeriesRef) {
    set((s) => {
      const key = itemKey(kind, id)
      const w = { ...(s.watched[pid] ?? {}) }
      const prog = { ...(s.progress[pid] ?? {}) }
      if (on) {
        w[key] = series ? { at: Date.now(), series: series.id, seriesName: series.name, seriesIcon: series.icon } : { at: Date.now() }
        delete prog[key]
      } else delete w[key]
      // límite: 3000 entradas por lista
      const entries = Object.entries(w)
      const watched = entries.length > 3000 ? Object.fromEntries(entries.sort((a, b) => b[1].at - a[1].at).slice(0, 3000)) : w
      return { watched: { ...s.watched, [pid]: watched }, progress: { ...s.progress, [pid]: prog } }
    })
  },
  /** Quita algo de «Continuar viendo» (una serie entera o una película). */
  hideContinue(pid: string, key: string) {
    set((s) => {
      const prog = Object.fromEntries(
        Object.entries(s.progress[pid] ?? {}).filter(([k, p]) => (p.series ? `s${p.series.id}` : k) !== key),
      )
      return {
        hidden: { ...s.hidden, [pid]: { ...(s.hidden[pid] ?? {}), [key]: Date.now() } },
        progress: { ...s.progress, [pid]: prog },
      }
    })
  },
  addSearch(q: string) {
    const t = q.trim()
    if (t.length < 2) return
    set((s) => ({ searches: [t, ...s.searches.filter((x) => x.toLowerCase() !== t.toLowerCase())].slice(0, 12) }))
  },
  removeSearch(q: string | null) {
    set((s) => ({ searches: q === null ? [] : s.searches.filter((x) => x !== q) }))
  },
  setFilters(kind: Kind | 'search', f: Filters | null) {
    set((s) => ({ filters: { ...s.filters, [kind]: f ?? undefined } }))
  },
  setCat(pid: string, kind: Kind, id: string | null) {
    set((s) => {
      const cats = { ...s.cats }
      if (id) cats[`${pid}:${kind}`] = id
      else delete cats[`${pid}:${kind}`]
      return { cats }
    })
  },
  follow(pid: string, f: Follow | null, id: number) {
    set((s) => {
      const m = { ...(s.follows[pid] ?? {}) }
      if (f) m[id] = f
      else delete m[id]
      return { follows: { ...s.follows, [pid]: m } }
    })
  },
  updateFollow(pid: string, id: number, patch: Partial<Follow>) {
    set((s) => {
      const cur = s.follows[pid]?.[id]
      if (!cur) return {}
      return { follows: { ...s.follows, [pid]: { ...s.follows[pid], [id]: { ...cur, ...patch } } } }
    })
  },
  setIntro(pid: string, series: number, v: { start: number; end: number } | null) {
    set((s) => {
      const m = { ...(s.intros[pid] ?? {}) }
      if (v) m[series] = v
      else delete m[series]
      return { intros: { ...s.intros, [pid]: m } }
    })
  },
  addReminder(r: Reminder) {
    set((s) => ({
      reminders: [...s.reminders.filter((x) => !(x.pid === r.pid && x.channel === r.channel && x.start === r.start)), r]
        .filter((x) => x.end > Date.now() / 1000)
        .sort((a, b) => a.start - b.start),
    }))
  },
  removeReminder(r: Pick<Reminder, 'pid' | 'channel' | 'start'>) {
    set((s) => ({ reminders: s.reminders.filter((x) => !(x.pid === r.pid && x.channel === r.channel && x.start === r.start)) }))
  },
  removeProgress(pid: string, kind: Kind, id: number) {
    set((s) => {
      const map = { ...(s.progress[pid] ?? {}) }
      delete map[itemKey(kind, id)]
      return { progress: { ...s.progress, [pid]: map } }
    })
  },
}

export function useActivePlaylist(): Playlist | undefined {
  return useStore((s) => s.playlists.find((p) => p.localId === s.active) ?? s.playlists[0])
}
