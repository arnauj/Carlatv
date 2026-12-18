// Modo tele: la app se maneja con las flechas, OK y Atrás de un mando
// (Samsung Tizen, LG webOS…). Mueve el foco al elemento más cercano en la
// dirección pulsada, lo deja a la vista y traduce «Atrás» al historial.

const ua = navigator.userAgent
const params = new URLSearchParams(location.search)
if (params.has('tv')) {
  try {
    localStorage.setItem('carlatv:tvmode', params.get('tv') === '0' ? '0' : '1')
  } catch {
    /* sin almacenamiento */
  }
}
const saved = (() => {
  try {
    return localStorage.getItem('carlatv:tvmode')
  } catch {
    return null
  }
})()

export const isTv = saved === '1' || (saved !== '0' && /Tizen|SMART-TV|Web0S|NetCast|HbbTV/i.test(ua))

/** Teclas del mando (keyCode): las de Tizen y webOS, más las del teclado. */
export const KEY = {
  back: [10009, 461],
  playPause: [10252, 179],
  play: [415],
  pause: [19],
  stop: [413, 178],
  ff: [417, 228],
  rew: [412, 227],
  chUp: [427, 33],
  chDown: [428, 34],
  red: [403],
}
export const isKey = (e: KeyboardEvent, k: number[]) => k.includes(e.keyCode)

const FOCUSABLE = 'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
const CARD = '.poster-card, .rank-card, .channel-card, .channel-strip, .ch-row, .ep-row, .quick button, .btn.primary'
const OVERLAY = '.sheet, .track-menu, .ch-panel, [role="dialog"]'

function visible(el: Element): boolean {
  const r = el.getBoundingClientRect()
  if (r.width < 2 || r.height < 2) return false
  const s = getComputedStyle(el)
  return s.visibility !== 'hidden' && s.display !== 'none'
}

/** Zona en la que se mueve el foco: el diálogo abierto, el reproductor o la página. */
function scope(): Element {
  const overlays = [...document.querySelectorAll(OVERLAY)].filter(visible)
  if (overlays.length) return overlays[overlays.length - 1]
  return document.querySelector('.player') ?? document.body
}

function candidates(root: Element): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(visible)
}

function focusEl(el: HTMLElement) {
  el.focus({ preventScroll: true })
  el.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  last.set(region(el), el)
}

/** Último elemento enfocado en cada zona, para volver a él al regresar. */
const last = new Map<string, HTMLElement>()
const region = (el: Element) =>
  el.closest(OVERLAY) ? 'overlay' : el.closest('.tabbar') ? 'tabbar' : el.closest('.player') ? 'player' : location.hash || '#/'

type Dir = 'left' | 'right' | 'up' | 'down'

function best(from: DOMRect, list: HTMLElement[], dir: Dir): HTMLElement | null {
  const cx = from.left + from.width / 2
  const cy = from.top + from.height / 2
  let pick: HTMLElement | null = null
  let score = Infinity
  for (const el of list) {
    const r = el.getBoundingClientRect()
    const ex = r.left + r.width / 2
    const ey = r.top + r.height / 2
    let main: number
    let cross: number
    if (dir === 'right' || dir === 'left') {
      const ahead = dir === 'right' ? r.left >= from.right - 4 || ex > cx + from.width / 2 : r.right <= from.left + 4 || ex < cx - from.width / 2
      if (!ahead) continue
      main = dir === 'right' ? Math.max(0, r.left - from.right) : Math.max(0, from.left - r.right)
      // en la misma fila (se solapan en vertical) no hay desvío
      cross = r.bottom > from.top && r.top < from.bottom ? 0 : Math.abs(ey - cy)
      main += cross * 4
    } else {
      const ahead = dir === 'down' ? r.top >= from.bottom - 4 || ey > cy + from.height / 2 : r.bottom <= from.top + 4 || ey < cy - from.height / 2
      if (!ahead) continue
      main = dir === 'down' ? Math.max(0, r.top - from.bottom) : Math.max(0, from.top - r.bottom)
      // si está justo encima/debajo (se solapan) apenas cuenta el desvío
      cross = r.right > from.left && r.left < from.right ? Math.abs(ex - cx) * 0.1 : Math.abs(ex - cx) * 2
      main += cross
    }
    if (main < score) {
      score = main
      pick = el
    }
  }
  return pick
}

/** Primer elemento razonable de la pantalla: el recordado, o el primero visible del contenido. */
function firstIn(root: Element): HTMLElement | null {
  const remembered = last.get(root.classList.contains('player') ? 'player' : location.hash || '#/')
  if (remembered && remembered.isConnected && visible(remembered) && root.contains(remembered)) return remembered
  const main = root === document.body ? (document.querySelector('main.content') ?? root) : root
  const list = candidates(main)
  const auto = list.find((el) => el.matches('[data-tv-focus]'))
  if (auto) return auto
  const inView = list.filter((el) => {
    const r = el.getBoundingClientRect()
    return r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth
  })
  // mejor una carátula o un canal que un icono de la cabecera
  const card = inView.find((el) => el.matches(CARD))
  return card ?? inView.find((el) => !el.matches('.icon-btn')) ?? inView[0] ?? list[0] ?? candidates(root)[0] ?? null
}

