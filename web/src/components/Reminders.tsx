// Avisos de programas de TV: aparecen dentro de la app (también en Inicio) y
// se pueden añadir al calendario del móvil para que avise con la app cerrada.
import { useEffect, useState } from 'react'
import { useApp } from '../ctx'
import { store, useStore, type Reminder } from '../store'
import { Icon } from './Icon'

const fmt = new Intl.DateTimeFormat('es-ES', { weekday: 'short', hour: '2-digit', minute: '2-digit' })
export const whenLabel = (ts: number) => {
  const mins = Math.round((ts - Date.now() / 1000) / 60)
  if (mins <= 0) return 'ahora'
  if (mins < 60) return `en ${mins} min`
  return fmt.format(new Date(ts * 1000))
}

function useNow(ms = 30000) {
  const [now, setNow] = useState(() => Date.now() / 1000)
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now() / 1000), ms)
    return () => clearInterval(t)
  }, [ms])
  return now
}

const playReminder = (play: ReturnType<typeof useApp>['play'], r: Reminder) =>
  play({ kind: 'live', id: r.channel, ext: 'm3u8', title: r.channelName, icon: r.icon })

/** Fichero de calendario (.ics) con un aviso 5 minutos antes. */
export function calendarFile(r: Reminder): string {
  const d = (ts: number) => new Date(ts * 1000).toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '')
  const esc = (s: string) => s.replace(/[\\,;]/g, (c) => `\\${c}`).replace(/\n/g, '\\n')
  const body = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//CarlaTV//ES',
    'BEGIN:VEVENT',
    `UID:${r.channel}-${r.start}@carlatv`,
    `DTSTAMP:${d(Date.now() / 1000)}`,
    `DTSTART:${d(r.start)}`,
    `DTEND:${d(r.end)}`,
    `SUMMARY:${esc(r.title)}`,
    `LOCATION:${esc(r.channelName)}`,
    `URL:${location.href.split('#')[0]}#/tv`,
    'BEGIN:VALARM',
    'TRIGGER:-PT5M',
    'ACTION:DISPLAY',
    `DESCRIPTION:${esc(r.title)} en ${esc(r.channelName)}`,
    'END:VALARM',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n')
  return `data:text/calendar;charset=utf-8,${encodeURIComponent(body)}`
}

export function addToCalendar(r: Reminder) {
  const a = document.createElement('a')
  a.href = calendarFile(r)
  a.download = `${r.title.replace(/[^\p{L}\p{N} ]+/gu, '').slice(0, 40) || 'programa'}.ics`
  document.body.appendChild(a)
  a.click()
  a.remove()
}

/** Lista de avisos próximos (Inicio). */
export function Reminders() {
  const { pid, play } = useApp()
  const now = useNow()
  const list = useStore((s) => s.reminders).filter((r) => r.pid === pid && r.end > now)
  if (!list.length) return null
  return (
    <section className="reminders">
      <h2>
        <Icon name="bell" size={18} /> Tus avisos
      </h2>
      {list.slice(0, 5).map((r) => {
        const on = r.start <= now
        return (
          <div key={`${r.channel}${r.start}`} className={`reminder ${on ? 'on' : ''}`}>
            <button className="reminder-main" onClick={() => on && playReminder(play, r)} disabled={!on}>
              <strong>{r.title}</strong>
              <span className="muted small">
                {r.channelName} · {on ? 'en emisión' : whenLabel(r.start)}
              </span>
            </button>
            {on ? (
              <button className="btn small primary" onClick={() => playReminder(play, r)}>
                Ver
              </button>
            ) : (
              <button className="icon-btn small" onClick={() => addToCalendar(r)} aria-label="Añadir al calendario">
                <Icon name="calendar" size={18} />
              </button>
            )}
            <button className="icon-btn small" onClick={() => store.removeReminder(r)} aria-label="Quitar aviso">
              <Icon name="close" size={16} />
            </button>
          </div>
        )
      })}
    </section>
  )
}

/** Aviso flotante cuando empieza un programa (con la app abierta). */
export function ReminderToast() {
  const { pid, play } = useApp()
  const now = useNow(15000)
  const all = useStore((s) => s.reminders)
  const [closed, setClosed] = useState<Set<string>>(new Set())
  // limpieza de avisos pasados
  useEffect(() => {
    if (all.some((r) => r.end < now)) for (const r of all.filter((x) => x.end < now)) store.removeReminder(r)
  }, [all, now])
  const due = all.find(
    (r) => r.pid === pid && r.start - 60 <= now && r.start + 600 > now && !closed.has(`${r.channel}${r.start}`),
  )
  if (!due) return null
  const k = `${due.channel}${due.start}`
  return (
    <div className="reminder-toast" role="alert">
      <Icon name="bell" size={20} />
      <span>
        <strong>{due.start > now ? 'Empieza ya' : 'Ha empezado'}: {due.title}</strong>
        <span className="muted small">{due.channelName}</span>
      </span>
      <button
        className="btn small primary"
        onClick={() => {
          setClosed(new Set(closed).add(k))
          store.removeReminder(due)
          playReminder(play, due)
        }}
      >
        Ver
      </button>
      <button className="icon-btn small" onClick={() => setClosed(new Set(closed).add(k))} aria-label="Cerrar">
        <Icon name="close" size={16} />
      </button>
    </div>
  )
}
