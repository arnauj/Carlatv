import { checkExit, countryName, flag, HOME_COUNTRY, type Exit } from '../vpn'
import { useEffect, useState } from 'react'
import { api, type Account } from '../api'
import { ServerBackend } from '../backend/server'
import { Icon } from '../components/Icon'
import { useApp } from '../ctx'
import { back, go } from '../router'
import { store, useStore, type Playlist } from '../store'
import { appVersion, checkUpdate, forceReload } from '../update'
import relayCode from '../relay/worker.js?raw'

const LANGS = ['', 'ES', 'EN', 'FR', 'IT', 'DE', 'PT', 'AR', 'LAT']

export function Settings() {
  const { pid, ffmpeg } = useApp()
  const playlists = useStore((s) => s.playlists)
  const active = useStore((s) => s.active)
  const settings = useStore((s) => s.settings)
  const [account, setAccount] = useState<Account | null>(null)

  useEffect(() => {
    api.account(pid).then(setAccount).catch(() => setAccount(null))
  }, [pid])

  return (
    <div className="view">
      <header className="page-head with-back">
        <button className="icon-btn glass" onClick={back} aria-label="Atrás">
          <Icon name="back" />
        </button>
        <h1>Ajustes</h1>
      </header>

      <section className="card">
        <h2>Listas</h2>
        {playlists.map((p) => (
          <div key={p.localId} className={`list-row ${p.localId === active ? 'on' : ''}`}>
            <button className="list-main" onClick={() => store.setActive(p.localId)}>
              <span className="pl-icon">
                <Icon name="tv" />
              </span>
              <span>
                <strong>{p.name}</strong>
                <span className="muted small block">{p.url}</span>
              </span>
              {p.localId === active && <Icon name="check" className="accent-text" />}
            </button>
            <button className="icon-btn" onClick={() => go({ name: 'playlist', id: p.localId })} aria-label="Editar">
              <Icon name="settings" size={18} />
            </button>
          </div>
        ))}
        <button className="btn ghost wide" onClick={() => go({ name: 'playlist' })}>
          <Icon name="plus" size={18} /> Añadir lista
        </button>
        {account && (
          <p className="muted small">
            Cuenta: {account.status ?? '—'}
            {account.exp_date ? ` · caduca el ${new Date(account.exp_date * 1000).toLocaleDateString('es')}` : ''}
            {account.max_connections ? ` · ${account.max_connections} conexión(es) simultánea(s)` : ''}
          </p>
        )}
      </section>

      <section className="card">
        <h2>Idioma del contenido</h2>
        <p className="muted small">
          Muestra solo las categorías que empiezan por este prefijo (por ejemplo «ES - Películas», «ES| Deportes»).
        </p>
        <div className="chips wrap">
          {LANGS.map((l) => (
            <button key={l || 'all'} className={`chip ${settings.lang === l ? 'on' : ''}`} onClick={() => store.setSettings({ lang: l })}>
              {l || 'Todos'}
            </button>
          ))}
          <input
            className="chip-input"
            placeholder="Otro…"
            maxLength={6}
            value={LANGS.includes(settings.lang) ? '' : settings.lang}
            onChange={(e) => store.setSettings({ lang: e.target.value.toUpperCase().trim() })}
          />
        </div>
      </section>

      <ServerSection />

      <section className="card">
        <h2>Reproducción</h2>
        <label className="toggle">
          <span>
            <strong>Siguiente episodio automático</strong>
            <span className="muted small block">Al acabar un episodio, empieza el siguiente tras una cuenta atrás de 10 s.</span>
          </span>
          <input type="checkbox" checked={settings.autoNext} onChange={(e) => store.setSettings({ autoNext: e.target.checked })} />
        </label>
        <label className="toggle">
          <span>
            <strong>Modo compatible siempre</strong>
            <span className="muted small block">
              Re-empaqueta el vídeo en el servidor con ffmpeg. Úsalo si las películas no se ven en tu dispositivo.
              {!ffmpeg && ' (necesita un servidor CarlaTV con ffmpeg)'}
            </span>
          </span>
          <input
            type="checkbox"
            checked={settings.forceCompat}
            disabled={!ffmpeg}
            onChange={(e) => store.setSettings({ forceCompat: e.target.checked })}
          />
        </label>
      </section>

<CatalogSection pid={pid} />

      {api.mode === 'direct' && <RelaySection />}

      <VpnSection />

      <AppSection />

      <p className="muted small center pad">CarlaTV · versión {appVersion}</p>
    </div>
  )
}

