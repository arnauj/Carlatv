// Estado persistente en el dispositivo (localStorage): listas, favoritos,
// progreso de reproducción y ajustes. Sin dependencias externas.

import { useSyncExternalStore } from 'react'
import type { Kind } from './api'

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
}

/** Algo visto entero (episodios y películas). */
export interface Watched {
  at: number
  /** serie a la que pertenece el episodio */
  series?: number
}

export interface Settings {
  lang: string
  sortMovies: string
  sortSeries: string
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
}

interface State {
  playlists: Playlist[]
  active: string | null
  favorites: Record<string, SavedItem[]>
  progress: Record<string, Record<string, Progress>>
  watched: Record<string, Record<string, Watched>>
  settings: Settings
}

const KEY = 'carlatv:v1'

const defaults: State = {
  playlists: [],
  active: null,
  favorites: {},
  progress: {},
  watched: {},
  settings: { lang: '', sortMovies: 'added', sortSeries: 'added', forceCompat: false, server: { url: '', token: null }, relay: { url: '', key: '' }, audioLang: 'es', subLang: '', autoNext: true },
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

function set(patch: Partial<State> | ((s: State) => Partial<State>)) {
  const p = typeof patch === 'function' ? patch(state) : patch
  state = { ...state, ...p }
  try {
    localStorage.setItem(KEY, JSON.stringify(state))
  } catch {
    /* almacenamiento lleno */
  }
  listeners.forEach((l) => l())
}

const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => listeners.delete(l)
}

export function useStore<T>(sel: (s: State) => T): T {
  return useSyncExternalStore(subscribe, () => sel(state))
}

export const getState = () => state

export const itemKey = (kind: Kind, id: number) => `${kind}:${id}`

export const store = {
  activePlaylist(): Playlist | undefined {
    return state.playlists.find((p) => p.localId === state.active) ?? state.playlists[0]
  },
  savePlaylist(p: Playlist) {
    set((s) => {
      const exists = s.playlists.some((x) => x.localId === p.localId)
      return {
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
  saveProgress(pid: string, p: Progress) {
    set((s) => {
      const map = { ...(s.progress[pid] ?? {}) }
      map[itemKey(p.kind, p.id)] = p
      // limitamos el historial a 200 entradas
      const entries = Object.entries(map).sort((a, b) => b[1].updated - a[1].updated)
      return { progress: { ...s.progress, [pid]: Object.fromEntries(entries.slice(0, 200)) } }
    })
  },
  /** Marca (o desmarca) algo como visto; al marcarlo se borra su progreso. */
  setWatched(pid: string, kind: Kind, id: number, on: boolean, series?: number) {
    set((s) => {
      const key = itemKey(kind, id)
      const w = { ...(s.watched[pid] ?? {}) }
      const prog = { ...(s.progress[pid] ?? {}) }
      if (on) {
        w[key] = { at: Date.now(), series }
        delete prog[key]
      } else delete w[key]
      // límite: 3000 entradas por lista
      const entries = Object.entries(w)
      const watched = entries.length > 3000 ? Object.fromEntries(entries.sort((a, b) => b[1].at - a[1].at).slice(0, 3000)) : w
      return { watched: { ...s.watched, [pid]: watched }, progress: { ...s.progress, [pid]: prog } }
    })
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
