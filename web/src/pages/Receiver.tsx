import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { api } from '../api'
import { Spinner } from '../components/Cards'
import { Icon } from '../components/Icon'
import { Ctx, type PlayRequest } from '../ctx'
import { store, useActivePlaylist, useStore } from '../store'
import { go } from '../router'
import { isTv } from '../tv'
import { REMOTE_EVENT, setReceiver, startReceiver, STATUS_EVENT, tvLinkAvailable, type TvMsg, type TvStatus } from '../tvlink'

const Player = lazy(() => import('../components/Player').then((m) => ({ default: m.Player })))

/**
 * Pantalla de la tele (#/receptor): muestra un código para vincular el móvil
 * y reproduce lo que este le envía. Se maneja con el mando o desde el móvil.
 */
export function Receiver() {
  const playlist = useActivePlaylist()
  const playlists = useStore((s) => s.playlists)
  const [code, setCode] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [ok, setOk] = useState<boolean | null>(null)
  // el identificador solo vale para la lista con la que se obtuvo
  const listKey = playlist ? [playlist.localId, playlist.url, playlist.username, playlist.password].join('|') : ''
  const [conn, setConn] = useState<{ pid: string; list: string } | null>(null)
  const pid = conn?.list === listKey ? conn.pid : null
  const [pidErr, setPidErr] = useState<string | null>(null)
  const [req, setReq] = useState<(PlayRequest & { n: number }) | null>(null)
  const [paired, setPaired] = useState(false)
  const rx = useRef<ReturnType<typeof startReceiver> | null>(null)
  const playlistsRef = useRef(playlists)
  playlistsRef.current = playlists

  useEffect(() => {
    tvLinkAvailable().then(setOk)
  }, [])

  // escuchar al móvil
  useEffect(() => {
    if (!ok) return
    setReceiver(true)
    let toHome = 0
    const r = startReceiver(
      setCode,
      (m: TvMsg) => {
        if (m.type === 'pair') {
          const p = m.playlist
          const same = playlistsRef.current.find((x) => x.url === p.url && x.username === p.username)
          const first = playlistsRef.current.length === 0
          store.savePlaylist({ ...(same ?? { localId: Math.random().toString(36).slice(2), icon: 'tv' }), ...p } as never)
          setPaired(true)
          if (isTv && first) toHome = window.setTimeout(() => go({ name: 'home' }), 1500)
        } else if (m.type === 'play') {
          clearTimeout(toHome) // recién vinculada y ya con un vídeo: nos quedamos aquí
          setReq({ ...m.req, n: Date.now() })
        } else if (m.type === 'cmd' && m.cmd === 'stop') setReq(null)
        else window.dispatchEvent(new CustomEvent(REMOTE_EVENT, { detail: m }))
      },
      setErr,
    )
    rx.current = r
    return () => {
      r.stop()
      clearTimeout(toHome)
      rx.current = null
      setReceiver(false)
    }
  }, [ok])

  // estado del reproductor → móvil
  useEffect(() => {
    const on = (e: Event) => rx.current?.status((e as CustomEvent<TvStatus>).detail)
    window.addEventListener(STATUS_EVENT, on)
    return () => window.removeEventListener(STATUS_EVENT, on)
  }, [])
  useEffect(() => {
    if (!req) rx.current?.status({ key: null, pos: 0, dur: 0, paused: true, waiting: false })
  }, [req])

  // conectar con la lista recibida
  useEffect(() => {
    if (!playlist) return
    let off = false
    setPidErr(null)
    api
      .register(playlist)
      .then((r) => !off && setConn({ pid: r.id, list: listKey }))
      .catch((e) => !off && setPidErr((e as Error).message))
    return () => {
      off = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listKey])

  // que la tele no apague la pantalla
  useEffect(() => {
    type WL = { request: (t: 'screen') => Promise<{ release: () => Promise<void> }> }
    const wl = (navigator as Navigator & { wakeLock?: WL }).wakeLock
    let lock: { release: () => Promise<void> } | null = null
    const get = () => wl?.request('screen').then((l) => (lock = l)).catch(() => {})
    get()
    const vis = () => document.visibilityState === 'visible' && get()
    document.addEventListener('visibilitychange', vis)
    return () => {
      document.removeEventListener('visibilitychange', vis)
      lock?.release().catch(() => {})
    }
  }, [])

  if (req && playlist && pid) {
    return (
      <Ctx.Provider value={{ pid, playlist, ffmpeg: false, play: (r) => setReq({ ...r, n: Date.now() }) }}>
        <Suspense fallback={<div className="splash"><Spinner /></div>}>
          <Player key={req.n} req={req} onClose={() => setReq(null)} onNext={(r) => setReq({ ...r, n: Date.now() })} />
        </Suspense>
      </Ctx.Provider>
    )
  }

  const site = location.host + location.pathname.replace(/\/$/, '')
  return (
    <div className="receiver">
      <div className="logo">
        Carla<span>TV</span>
      </div>
      {ok === false ? (
        <p className="receiver-msg">
          Esta función necesita la versión de CarlaTV del hosting. Abre <strong>http://carlatv.neleste.com/#/receptor</strong> en esta tele.
        </p>
      ) : !code ? (
        <Spinner label="Preparando…" />
      ) : (
        <>
          <p className="receiver-label">Código para vincular</p>
          <div className="receiver-code">
            {code.split('').map((d, i) => (
              <span key={i}>{d}</span>
            ))}
          </div>
          {!playlist ? (
            <ol className="receiver-steps">
              <li>En el iPhone, abre CarlaTV en {site}.</li>
              <li>
                Ve a <strong>Ajustes → Televisor</strong>, escribe este código y pulsa <strong>Vincular</strong>.
              </li>
              <li>La tele recibirá tu lista y entrará sola en CarlaTV.</li>
            </ol>
          ) : (
          <ol className="receiver-steps">
            <li>En el iPhone, abre CarlaTV en {site} y pon lo que quieras ver.</li>
            <li>
              Pulsa el botón <Icon name="tv" size={22} /> del reproductor y escribe este código.
            </li>
            <li>El vídeo se verá aquí y el móvil hará de mando.</li>
          </ol>
          )}
          <p className="receiver-status">
            {req && !pid && !pidErr ? (
              <Spinner label="Conectando con tu lista…" />
            ) : pidErr ? (
              <span className="cat-err">No se pudo conectar con la lista: {pidErr}</span>
            ) : playlist ? (
              <>
                <span className="cat-ok">●</span> {paired ? 'Vinculado. ' : ''}Lista «{playlist.name}» lista. Esperando al móvil…
              </>
            ) : (
              'Aún sin lista: la recibirá del móvil al vincularlo.'
            )}
          </p>
          {err && <p className="cat-err">{err}</p>}
          {isTv && playlist && (
            <button className="btn primary" data-tv-focus autoFocus onClick={() => go({ name: 'home' })}>
              Ir a CarlaTV
            </button>
          )}
        </>
      )}
    </div>
  )
}
