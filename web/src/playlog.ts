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

export function logCut(title: string, pos: number, why: string, at = Date.now()) {
  try {
    localStorage.setItem(KEY, JSON.stringify([{ at, title, pos: Math.round(pos), why }, ...cuts()].slice(0, MAX)))
  } catch {
    /* sin espacio */
  }
}

export function clearCuts() {
  try {
    localStorage.removeItem(KEY)
  } catch {
    /* nada */
  }
}