type CatKind = 'live' | 'movie' | 'series'
const CAT_LABEL: Record<CatKind, string> = { live: 'TV en vivo', movie: 'Películas', series: 'Series' }
type CatState = { s: 'idle' } | { s: 'wait' } | { s: 'loading'; since: number } | { s: 'done'; total: number } | { s: 'error'; msg: string }

function CatalogSection({ pid }: { pid: string }) {
  const [st, setSt] = useState<Record<CatKind, CatState>>({ live: { s: 'idle' }, movie: { s: 'idle' }, series: { s: 'idle' } })
  const [, tick] = useState(0)
  const busy = Object.values(st).some((x) => x.s === 'loading' || x.s === 'wait')
  const set = (k: CatKind, v: CatState) => setSt((o) => ({ ...o, [k]: v }))

  // segundos transcurridos mientras descarga
  useEffect(() => {
    if (!busy) return
    const t = setInterval(() => tick((n) => n + 1), 1000)
    return () => clearInterval(t)
  }, [busy])

  const run = async (kinds: CatKind[]) => {
    kinds.forEach((k) => set(k, { s: 'wait' }))
    // de una en una: el proveedor solo admite una conexión
    for (const k of kinds) {
      set(k, { s: 'loading', since: Date.now() })
      try {
        const r = await api.categories(pid, k, true)
        set(k, { s: 'done', total: r.total })
      } catch (e) {
        set(k, { s: 'error', msg: (e as Error).message || 'Error' })
      }
    }
  }

  const status = (k: CatKind) => {
    const x = st[k]
    if (x.s === 'wait') return <span className="muted">En cola…</span>
    if (x.s === 'loading')
      return (
        <span className="cat-loading">
          <span className="btn-spinner" /> Descargando… {Math.round((Date.now() - x.since) / 1000)} s
        </span>
      )
    if (x.s === 'done') return <span className="cat-ok">✓ {x.total.toLocaleString('es-ES')} {x.total === 1 ? 'título' : 'títulos'}</span>
    if (x.s === 'error') return <span className="cat-err">{x.msg}</span>
    return null
  }

  return (
    <section className="card">
      <h2>Catálogo</h2>
      <div className="cat-rows">
        {(Object.keys(CAT_LABEL) as CatKind[]).map((k) => (
          <div className="cat-row" key={k}>
            <div className="cat-name">
              <strong>{CAT_LABEL[k]}</strong>
              {status(k)}
            </div>
            <button className="btn small ghost" disabled={busy} onClick={() => run([k])} aria-label={`Actualizar ${CAT_LABEL[k]}`}>
              <Icon name="refresh" size={16} /> Actualizar
            </button>
          </div>
        ))}
      </div>
      <button className="btn ghost wide" disabled={busy} onClick={() => run(['live', 'movie', 'series'])}>
        {busy ? <span className="btn-spinner" /> : <Icon name="refresh" size={18} />} {busy ? 'Actualizando…' : 'Actualizar todo'}
      </button>
      <p className="muted small">
        {api.mode === 'direct'
          ? 'Se actualiza solo cada 6 horas. Las películas son la lista más grande y pueden tardar hasta un minuto.'
          : 'El servidor lo actualiza automáticamente cada 6 horas.'}
      </p>
    </section>
  )
}

