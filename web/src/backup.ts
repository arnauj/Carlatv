// Copia de seguridad: un fichero con las listas (y sus claves), favoritos,
// progreso y ajustes, para pasarlos a otro dispositivo o recuperarlos.
import type { State } from './store'

const APP = 'carlatv'
type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)
const str = (v: unknown): v is string => typeof v === 'string'
const num = (v: unknown): v is number => typeof v === 'number' && isFinite(v)
const isKind = (v: unknown) => v === 'live' || v === 'movie' || v === 'series'

export function backupText(state: State): string {
  return JSON.stringify({ app: APP, version: 1, date: new Date().toISOString(), data: state })
}

/** Copia válida → estado de la app. Lo que no tenga la forma esperada se descarta: un fichero dañado no debe romperla. */
export function cleanBackup(text: string, defaults: State): State {
  let file: unknown
  try {
    file = JSON.parse(text)
  } catch {
    throw new Error('El fichero no es una copia de CarlaTV.')
  }
  if (!isObj(file) || file.app !== APP || !isObj(file.data)) throw new Error('El fichero no es una copia de CarlaTV.')
  if (file.version !== 1) throw new Error('Esta copia es de una versión más nueva de CarlaTV. Actualiza la app.')
  const d = file.data

  const list = (v: unknown, ok: (x: Obj) => boolean) => (Array.isArray(v) ? v.filter((x) => isObj(x) && ok(x)) : [])
  const map = (v: unknown, ok: (x: unknown) => boolean) => (isObj(v) ? Object.fromEntries(Object.entries(v).filter(([, x]) => ok(x))) : {})
  /** por lista → por elemento */
  const maps = (v: unknown, ok: (x: Obj) => boolean) =>
    Object.fromEntries(Object.entries(map(v, isObj)).map(([pid, m]) => [pid, map(m, (x) => isObj(x) && ok(x))]))
  const item = (x: Obj) => isKind(x.kind) && num(x.id) && str(x.name)

  const playlists = list(d.playlists, (p) => str(p.localId) && str(p.name) && str(p.url) && str(p.username) && str(p.password))
  if (!playlists.length) throw new Error('La copia no contiene ninguna lista.')

  const st = isObj(d.settings) ? d.settings : {}
  const settings: Obj = { ...defaults.settings }
  for (const [k, v] of Object.entries(defaults.settings)) if (!isObj(v) && typeof st[k] === typeof v) settings[k] = st[k]
  if (isObj(st.server) && str(st.server.url)) settings.server = { url: st.server.url, token: str(st.server.token) ? st.server.token : null }
  if (isObj(st.relay) && str(st.relay.url) && str(st.relay.key)) settings.relay = { url: st.relay.url, key: st.relay.key }

  return {
    playlists,
    active: playlists.some((p) => (p as Obj).localId === d.active) ? d.active : (playlists[0] as Obj).localId,
    favorites: Object.fromEntries(Object.entries(map(d.favorites, Array.isArray)).map(([pid, l]) => [pid, list(l, item)])),
    progress: maps(
      d.progress,
      (x) => item(x) && num(x.position) && num(x.duration) && num(x.updated) && (x.series === undefined || (isObj(x.series) && num(x.series.id) && str(x.series.name))),
    ),
    watched: maps(d.watched, (x) => num(x.at)),
    hidden: Object.fromEntries(Object.entries(map(d.hidden, isObj)).map(([pid, m]) => [pid, map(m, num)])),
    searches: Array.isArray(d.searches) ? d.searches.filter(str) : [],
    cats: map(d.cats, str),
    filters: map(d.filters, isObj),
    follows: maps(d.follows, (x) => num(x.id) && str(x.name) && num(x.episodes) && num(x.fresh)),
    intros: maps(d.intros, (x) => num(x.start) && num(x.end)),
    reminders: list(d.reminders, (r) => str(r.pid) && num(r.channel) && str(r.channelName) && str(r.title) && num(r.start) && num(r.end)),
    settings,
  } as unknown as State
}

/** Guarda el fichero: en el iPhone con el menú de compartir (Guardar en Archivos…); en el resto, descarga. */
export async function saveBackup(state: State) {
  const name = `carlatv-${new Date().toISOString().slice(0, 10)}.json`
  const file = new File([backupText(state)], name, { type: 'application/json' })
  if (/iPad|iPhone|iPod/.test(navigator.userAgent) && navigator.canShare?.({ files: [file] })) {
    await navigator.share({ files: [file] })
    return
  }
  const a = document.createElement('a')
  a.href = URL.createObjectURL(file)
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(a.href), 60000)
}
