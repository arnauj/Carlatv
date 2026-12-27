import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { api, ApiError, type Account } from './api'
import { ErrorBox, Spinner } from './components/Cards'
import { ErrorBoundary } from './components/ErrorBoundary'
import { Icon } from './components/Icon'
import { Ctx, type PlayRequest } from './ctx'
import { Browse } from './pages/Browse'
import { MovieDetail, SeriesDetail } from './pages/Detail'
import { Home } from './pages/Home'
import { Search } from './pages/Search'
import { ReminderToast } from './components/Reminders'
import { go, parse, useRoute, type Route } from './router'
import { store, useActivePlaylist, useStore } from './store'
import { isTv } from './tv'
import { takeInterrupted } from './session'

// lo que no hace falta para arrancar se carga aparte
const loadPlayer = () => import('./components/Player')
const loadSettings = () => import('./pages/Settings')
const loadGuide = () => import('./pages/Guide')
const Player = lazy(() => loadPlayer().then((m) => ({ default: m.Player })))
const Settings = lazy(() => loadSettings().then((m) => ({ default: m.Settings })))
const PlaylistForm = lazy(() => loadSettings().then((m) => ({ default: m.PlaylistForm })))
const Guide = lazy(() => loadGuide().then((m) => ({ default: m.Guide })))
const Receiver = lazy(() => import('./pages/Receiver').then((m) => ({ default: m.Receiver })))

/** Sección a la que pertenece cada pantalla (para marcarla en la barra). */
const SECTION: Partial<Record<Route['name'], Route['name']>> = { movie: 'movies', show: 'series', guide: 'live' }

function Splash({ children }: { children?: ReactNode }) {
  return (
    <div className="splash">
      <div className="logo">
        Carla<span>TV</span>
      </div>
      {children}
    </div>
  )
}

function useOnline() {
  const [online, setOnline] = useState(navigator.onLine)
  useEffect(() => {
    const on = () => setOnline(navigator.onLine)
    window.addEventListener('online', on)
    window.addEventListener('offline', on)
    return () => {
      window.removeEventListener('online', on)
      window.removeEventListener('offline', on)
    }
  }, [])
  return online
}

const TABS: { route: Route; label: string; icon: string }[] = [
  { route: { name: 'home' }, label: 'Inicio', icon: 'home' },
  { route: { name: 'live' }, label: 'TV en vivo', icon: 'tv' },
  { route: { name: 'movies' }, label: 'Películas', icon: 'film' },
  { route: { name: 'series' }, label: 'Series', icon: 'layers' },
  { route: { name: 'search' }, label: 'Buscar', icon: 'search' },
]
type TabName = 'home' | 'live' | 'movies' | 'series' | 'search'
const isTab = (n: string): n is TabName => ['home', 'live', 'movies', 'series', 'search'].includes(n)

