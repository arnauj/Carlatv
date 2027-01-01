// Registro de los últimos cortes, para saber por qué se ha parado un vídeo
// (Ajustes → Cortes recientes). Se queda en el dispositivo; sin direcciones ni claves.

const KEY = 'carlatv:cuts'
const MAX = 40

export interface Cut {
  at: number
  title: string
  /** segundo del vídeo */
  pos: number
  why: string
}

export function cuts(): Cut[] {
  try {
    const l = JSON.parse(localStorage.getItem(KEY) ?? '[]')
    return Array.isArray(l) ? l : []
  } catch {
    return []
  }
}

// Tras un cierre del sistema, los .mkv se ven a través del hosting (si está
// disponible): así el vídeo no pasa por la memoria de la página.
const KILLED = 'carlatv:killed'
export function markKilled() {
  try {
    localStorage.setItem(KILLED, '1')
  } catch {
    /* nada */
  }
}
export function wasKilled(): boolean {
  try {
    return !!localStorage.getItem(KILLED) || cuts().some((c) => c.why.startsWith('El sistema cerró'))
  } catch {
    return false
  }
}

export function logCut(title: string, pos: number, why: string, at = Date.now()) {
  try {
    localStorage.setItem(KEY, JSON.stringify([{ at, title, pos: Math.round(pos), why }, ...cuts()].slice(0, MAX)))
  } catch {
    /* sin espacio */
  }
}

export function clearCuts() {
  try {
    if (wasKilled()) markKilled() // borrar la lista no cambia cómo se reproduce
    localStorage.removeItem(KEY)
  } catch {
    /* nada */
  }
}
