// «Mi lista»: las series favoritas se vigilan para avisar de episodios nuevos.
// Se compara la marca de actualización del catálogo y, si cambia, se cuentan
// los episodios de la ficha (de una en una, sin prisa).
import { api, type SeriesInfo } from './api'
import { getState, store } from './store'

export const episodeCount = (s: SeriesInfo) => s.seasons.reduce((n, x) => n + x.episodes.length, 0)

let lastRun = 0
let running = false
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Al abrir la ficha de una serie seguida: lo nuevo ya está visto. */
export function seenSeries(pid: string, info: SeriesInfo, id: number, icon: string | null) {
  const s = getState()
  const fav = s.favorites[pid]?.some((f) => f.kind === 'series' && f.id === id)
  const f = s.follows[pid]?.[id]
  const episodes = episodeCount(info)
  if (f) {
    if (f.fresh || f.episodes !== episodes) store.updateFollow(pid, id, { fresh: 0, episodes })
  } else if (fav) {
    store.follow(pid, { id, name: info.name ?? '', icon, episodes, stamp: 0, fresh: 0, since: Date.now() }, id)
  }
}

export async function checkFollows(pid: string, force = false) {
  if (running || (!force && Date.now() - lastRun < 20 * 60 * 1000)) return
  running = true
  lastRun = Date.now()
  try {
    const s = getState()
    const favs = (s.favorites[pid] ?? []).filter((f) => f.kind === 'series')
    const ids = new Set(favs.map((f) => f.id))
    // dejamos de seguir lo que ya no está en favoritos
    for (const id of Object.keys(s.follows[pid] ?? {})) if (!ids.has(Number(id))) store.follow(pid, null, Number(id))
    if (!favs.length) return
    const items = await api.byIds(pid, 'series', [...ids])
    for (const it of items) {
      const f = getState().follows[pid]?.[it.id]
      if (f && f.stamp === it.added) continue
      const info = await api.series(pid, it.id).catch(() => null)
      if (!info) continue
      const n = episodeCount(info)
      if (!f) {
        const fav = favs.find((x) => x.id === it.id)
        store.follow(pid, { id: it.id, name: fav?.name ?? it.name, icon: fav?.icon ?? it.icon, episodes: n, stamp: it.added, fresh: 0, since: Date.now() }, it.id)
      } else {
        const diff = n - f.episodes
        store.updateFollow(pid, it.id, diff > 0 ? { stamp: it.added, episodes: n, fresh: f.fresh + diff, freshAt: Date.now() } : { stamp: it.added, episodes: n })
      }
      await sleep(400)
    }
  } catch {
    /* sin conexión: lo intentaremos más tarde */
    lastRun = 0
  } finally {
    running = false
  }
}
