import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { api } from './api'
import { ErrorBox, Spinner } from './components/Cards'
import { Icon } from './components/Icon'
import { Ctx, type PlayRequest } from './ctx'
import { Browse } from './pages/Browse'
import { MovieDetail, SeriesDetail } from './pages/Detail'
import { Home } from './pages/Home'
import { Search } from './pages/Search'
import { Guide } from './pages/Guide'
import { Receiver } from './pages/Receiver'
import { ReminderToast } from './components/Reminders'
import { PlaylistForm, Settings } from './pages/Settings'
import { go, useRoute, type Route } from './router'
import { store, useActivePlaylist, useStore } from './store'
import { isTv } from './tv'

// el reproductor (con hls.js) se carga solo cuando hace falta
const Player = lazy(() => import('./components/Player').then((m) => ({ default: m.Player })))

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
  const [connError, setConnError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)

  // Registramos la lista activa en el servidor Rust (valida credenciales y
  // le permite precargar el catálogo).
  useEffect(() => {
    if (!playlist) return
    let off = false
    setPid(null)
    setConnError(null)
    api
      .register(playlist)
      .then((r) => {
        if (off) return
        setFfmpeg(api.canTranscode)
        if (r.id !== playlist.serverId) store.savePlaylist({ ...playlist, serverId: r.id })
        setPid(r.id)
      })
      .catch((e) => !off && setConnError(e.message))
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

  // pestañas que mantenemos montadas para conservar scroll y resultados
  const [mounted, setMounted] = useState<Set<TabName>>(new Set())
  useEffect(() => {
    if (isTab(route.name) && !mounted.has(route.name)) setMounted(new Set(mounted).add(route.name))
  }, [route.name, mounted])

  if (route.name === 'receiver') return <Receiver />
  if (!hasPlaylists || !playlist) return <PlaylistForm first />
  if (route.name === 'playlist') return <PlaylistForm id={route.id} />

  if (!pid) {
    return (
      <div className="splash">
        <div className="logo">
          Carla<span>TV</span>
        </div>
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
      </div>
    )
  }

  const tabActive = (n: TabName) => route.name === n

  return (
    <Ctx.Provider value={{ pid, playlist, ffmpeg, play }}>
      <div className="app">
        <nav className="tabbar">
          <div className="brand">
            Carla<span>TV</span>
          </div>
          {TABS.map((t) => (
            <button
              key={t.route.name}
              className={route.name === t.route.name ? 'on' : ''}
              onClick={() => go(t.route)}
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
          {route.name === 'movie' && <MovieDetail id={route.id} />}
          {route.name === 'show' && <SeriesDetail id={route.id} />}
          {route.name === 'settings' && <Settings />}
          {route.name === 'guide' && <Guide />}
        </main>

        <ReminderToast />

        {playing && (
          <Suspense fallback={<div className="player"><div className="player-spinner" /></div>}>
          <Player
            key={`${playing.kind}:${playing.id}:${playing.catchup?.start ?? ""}`}
            req={playing}
            onClose={closePlayer}
            onNext={(r) => setPlaying(r)}
          />
          </Suspense>
        )}
      </div>
    </Ctx.Provider>
  )
}