export default function App() {
  const route = useRoute()
  const playlist = useActivePlaylist()
  const hasPlaylists = useStore((s) => s.playlists.length > 0)

  const [pid, setPid] = useState<string | null>(null)
  const [ffmpeg, setFfmpeg] = useState(false)
  const [account, setAccount] = useState<Account | null>(null)
  const [connError, setConnError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)

  // Registramos la lista activa en el servidor Rust (valida credenciales y
  // le permite precargar el catálogo).
  useEffect(() => {
    if (!playlist) return
    let off = false
    setPid(null)
    setAccount(null)
    setConnError(null)
    const connect = async () => {
      // lista ya usada aquí: abrimos con lo guardado y la validamos después
      const known = await api.resume!(playlist).catch(() => null)
      if (off) return
      if (known) {
        setFfmpeg(api.canTranscode)
        setPid(known)
      }
      try {
        const r = await api.register(playlist)
        if (off) return
        setFfmpeg(api.canTranscode)
        setAccount(r.account)
        if (r.id !== playlist.serverId) store.savePlaylist({ ...playlist, serverId: r.id })
        setPid(r.id)
      } catch (e) {
        // sin conexión seguimos con lo guardado; con la clave rechazada, no
        if (off || (known && !(e instanceof ApiError && e.status === 401))) return
        setPid(null)
        setConnError((e as Error).message)
      }
    }
    connect()
    return () => {
      off = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playlist?.localId, playlist?.url, playlist?.username, playlist?.password, attempt])

  // ---------- reproductor (con entrada en el historial para el botón atrás) ----------
  const [playing, setPlaying] = useState<PlayRequest | null>(null)
  const pushed = useRef(false)
  const play = useCallback((r: PlayRequest) => {
    setPlaying(r)
    if (!pushed.current) {
      history.pushState({ player: true }, '')
      pushed.current = true
    }
  }, [])
  const closePlayer = useCallback(() => {
    if (pushed.current) history.back()
    else setPlaying(null)
  }, [])
  useEffect(() => {
    const on = () => {
      if (pushed.current) {
        pushed.current = false
        setPlaying(null)
      }
    }
    window.addEventListener('popstate', on)
    return () => window.removeEventListener('popstate', on)
  }, [])

  // la página se recargó sola a mitad de un vídeo: seguimos donde estaba
  const restored = useRef(false)
  useEffect(() => {
    if (!pid || restored.current || parse(location.hash).name === 'receiver') return
    restored.current = true
    const r = takeInterrupted(pid)
    if (!r) return
    // la entrada del historial del reproductor sobrevive a la recarga
    if (history.state?.player) pushed.current = true
    play(r)
  }, [pid, play])

  // pestañas que mantenemos montadas para conservar scroll y resultados
  const [mounted, setMounted] = useState<Set<TabName>>(new Set())
  useEffect(() => {
    if (isTab(route.name) && !mounted.has(route.name)) setMounted(new Set(mounted).add(route.name))
  }, [route.name, mounted])

  // con la app ya abierta y sin nada que hacer, adelantamos la carga del resto
  useEffect(() => {
    if (!pid) return
    const t = setTimeout(() => {
      for (const load of [loadPlayer, loadGuide, loadSettings]) load().catch(() => {})
    }, 2500)
    return () => clearTimeout(t)
  }, [pid])

  const online = useOnline()
  const ctx = useMemo(() => (pid && playlist ? { pid, playlist, ffmpeg, account, play } : null), [pid, playlist, ffmpeg, account, play])

  if (route.name === 'receiver' || !hasPlaylists || !playlist || route.name === 'playlist')
    return (
      <Suspense fallback={<Splash><Spinner /></Splash>}>
        {route.name === 'receiver' ? (
          <Receiver />
        ) : !playlist ? (
          <PlaylistForm first />
        ) : (
          <PlaylistForm key={route.name === 'playlist' ? route.id : undefined} id={route.name === 'playlist' ? route.id : undefined} />
        )}
      </Suspense>
    )

  if (!ctx) {
    return (
      <Splash>
        {connError ? (
          <>
            <ErrorBox message={connError} onRetry={() => setAttempt((a) => a + 1)} />
            <button className="btn ghost" onClick={() => go({ name: 'playlist', id: playlist.localId })}>
              Revisar la lista
            </button>
          </>
        ) : (
          <Spinner label={`Conectando con ${playlist.name}…`} />
        )}
      </Splash>
    )
  }

  const tabActive = (n: TabName) => route.name === n
  const section = SECTION[route.name] ?? route.name
  const openTab = (r: Route) => {
    if (route.name !== r.name) return go(r)
    // ya estamos en ella: arriba del todo
    const view = [...document.querySelectorAll<HTMLElement>('.content > .view')].find((v) => v.offsetHeight > 0)
    view?.scrollTo({ top: 0, behavior: 'smooth' })
  }

  return (
    <Ctx.Provider value={ctx}>
      <div className="app">
        <nav className="tabbar" aria-label="Secciones">
          <div className="brand">
            Carla<span>TV</span>
          </div>
          {TABS.map((t) => (
            <button
              key={t.route.name}
              className={section === t.route.name ? 'on' : ''}
              aria-current={section === t.route.name ? 'page' : undefined}
              onClick={() => openTab(t.route)}
              aria-label={t.label}
            >
              <Icon name={t.icon} size={24} />
              <span>{t.label}</span>
            </button>
          ))}
          {isTv && (
            <button onClick={() => go({ name: 'receiver' })} aria-label="Enviar desde el móvil">
              <Icon name="cast" size={24} />
              <span>Desde el móvil</span>
            </button>
          )}
          <button className={`only-wide ${route.name === 'settings' ? 'on' : ''}`} onClick={() => go({ name: 'settings' })}>
            <Icon name="settings" size={24} />
            <span>Ajustes</span>
          </button>
        </nav>

        <main className="content">
          {mounted.has('home') && <Home visible={tabActive('home')} />}
          {mounted.has('live') && <Browse kind="live" visible={tabActive('live')} />}
          {mounted.has('movies') && <Browse kind="movie" visible={tabActive('movies')} />}
          {mounted.has('series') && <Browse kind="series" visible={tabActive('series')} />}
          {mounted.has('search') && <Search visible={tabActive('search')} />}
          {route.name === 'movie' && <MovieDetail key={`${pid}:${route.id}`} id={route.id} />}
          {route.name === 'show' && <SeriesDetail key={`${pid}:${route.id}`} id={route.id} />}
          <Suspense fallback={<div className="view"><Spinner /></div>}>
            {route.name === 'settings' && <Settings />}
            {route.name === 'guide' && <Guide />}
          </Suspense>
        </main>

        <ReminderToast />
        {!online && !playing && (
          <p className="offline-pill" role="status">
            Sin conexión a internet
          </p>
        )}

        {playing && (
          <ErrorBoundary onClose={closePlayer}>
            <Suspense fallback={<div className="player"><div className="player-spinner" /></div>}>
              <Player
                key={`${playing.kind}:${playing.id}:${playing.catchup?.start ?? ''}`}
                req={playing}
                onClose={closePlayer}
                onNext={setPlaying}
              />
            </Suspense>
          </ErrorBoundary>
        )}
      </div>
    </Ctx.Provider>
  )
}
