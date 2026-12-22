// Guía de TV: canales en filas y horas en columnas. Lo emitido con grabación
// se puede ver; lo que está por venir se puede recordar.
import { useEffect, useMemo, useRef, useState } from 'react'
import { api, cleanTitle, type EpgEntry, type Item } from '../api'
import { ActionSheet, Spinner, Thumb } from '../components/Cards'
import { Icon } from '../components/Icon'
import { addToCalendar } from '../components/Reminders'
import { useApp } from '../ctx'
import { back } from '../router'
import { getState, store, useStore } from '../store'

const PX = 4 // píxeles por minuto
const BEFORE = 3 * 3600 // horas hacia atrás
const AFTER = 12 * 3600
const NAME_W = 112

const TTL = 30 * 60 * 1000
const cache = new Map<string, { at: number; list: EpgEntry[] }>()
const cached = (key: string) => {
  const c = cache.get(key)
  return c && Date.now() - c.at < TTL ? c.list : null
}
const hour = new Intl.DateTimeFormat('es-ES', { hour: '2-digit', minute: '2-digit' })
const hhmm = (ts: number) => hour.format(new Date(ts * 1000))

/** Cola: pocas peticiones a la vez y solo de las filas que se ven. */
const queue: (() => Promise<void>)[] = []
let busy = 0
function enqueue(job: () => Promise<void>) {
  queue.push(job)
  const pump = () => {
    while (busy < 3 && queue.length) {
      busy++
      queue
        .shift()!()
        .finally(() => {
          busy--
          pump()
        })
    }
  }
  pump()
}

function useGuide(pid: string, id: number, el: React.RefObject<HTMLElement | null>) {
  const key = `${pid}:${id}`
  const [list, setList] = useState<EpgEntry[] | null>(() => cached(key))
  useEffect(() => {
    if (list) return
    const node = el.current
    if (!node) return
    let off = false
    const io = new IntersectionObserver(
      (es) => {
        if (!es[0].isIntersecting) return
        io.disconnect()
        enqueue(async () => {
          if (off) return // la guía se cerró antes de llegar su turno
          const l = await api.guide(pid, id).catch(() => null)
          // los fallos no se guardan: al volver a abrir la guía se pide otra vez
          if (l) cache.set(key, { at: Date.now(), list: l })
          if (!off) setList(l ?? [])
        })
      },
      { rootMargin: '300px 0px' },
    )
    io.observe(node)
    return () => {
      off = true
      io.disconnect()
    }
  }, [pid, id, key, list, el])
  return list
}

type Pick = { ch: Item; e: EpgEntry }

function GuideRow({ ch, t0, t1, now, onPick }: { ch: Item; t0: number; t1: number; now: number; onPick: (p: Pick) => void }) {
  const { pid } = useApp()
  const ref = useRef<HTMLDivElement>(null)
  const list = useGuide(pid, ch.id, ref)
  const reminders = useStore((s) => s.reminders)
  const progs = (list ?? []).filter((e) => e.start && e.end && e.end > t0 && e.start < t1)
  return (
    <div className="g-row" ref={ref}>
      <button className="g-ch" onClick={() => onPick({ ch, e: { title: null, description: null, start: now, end: now + 1 } })}>
        <span className="g-logo">
          <Thumb src={ch.icon} alt={ch.name} contain />
        </span>
        <span className="g-name">{cleanTitle(ch.name).title}</span>
        {!!ch.archive && <span className="g-arch">⟲</span>}
      </button>
      <div className="g-track">
        {list === null && <div className="g-loading" />}
        {list !== null && !progs.length && <div className="g-empty muted small">Sin guía</div>}
        {progs.map((e) => {
          const s = Math.max(e.start!, t0)
          const left = ((s - t0) / 60) * PX
          const width = Math.max(4, ((Math.min(e.end!, t1) - s) / 60) * PX - 2)
          const past = e.end! <= now
          const onAir = e.start! <= now && e.end! > now
          const playable = onAir || (past && e.archive)
          const reminded = reminders.some((r) => r.pid === pid && r.channel === ch.id && r.start === e.start)
          return (
            <button
              key={e.start}
              className={`g-prog ${past ? 'past' : ''} ${onAir ? 'now' : ''} ${playable ? 'play' : ''} ${reminded ? 'rem' : ''}`}
              style={{ left, width }}
              onClick={() => onPick({ ch, e })}
            >
              <span className="g-title">
                {past && e.archive && '⟲ '}
                {reminded && '🔔 '}
                {e.title ?? 'Programa'}
              </span>
              {width > 70 && <span className="g-time">{hhmm(e.start!)}</span>}
            </button>
          )
        })}
      </div>
    </div>
  )
}

