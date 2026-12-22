// Guía de programación para las tarjetas de canales: se pide sólo para los
// canales que se ven en pantalla, de pocos en pocos, y se guarda un rato.
import { useEffect, useRef, useState } from 'react'
import { api, type EpgEntry } from './api'

const TTL = 15 * 60 * 1000
/** tras un fallo se vuelve a preguntar antes */
const TTL_FAIL = 60 * 1000
const cache = new Map<string, { until: number; list: EpgEntry[] }>()
const waiting = new Map<string, (() => void)[]>()
const queue: { pid: string; id: number; key: string }[] = []
let running = 0

function pump() {
  while (running < 3 && queue.length) {
    const job = queue.shift()!
    running++
    api
      .epg(job.pid, job.id)
      .then(
        (list) => ({ list, ttl: TTL }),
        () => ({ list: cache.get(job.key)?.list ?? [], ttl: TTL_FAIL }),
      )
      .then(({ list, ttl }) => {
        cache.set(job.key, { until: Date.now() + ttl, list })
        waiting.get(job.key)?.forEach((f) => f())
        waiting.delete(job.key)
      })
      .finally(() => {
        running--
        pump()
      })
  }
}

function request(pid: string, id: number, done: () => void) {
  const key = `${pid}:${id}`
  const c = cache.get(key)
  if (c && Date.now() < c.until) return done()
  const w = waiting.get(key)
  if (w) return void w.push(done)
  waiting.set(key, [done])
  queue.push({ pid, id, key })
  pump()
}

/** Quita de la cola lo que ya no se ve (al desplazarse rápido). */
function forget(pid: string, id: number) {
  const key = `${pid}:${id}`
  const i = queue.findIndex((j) => j.key === key)
  if (i >= 0) {
    queue.splice(i, 1)
    waiting.delete(key)
  }
}

export function nowNext(list: EpgEntry[], at = Date.now() / 1000) {
  const now = list.find((e) => e.start && e.end && e.start <= at && e.end > at) ?? null
  const next = list.find((e) => e.start && e.start >= (now?.end ?? at)) ?? null
  return { now, next }
}

/** Programa actual y siguiente de un canal, cuando su tarjeta entra en pantalla. */
export function useNowNext(pid: string, id: number, enabled: boolean) {
  const ref = useRef<HTMLButtonElement>(null)
  const [, bump] = useState(0)
  useEffect(() => {
    const el = ref.current
    if (!enabled || !el) return
    let alive = true
    let seen = false
    const load = () => request(pid, id, () => alive && bump((n) => n + 1))
    const io = new IntersectionObserver(
      (es) => {
        seen = es[es.length - 1].isIntersecting
        if (seen) load()
        else forget(pid, id)
      },
      { rootMargin: '200px' },
    )
    io.observe(el)
    // el programa cambia: repintamos cada minuto lo que se ve (y renovamos lo caducado)
    const t = setInterval(() => seen && !document.hidden && load(), 60000)
    return () => {
      alive = false
      io.disconnect()
      clearInterval(t)
    }
  }, [pid, id, enabled])
  const list = cache.get(`${pid}:${id}`)?.list ?? []
  return { ref, ...nowNext(list) }
}
