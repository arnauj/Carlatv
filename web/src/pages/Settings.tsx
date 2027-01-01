import { useEffect, useRef, useState } from 'react'
import { api, formatTime, type Account } from '../api'
import { parseM3uLink } from '../backend'
import { ServerBackend } from '../backend/server'
import { saveBackup } from '../backup'
import { Icon } from '../components/Icon'
import { useApp } from '../ctx'
import { back, go } from '../router'
import { getState, store, useActivePlaylist, useStore, type Playlist } from '../store'
import { appVersion, checkUpdate, forceReload } from '../update'
import relayCode from '../relay/worker.js?raw'
import { forgetTv, linkedTv, pairTv, tvLinkAvailable } from '../tvlink'
import { isTv } from '../tv'
import { clearCuts, cuts } from '../playlog'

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
            aria-label="Otro idioma"
            maxLength={6}
            value={LANGS.includes(settings.lang) ? '' : settings.lang}
            onChange={(e) => store.setSettings({ lang: e.target.value.toUpperCase().trim() })}
          />
        </div>
      </section>

      <ServerSection />

      <TvSection />

      <section className="card">
        <h2>Reproducción</h2>
        <label className="toggle">
          <span>
            <strong>Siguiente episodio automático</strong>
            <span className="muted small block">Al acabar un episodio, empieza el siguiente tras una cuenta atrás de 10 s.</span>
          </span>
          <input type="checkbox" checked={settings.autoNext} onChange={(e) => store.setSettings({ autoNext: e.target.checked })} />
        </label>
        {'ManagedMediaSource' in window && (
          <label className="toggle">
            <span>
              <strong>Vídeos .mkv</strong>
              <span className="muted small block">
                En automático, si el sistema ha cerrado la app viendo un vídeo, los siguientes pasan por el hosting: gasta mucha menos memoria aquí.
              </span>
            </span>
            <select
              className="mini-select"
              value={settings.mkvVia}
              onChange={(e) => store.setSettings({ mkvVia: e.target.value as 'auto' | 'local' | 'host' })}
            >
              <option value="auto">Automático</option>
              <option value="host">Por el hosting</option>
              <option value="local">En el iPhone</option>
            </select>
          </label>
        )}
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

      <CutsSection />

      <BackupSection />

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

  /** enlace M3U del proveedor: de él salen el servidor, el usuario y la contraseña */
  const fillFrom = (text: string) => {
    const c = parseM3uLink(text)
    if (!c) return false
    setUrl(c.url)
    setUsername(c.username)
    setPassword(c.password)
    return true
  }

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

        {first && isTv && (
          <section className="login-card">
            <h2>Desde el móvil</h2>
            <p className="muted small">Sin escribir nada con el mando: la tele muestra un código y el iPhone le pasa tu lista.</p>
            <button type="button" className="btn primary" data-tv-focus onClick={() => go({ name: 'receiver' })}>
              <Icon name="cast" size={20} /> Recibir la lista desde el móvil
            </button>
          </section>
        )}

        <section className="login-card">
          {first && <h2>{isTv ? 'O escríbela con el mando' : 'Conecta tu lista'}</h2>}
          <p className="muted small">Los datos de acceso Xtream Codes que te dio tu proveedor. Si te dio un enlace M3U, pégalo en el primer campo y se rellenan solos.</p>

          <label className="login-field">
            <Icon name="link" size={20} />
            <input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              onPaste={(e) => fillFrom(e.clipboardData.getData('text')) && e.preventDefault()}
              onBlur={() => fillFrom(url)}
              placeholder="URL del servidor o enlace M3U"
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

        {first && <RestoreButton />}

        {existing && (
          <button
            type="button"
            className="btn danger wide"
            onClick={() => {
              if (!confirm(`¿Eliminar la lista «${existing.name}»?`)) return
              if (existing.serverId) api.forget?.(existing.serverId)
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

/** Restaura una copia y recarga la app para que lo coja todo (servidor incluido). */
function RestoreButton() {
  const input = useRef<HTMLInputElement>(null)
  const [error, setError] = useState<string | null>(null)
  const restore = async (file: File | undefined) => {
    if (!file) return
    setError(null)
    try {
      const text = await file.text()
      if (getState().playlists.length && !confirm('Se sustituirán las listas, los favoritos, el progreso y los ajustes de este dispositivo por los de la copia. ¿Continuar?')) return
      store.importBackup(text)
      location.hash = '#/'
      setTimeout(() => location.reload(), 100)
    } catch (e) {
      setError((e as Error).message)
    }
  }
  return (
    <>
      <input
        ref={input}
        type="file"
        accept=".json,application/json"
        hidden
        onChange={(e) => {
          restore(e.target.files?.[0])
          e.target.value = ''
        }}
      />
      <button type="button" className="btn ghost wide" onClick={() => input.current?.click()}>
        Restaurar una copia
      </button>
      {error && <p className="form-error">{error}</p>}
    </>
  )
}

function BackupSection() {
  const [error, setError] = useState<string | null>(null)
  return (
    <section className="card">
      <h2>Copia de seguridad</h2>
      <p className="muted small">
        Un fichero con tus listas, favoritos, progreso y ajustes, para recuperarlos o llevarlos a otro dispositivo.{' '}
        <strong>Incluye el usuario y la contraseña de tus listas</strong>: no lo compartas.
      </p>
      <button
        className="btn ghost wide"
        onClick={() => {
          setError(null)
          // cerrar el menú de compartir no es un error
          saveBackup(getState()).catch((e: Error) => e.name !== 'AbortError' && setError(`No se pudo guardar: ${e.message}`))
        }}
      >
        Guardar una copia
      </button>
      <RestoreButton />
      {error && <p className="form-error">{error}</p>}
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

/** Por qué se han parado los últimos vídeos. */
function CutsSection() {
  const [list, setList] = useState(cuts)
  return (
    <section className="card">
      <h2>Cortes recientes</h2>
      <p className="muted small">Si un vídeo se corta a menudo, esto dice por qué. Se guarda solo en este dispositivo.</p>
      {list.map((c) => (
        <p key={`${c.at}:${c.pos}`} className="small">
          <strong>
            {new Date(c.at).toLocaleString('es-ES', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })} · {formatTime(c.pos)}
          </strong>{' '}
          {c.title}
          <br />
          <span className="muted">{c.why}</span>
        </p>
      ))}
      {list.length ? (
        <button
          className="btn small ghost"
          onClick={() => {
            clearCuts()
            setList([])
          }}
        >
          Borrar
        </button>
      ) : (
        <p className="small">Ningún corte registrado.</p>
      )}
    </section>
  )
}

/** Enviar a una tele con CarlaTV (Android TV, Google TV, Fire TV). */
function TvSection() {
  const [avail, setAvail] = useState<boolean | null>(null)
  const [tv, setTv] = useState(() => linkedTv())
  const playlist = useActivePlaylist()
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [pairMsg, setPairMsg] = useState<{ ok: boolean; text: string } | null>(null)
  useEffect(() => {
    tvLinkAvailable().then(setAvail)
  }, [])
  const pair = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!playlist) return
    setBusy(true)
    setPairMsg(null)
    try {
      const t = await pairTv(code, playlist)
      setTv(t)
      setCode('')
      setPairMsg({ ok: true, text: `Lista «${playlist.name}» enviada a la tele.` })
    } catch (x) {
      setPairMsg({ ok: false, text: (x as Error).message })
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="card">
      <h2>Televisor</h2>
      {avail === false ? (
        <p className="muted small">
          Para enviar a una tele Android abre CarlaTV desde <strong>http://carlatv.neleste.com</strong>: esta versión no tiene el enlace con la tele.
        </p>
      ) : (
        <>
          <p className="muted small">
            <strong>Pasar la lista a la tele</strong> (app CarlaTV de Samsung, Android TV…): escribe el código de 6 cifras que muestra la tele.
          </p>
          <form className="row-btns" onSubmit={pair}>
            <input
              className="tv-code-input"
              inputMode="numeric"
              autoComplete="off"
              maxLength={6}
              placeholder="000000"
              aria-label="Código de la tele"
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
            />
            <button className="btn small primary" disabled={busy || code.length !== 6 || !playlist}>
              {busy ? 'Enviando…' : 'Vincular'}
            </button>
          </form>
          {pairMsg && <p className={pairMsg.ok ? 'cat-ok small' : 'form-error'}>{pairMsg.text}</p>}
          <p className="muted small">
            Para ver en una tele Android TV, Google TV o Fire TV: abre en su navegador <strong>{location.host}/#/receptor</strong>. Saldrá un código; en el
            reproductor del móvil pulsa el botón de la tele y escríbelo. La tele recibe tu lista y el móvil hace de mando.
          </p>
          <p className="muted small">
            En otras Smart TV (Philips, Samsung, LG…) usa <strong>{location.host}/tv.html</strong>: usa el reproductor de la propia tele.
          </p>
          {tv ? (
            <div className="row-btns">
              <span>
                Vinculada: <strong>{tv.name}</strong> (código {tv.code})
              </span>
              <button
                className="btn small ghost"
                onClick={() => {
                  forgetTv()
                  setTv(null)
                }}
              >
                Olvidar
              </button>
            </div>
          ) : (
            <p className="muted small">Ninguna tele vinculada todavía.</p>
          )}
          <button className="btn ghost" onClick={() => go({ name: 'receiver' })}>
            <Icon name="tv" size={18} /> Usar este dispositivo como tele
          </button>
        </>
      )}
    </section>
  )
}