function ServerSection() {
  const server = useStore((s) => s.settings.server)
  const [url, setUrl] = useState(server.url)
  const [msg, setMsg] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const connect = async () => {
    const base = url.trim().replace(/\/+$/, '')
    if (!/^https?:\/\//.test(base)) return setMsg('La URL debe empezar por https://')
    setBusy(true)
    setMsg(null)
    try {
      await ServerBackend.health(base, null)
      store.setSettings({ server: { url: base, token: null } })
    } catch (e) {
      setMsg(`No responde como servidor CarlaTV: ${(e as Error).message}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="card">
      <h2>Servidor CarlaTV (opcional)</h2>
      <p className="muted small">
        {api.mode === 'direct'
          ? 'Ahora mismo la app habla directamente con tu proveedor IPTV, sin servidor. '
          : `Conectado a ${server.url || 'este mismo servidor'}. `}
        El servidor en Rust (en tu casa, por ejemplo con Tailscale) añade el modo compatible para ver .mkv en
        iPhone y evita bloqueos de contenido mixto.
      </p>
      {server.url ? (
        <button
          className="btn ghost wide"
          onClick={() => store.setSettings({ server: { url: '', token: null } })}
        >
          Desconectar y usar modo directo
        </button>
      ) : (
        <>
          <div className="search-field">
            <input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://mi-servidor.tailnet.ts.net"
              inputMode="url"
              autoCapitalize="off"
              autoCorrect="off"
            />
          </div>
          <button className="btn ghost wide" onClick={connect} disabled={!url.trim() || busy}>
            {busy ? 'Comprobando…' : 'Conectar'}
          </button>
        </>
      )}
      {msg && <p className="form-error">{msg}</p>}
    </section>
  )
}

export function PlaylistForm({ id, first }: { id?: string; first?: boolean }) {
  const existing = useStore((s) => s.playlists.find((p) => p.localId === id))
  const [name, setName] = useState(existing?.name ?? '')
  const [url, setUrl] = useState(existing?.url ?? '')
  const [username, setUsername] = useState(existing?.username ?? '')
  const [password, setPassword] = useState(existing?.password ?? '')
  const [showPass, setShowPass] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const valid = url.trim() && username.trim() && password.trim()

  const save = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!valid) return
    setSaving(true)
    setError(null)
    try {
      const r = await api.register({ url, username, password })
      let fallback = 'Mi lista'
      try {
        fallback = new URL(/^https?:\/\//.test(url.trim()) ? url.trim() : `http://${url.trim()}`).hostname
      } catch {
        /* nombre por defecto */
      }
      const p: Playlist = {
        localId: existing?.localId ?? crypto.randomUUID?.() ?? String(Date.now()),
        name: name.trim() || fallback,
        icon: existing?.icon ?? 'tv',
        url: url.trim(),
        username: username.trim(),
        password: password.trim(),
        serverId: r.id,
      }
      store.savePlaylist(p)
      go({ name: 'home' })
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className={`view onboard ${first ? 'is-first' : ''}`}>
      <div className="login-glow" aria-hidden="true" />
      <form className="login-form" onSubmit={save}>
        {first ? (
          <header className="login-hero">
            <img className="login-logo" src={`${import.meta.env.BASE_URL}favicon.svg`} alt="" />
            <h1>CarlaTV</h1>
            <p>Tu TV en directo, películas y series en un solo sitio.</p>
            <div className="login-chips">
              <span>
                <Icon name="tv" size={16} /> TV en vivo
              </span>
              <span>
                <Icon name="film" size={16} /> Películas
              </span>
              <span>
                <Icon name="layers" size={16} /> Series
              </span>
            </div>
          </header>
        ) : (
          <header className="page-head with-back">
            <button type="button" className="icon-btn glass" onClick={back} aria-label="Atrás">
              <Icon name="back" />
            </button>
            <h1>{existing ? 'Editar lista' : 'Nueva lista'}</h1>
          </header>
        )}

        <section className="login-card">
          {first && <h2>Conecta tu lista</h2>}
          <p className="muted small">Los datos de acceso Xtream Codes que te dio tu proveedor.</p>

          <label className="login-field">
            <Icon name="link" size={20} />
            <input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="URL del servidor (http://…)"
              aria-label="Servidor"
              inputMode="url"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
            />
          </label>
          <label className="login-field">
            <Icon name="user" size={20} />
            <input
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="Usuario"
              aria-label="Usuario"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              autoComplete="username"
            />
          </label>
          <label className="login-field">
            <Icon name="lock" size={20} />
            <input
              type={showPass ? 'text' : 'password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Contraseña"
              aria-label="Contraseña"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              autoComplete="current-password"
            />
            <button
              type="button"
              className="login-eye"
              onClick={() => setShowPass((v) => !v)}
              aria-label={showPass ? 'Ocultar contraseña' : 'Mostrar contraseña'}
            >
              <Icon name={showPass ? 'eye-off' : 'eye'} size={20} />
            </button>
          </label>
          <label className="login-field">
            <Icon name="tag" size={20} />
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Nombre de la lista (opcional)" aria-label="Nombre" />
          </label>

          {error && <p className="login-error">{error}</p>}

          <button className="btn primary wide big" disabled={!valid || saving}>
            {saving ? (
              <>
                <span className="btn-spinner" /> Conectando…
              </>
            ) : (
              <>
                {first ? 'Empezar' : 'Guardar'} <Icon name="arrow" size={20} />
              </>
            )}
          </button>
        </section>

        <p className="login-note muted small">
          <Icon name="shield" size={16} /> Tus datos se guardan solo en este dispositivo.
        </p>

        {existing && (
          <button
            type="button"
            className="btn danger wide"
            onClick={() => {
              if (!confirm(`¿Eliminar la lista «${existing.name}»?`)) return
              store.removePlaylist(existing.localId)
              go({ name: 'home' })
            }}
          >
            <Icon name="trash" size={18} /> Eliminar lista
          </button>
        )}
      </form>
    </div>
  )
}

const VPNS = [
  {
    name: 'Proton VPN',
    note: 'Gratis sin límite de datos y sin anuncios. Elige sola el servidor entre sus países gratuitos; con «Cambiar ubicación» pasas a otro.',
    url: 'https://protonvpn.com/download',
  },
  {
    name: 'Windscribe',
    note: 'Permite elegir país en el plan gratuito, pero solo 10 GB al mes: da para la TV en vivo un rato, no para películas.',
    url: 'https://windscribe.com/download',
  },
]

function VpnSection() {
  const vpnWarn = useStore((s) => s.settings.vpnWarn)
  const [exit, setExit] = useState<Exit | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const check = (force: boolean) => {
    setBusy(true)
    setErr(null)
    checkExit(force)
      .then(setExit, (e) => setErr(e.message))
      .finally(() => setBusy(false))
  }
  useEffect(() => check(false), [])
  const home = exit?.country === HOME_COUNTRY
  return (
    <section className="card">
      <h2>VPN</h2>
      <div className={`vpn-status ${exit ? (home ? 'off' : 'on') : ''}`}>
        <span className="vpn-flag">{exit ? flag(exit.country) : '…'}</span>
        <span>
          <strong>
            {busy ? 'Comprobando…' : err ? 'No se pudo comprobar' : exit ? (home ? 'Sin VPN' : `VPN activa · ${countryName(exit.country)}`) : ''}
          </strong>
          <span className="muted small block">
            {err ?? (exit ? `Tu conexión sale por ${countryName(exit.country)} (${exit.ip})` : ' ')}
          </span>
        </span>
        <button className="btn small" onClick={() => check(true)} disabled={busy}>
          <Icon name="refresh" size={16} /> Comprobar
        </button>
      </div>
      <p className="muted small">
        Una app web no puede activar la VPN por sí misma: actívala en la app VPN del móvil y pulsa «Comprobar». Afecta a
        todo el móvil, incluida CarlaTV.
      </p>
      <label className="toggle">
        <span>
          <strong>Avisar si no hay VPN</strong>
          <span className="muted small block">Al reproducir, muestra un aviso si la conexión sale por España.</span>
        </span>
        <input type="checkbox" checked={vpnWarn} onChange={(e) => store.setSettings({ vpnWarn: e.target.checked })} />
      </label>
      <div className="vpn-list">
        {VPNS.map((v) => (
          <a key={v.name} className="vpn-item" href={v.url} target="_blank" rel="noreferrer">
            <span>
              <strong>{v.name}</strong>
              <span className="muted small block">{v.note}</span>
            </span>
            <Icon name="external" size={18} />
          </a>
        ))}
      </div>
    </section>
  )
}

function AppSection() {
  const [msg, setMsg] = useState<string | null>(null)
  return (
    <section className="card">
      <h2>Aplicación</h2>
      <button
        className="btn ghost wide"
        onClick={async () => {
          setMsg('Buscando…')
          try {
            setMsg((await checkUpdate()) ? 'Instalando la versión nueva…' : 'Ya tienes la última versión.')
          } catch {
            setMsg('No se pudo comprobar. ¿Hay conexión?')
          }
        }}
      >
        <Icon name="refresh" size={18} /> Buscar actualización
      </button>
      <button className="btn ghost wide" onClick={forceReload}>
        Forzar recarga de la app
      </button>
      <p className="muted small">
        {msg ?? `Versión ${appVersion}. «Forzar recarga» descarga la app de nuevo; tus listas y ajustes se conservan.`}
      </p>
    </section>
  )
}

function newKey() {
  const b = crypto.getRandomValues(new Uint8Array(18))
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
}

function RelaySection() {
  const relay = useStore((s) => s.settings.relay)
  const [key] = useState(() => relay.key || newKey())
  const [url, setUrl] = useState(relay.url)
  const [msg, setMsg] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [showCode, setShowCode] = useState(false)
  const code = relayCode.replace('__CARLATV_KEY__', key)

  const copy = async () => {
    // guardamos la clave ya: si sales de Ajustes, el código copiado sigue valiendo
    if (relay.key !== key) store.setSettings({ relay: { url: '', key } })
    try {
      await navigator.clipboard.writeText(code)
      setMsg('Código copiado. Pégalo en Cloudflare (paso 2).')
    } catch {
      setShowCode(true)
      setMsg('No se pudo copiar: selecciona el código de abajo y cópialo a mano.')
    }
  }

  const save = async () => {
    const base = url.trim().replace(/\/+$/, '')
    if (!/^https:\/\//.test(base)) return setMsg('La dirección debe empezar por https://')
    setBusy(true)
    setMsg(null)
    try {
      const r = await fetch(`${base}/health?k=${encodeURIComponent(key)}`)
      const t = await r.text()
      if (r.status === 403) throw new Error('la clave no coincide: copia el código otra vez y vuelve a desplegarlo')
      if (!t.startsWith('carlatv-relay')) throw new Error(`respuesta inesperada (${r.status})`)
      store.setSettings({ relay: { url: base, key } })
      setMsg('Relé activado. Los vídeos pasarán por él.')
    } catch (e) {
      setMsg(`No funciona: ${(e as Error).message}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="card">
      <h2>Relé de vídeo (gratis)</h2>
      {relay.url ? (
        <>
          <p className="muted small">Activo: {relay.url}</p>
          <button className="btn ghost wide" onClick={() => store.setSettings({ relay: { url: '', key: relay.key } })}>
            Desactivar relé
          </button>
        </>
      ) : (
        <>
          <p className="muted small">
            Si tu proveedor envía los vídeos desde un servidor http://, el iPhone no deja verlos aquí. Un relé en
            Cloudflare Workers (cuenta gratuita, 5 minutos) los pide por ti y los entrega por HTTPS.
          </p>
          <ol className="muted small steps">
            <li>Pulsa «Copiar código del relé».</li>
            <li>
              Entra en <a href="https://dash.cloudflare.com/" target="_blank" rel="noreferrer">dash.cloudflare.com</a> →
              Workers → Crear → «Hello World» → Desplegar → Editar código. Borra todo, pega el código y pulsa
              Desplegar.
            </li>
            <li>Copia la dirección del Worker (https://….workers.dev), pégala abajo y pulsa «Probar y guardar».</li>
          </ol>
          <button className="btn ghost wide" onClick={copy}>
            Copiar código del relé
          </button>
          {showCode && <textarea className="code-box" readOnly value={code} onFocus={(e) => e.currentTarget.select()} />}
          <div className="search-field">
            <input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://carlatv.tu-usuario.workers.dev"
              inputMode="url"
              autoCapitalize="off"
              autoCorrect="off"
            />
          </div>
          <button className="btn wide" disabled={busy || !url.trim()} onClick={save}>
            {busy ? 'Probando…' : 'Probar y guardar'}
          </button>
        </>
      )}
      {msg && <p className="muted small">{msg}</p>}
    </section>
  )
}