function move(dir: Dir): boolean {
  const root = scope()
  const cur = document.activeElement as HTMLElement | null
  const valid = cur && cur !== document.body && root.contains(cur) && visible(cur)
  if (!valid) {
    const f = firstIn(root)
    if (f) focusEl(f)
    return !!f
  }
  const list = candidates(root).filter((el) => el !== cur)
  // de la barra lateral al contenido: volver a donde estábamos
  if (dir === 'right' && cur.closest('.tabbar')) {
    const back = last.get(location.hash || '#/')
    const to = back && back.isConnected && visible(back) && !back.closest('.tabbar') ? back : firstIn(document.body)
    if (to && !to.closest('.tabbar')) {
      focusEl(to)
      return true
    }
  }
  const inBar = !!cur.closest('.tabbar')
  // arriba/abajo no saltan entre la barra lateral y el contenido
  const cr = cur.getBoundingClientRect()
  const sameRow = (el: HTMLElement) => {
    const r = el.getBoundingClientRect()
    return r.bottom > cr.top + 4 && r.top < cr.bottom - 4
  }
  const pool =
    dir === 'up' || dir === 'down'
      ? list.filter((el) => !!el.closest('.tabbar') === inBar)
      : inBar
        ? list.filter((el) => !el.closest('.tabbar'))
        : // izquierda/derecha: en la misma fila (o salir a la barra lateral)
          list.filter((el) => sameRow(el) || (dir === 'left' && el.closest('.tabbar')))
  let next = best(cur.getBoundingClientRect(), pool, dir)
  // al entrar en la barra lateral, a la sección activa (o a la última usada)
  if (next && !inBar && next.closest('.tabbar')) {
    const prev = last.get('tabbar')
    next = (prev && prev.isConnected && visible(prev) ? prev : null) ?? document.querySelector<HTMLElement>('.tabbar .on') ?? next
  }
  if (next) focusEl(next)
  return !!next
}

/** Atrás: cierra lo que esté abierto; si no, vuelve en el historial. */
function goBack() {
  const a = document.activeElement as HTMLElement | null
  if (a && /^(INPUT|TEXTAREA)$/.test(a.tagName)) {
    a.blur()
    return
  }
  const backdrops = [...document.querySelectorAll<HTMLElement>('.sheet-backdrop, .track-backdrop')].filter(visible)
  if (backdrops.length) {
    backdrops[backdrops.length - 1].click()
    // el foco vuelve a lo que abrió el panel
    setTimeout(() => {
      const f = firstIn(scope())
      if (f) focusEl(f)
    }, 80)
    return
  }
  history.back()
}

function onKey(e: KeyboardEvent) {
  if (isKey(e, KEY.back) || e.key === 'GoBack' || e.key === 'BrowserBack' || e.key === 'XF86Back') {
    e.preventDefault()
    e.stopPropagation()
    return goBack()
  }
  // OK con los controles del reproductor ocultos: pausa/sigue (no pulsa el botón escondido)
  if (e.key === 'Enter') {
    const player = document.querySelector('.player')
    const a = document.activeElement as HTMLElement | null
    // (o el botón de la pantalla de detrás, que sigue con el foco al abrir el vídeo)
    if (player && a && a !== document.body && !document.querySelector(OVERLAY)) {
      if (!player.contains(a) || !player.classList.contains('show-controls')) {
        e.preventDefault()
        a.blur()
      }
    }
    return
  }
  const dir: Dir | null =
    e.key === 'ArrowLeft' ? 'left' : e.key === 'ArrowRight' ? 'right' : e.key === 'ArrowUp' ? 'up' : e.key === 'ArrowDown' ? 'down' : null
  if (!dir) return
  const a = document.activeElement as HTMLElement | null
  // dentro de un campo de texto, izquierda/derecha mueven el cursor
  if (a && /^(INPUT|TEXTAREA)$/.test(a.tagName) && (dir === 'left' || dir === 'right')) return
  if (a?.tagName === 'SELECT') return

  // reproductor: con los controles ocultos, las flechas son del reproductor
  // (saltar); arriba/abajo muestran los controles
  const player = document.querySelector<HTMLElement>('.player')
  if (player && !document.querySelector(OVERLAY)) {
    const hidden = !player.classList.contains('show-controls')
    const inside = a && a !== document.body && player.contains(a)
    if (hidden || !inside) {
      if (inside) a.blur()
      if (dir === 'left' || dir === 'right') return
      e.preventDefault()
      e.stopPropagation()
      player.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }))
      requestAnimationFrame(() => {
        const main = player.querySelector<HTMLElement>('[data-tv-focus]') ?? candidates(player)[0]
        if (main) focusEl(main)
      })
      return
    }
    player.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }))
  }

  if (move(dir)) {
    e.preventDefault()
    e.stopPropagation()
  }
}

export function initTv() {
  if (!isTv) return
  document.documentElement.classList.add('tv')
  window.addEventListener('keydown', onKey, true)
  // al cambiar de pantalla, el foco pasa al contenido nuevo (o a donde estaba)
  window.addEventListener('hashchange', () => {
    setTimeout(() => {
      const a = document.activeElement as HTMLElement | null
      if (a && a !== document.body && visible(a) && (a.closest('.tabbar') || a.closest(OVERLAY))) return
      const f = firstIn(scope())
      if (f) focusEl(f)
    }, 120)
  })
  // primera pantalla
  const start = () => {
    if (document.activeElement && document.activeElement !== document.body) return
    const f = firstIn(scope())
    if (f) focusEl(f)
  }
  setTimeout(start, 600)
  setTimeout(start, 2500)
}
