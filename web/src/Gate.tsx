import { useEffect, useState } from 'react'
import { api } from './api'
import App from './App'
import { ErrorBox, Spinner } from './components/Cards'

/** Pide la contraseña de acceso si el servidor tiene APP_PASSWORD. */
export function Gate() {
  const [state, setState] = useState<'checking' | 'login' | 'ok' | 'offline'>('checking')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const check = () => {
    setState('checking')
    api
      .health()
      .then((h) => setState(h.auth_required && !h.authed ? 'login' : 'ok'))
      .catch(() => setState('offline'))
  }
  useEffect(check, [])

  if (state === 'ok') return <App />

  return (
    <div className="splash">
      <div className="logo">
        Carla<span>TV</span>
      </div>
      {state === 'checking' && <Spinner />}
      {state === 'offline' && <ErrorBox message="No hay conexión con el servidor CarlaTV" onRetry={check} />}
      {state === 'login' && (
        <form
          className="login"
          onSubmit={async (e) => {
            e.preventDefault()
            setBusy(true)
            setError(null)
            try {
              await api.login(password)
              check()
            } catch (err) {
              setError((err as Error).message)
            } finally {
              setBusy(false)
            }
          }}
        >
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
        </form>
      )}
    </div>
  )
}