export function Guide() {
  const { pid, play } = useApp()
  const lang = useStore((s) => s.settings.lang)
  const category = useStore((s) => s.cats[`${pid}:live`] ?? null)
  const favorites = useStore((s) => s.favorites[pid])
  const [onlyFavs, setOnlyFavs] = useState(false)
  const [channels, setChannels] = useState<Item[] | null>(null)
  const [catName, setCatName] = useState('')
  const [pick, setPick] = useState<Pick | null>(null)
  const [now, setNow] = useState(() => Date.now() / 1000)
  const scroller = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now() / 1000), 30000)
    return () => clearInterval(t)
  }, [])

  // la hora de inicio no se mueve mientras la guía está abierta
  const t0 = useMemo(() => Math.floor((Date.now() / 1000 - BEFORE) / 1800) * 1800, [])
  const t1 = t0 + BEFORE + AFTER

  const favLive = useMemo(() => (favorites ?? []).filter((f) => f.kind === 'live'), [favorites])
  useEffect(() => {
    let off = false
    setChannels(null)
    if (onlyFavs) {
      api.byIds(pid, 'live', favLive.map((f) => f.id)).then((l) => !off && setChannels(l), () => !off && setChannels([]))
      setCatName('Favoritos')
    } else {
      api
        .items(pid, 'live', { category: category ?? undefined, lang: lang || undefined, limit: 300 })
        .then((p) => !off && setChannels(p.items), () => !off && setChannels([]))
      api
        .categories(pid, 'live')
        .then((r) => !off && setCatName(category ? (r.categories.find((c) => c.id === category)?.name ?? '') : 'Todos los canales'))
        .catch(() => {})
    }
    return () => {
      off = true
    }
  }, [pid, category, lang, onlyFavs, favLive])

  // empezamos mostrando la media hora anterior a ahora
  useEffect(() => {
    const el = scroller.current
    if (el && channels?.length) el.scrollLeft = Math.max(0, ((Date.now() / 1000 - t0) / 60) * PX - 30 * PX)
  }, [channels, t0])

  const hours: number[] = []
  for (let t = t0; t < t1; t += 1800) hours.push(t)
  const width = ((t1 - t0) / 60) * PX

  const channelRefs = (channels ?? []).map((c) => ({ id: c.id, name: c.name, icon: c.icon, archive: c.archive }))
  const watchLive = (ch: Item) =>
    play({ kind: 'live', id: ch.id, ext: 'm3u8', title: ch.name, icon: ch.icon, archiveDays: ch.archive ?? 0, channels: channelRefs })

  const actions = (() => {
    if (!pick) return []
    const { ch, e } = pick
    const past = e.end! <= now
    const onAir = e.start! <= now && e.end! > now
    const r = { pid, channel: ch.id, channelName: cleanTitle(ch.name).title, icon: ch.icon, title: e.title ?? 'Programa', start: e.start!, end: e.end! }
    const reminded = getState().reminders.some((x) => x.pid === pid && x.channel === ch.id && x.start === e.start)
    const out: { label: string; danger?: boolean; onClick: () => void }[] = []
    if (!e.title) return [{ label: 'Ver el canal en directo', onClick: () => watchLive(ch) }]
    if (onAir) out.push({ label: 'Ver en directo', onClick: () => watchLive(ch) })
    if ((onAir || past) && e.archive)
      out.push({
        label: onAir ? 'Ver desde el inicio' : 'Ver este programa',
        onClick: () =>
          play({
            kind: 'live',
            id: ch.id,
            ext: 'm3u8',
            title: ch.name,
            icon: ch.icon,
            archiveDays: ch.archive ?? 0,
            channels: channelRefs,
            catchup: { start: e.start!, end: e.end!, title: e.title ?? 'Programa' },
          }),
      })
    if (!past && !onAir) {
      out.push(
        reminded
          ? { label: 'Quitar aviso', danger: true, onClick: () => store.removeReminder(r) }
          : { label: 'Avisarme cuando empiece', onClick: () => store.addReminder(r) },
      )
      out.push({ label: 'Añadir al calendario del móvil', onClick: () => addToCalendar(r) })
    }
    if (past && !e.archive) out.push({ label: 'Ver el canal en directo', onClick: () => watchLive(ch) })
    return out
  })()

  return (
    <div className="view guide">
      <header className="page-head with-back">
        <button className="icon-btn glass" onClick={back} aria-label="Atrás">
          <Icon name="back" />
        </button>
        <div className="g-head-text">
          <h1>Guía de TV</h1>
          <p className="muted small ellipsis">{catName}</p>
        </div>
        {favLive.length > 0 && (
          <button className={`chip ${onlyFavs ? 'on' : ''}`} onClick={() => setOnlyFavs(!onlyFavs)}>
            <Icon name="heart" size={14} fill={onlyFavs} /> Favoritos
          </button>
        )}
      </header>
      {channels === null && <Spinner label="Cargando canales…" />}
      {channels?.length === 0 && <p className="muted center pad">No hay canales en esta categoría.</p>}
      {!!channels?.length && (
        <div className="g-scroll" ref={scroller}>
          <div className="g-inner" style={{ width: width + NAME_W }}>
            <div className="g-hours">
              <div className="g-corner" />
              <div className="g-track">
                {hours.map((h) => (
                  <span key={h} className="g-hour" style={{ left: ((h - t0) / 60) * PX }}>
                    {hhmm(h)}
                  </span>
                ))}
              </div>
            </div>
            <div className="g-now" style={{ left: NAME_W + ((now - t0) / 60) * PX }} />
            {channels.map((ch) => (
              <GuideRow key={ch.id} ch={ch} t0={t0} t1={t1} now={now} onPick={setPick} />
            ))}
          </div>
        </div>
      )}
      {pick && (
        <ActionSheet
          title={pick.e.title ? `${pick.e.title} · ${hhmm(pick.e.start!)}–${hhmm(pick.e.end!)}` : cleanTitle(pick.ch.name).title}
          actions={actions}
          onClose={() => setPick(null)}
        />
      )}
    </div>
  )
}
