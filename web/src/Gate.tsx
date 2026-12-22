import { useEffect, useState } from 'react'
import App from './App'
import { setBackend } from './backend'
import { DirectBackend } from './backend/direct'
import { ServerBackend } from './backend/server'
import { ErrorBox, Spinner } from './components/Cards'
import { store, useStore } from './store'

type State =
  | { s: 'checking' }
  | { s: 'login'; base: string }
  | { s: 'ready'; key: string }
  | { s: 'offline'; base: string; message: string }

let direct: DirectBackend | null = null

/**
 * Decide de dónde salen los datos:
 *  1. Si en Ajustes hay un servidor CarlaTV configurado, se usa ese.
 *  2. Si la web la sirve el propio servidor Rust (mismo origen), se usa.
 *  3. Si no (GitHub Pages), modo directo contra el proveedor IPTV.
 */
export function Gate() {
  const server = useStore((s) => s.settings.server)
  const [state, setState] = useState<State>({ s: 'checking' })
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let off = false
    setState({ s: 'checking' })
    const goDirect = () => {
      direct ??= new DirectBackend()
      setBackend(direct)
      if (!off) setState({ s: 'ready', key: 'direct' })
    }
    const tryServer = async (base: string, explicit: boolean) => {
      try {
        const h = await ServerBackend.health(base, server.token)
        if (off) return
        if (h.auth_required && !h.authed) return setState({ s: 'login', base })
        setBackend(new ServerBackend(base, server.token, h.ffmpeg))
        setState({ s: 'ready', key: `server:${base}:${server.token ?? ''}` })
      } catch (e) {
        if (off) return
        if (explicit) setState({ s: 'offline', base, message: (e as Error).message })
        else goDirect()
      }
    }
    if (server.url) tryServer(server.url, true)
    else if (location.hostname.endsWith('.github.io')) goDirect() // aquí nunca hay servidor
    else tryServer('', false)
    return () => {
      off = true
    }
  }, [server.url, server.token, attempt])

  if (state.s === 'ready') return <App key={state.key} />

  return (
    <div className="splash">
      <div className="logo">
        Carla<span>TV</span>
      </div>
      {state.s === 'checking' && <Spinner />}
      {state.s === 'offline' && (
        <>
          <ErrorBox
            message={`No hay conexión con el servidor CarlaTV (${state.base}): ${state.message}`}
            onRetry={() => setAttempt((a) => a + 1)}
          />
          <button className="btn ghost" onClick={() => store.setSettings({ server: { url: '', token: null } })}>
            Usar sin servidor (modo directo)
          </button>
        </>
      )}
      {state.s === 'login' && (
        <form
          className="login"
          onSubmit={async (e) => {
            e.preventDefault()
            setBusy(true)
            setError(null)
            try {
              const token = await ServerBackend.login(state.base, password)
              store.setSettings({ server: { url: server.url, token } })
              setAttempt((a) => a + 1)
            } catch (err) {
              setError((err as Error).message)
            } finally {
              setBusy(false)
            }
          }}
        >
          <p className="muted center">Contraseña del servidor CarlaTV</p>
          <input
            type="password"
            placeholder="Contraseña de acceso"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoFocus
          />
          {error && <p className="form-error">{error}</p>}
          <button className="btn primary wide big" disabled={!password || busy}>
            Entrar
          </button>
          {server.url && (
            <button type="button" className="btn ghost wide" onClick={() => store.setSettings({ server: { url: '', token: null } })}>
              Usar sin servidor
            </button>
          )}
        </form>
      )}
    </div>
  )
}
