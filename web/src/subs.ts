// Subtítulos de texto de un .mkv. El fichero los trae de todos los idiomas a la
// vez y el navegador guarda cada línea para siempre: en una película larga con
// muchas pistas se acumulan decenas de miles. Aquí solo llegan al navegador los
// del idioma elegido, y se olvidan los que quedan lejos de donde se está viendo
// (si se vuelve atrás, ese trozo se descarga de nuevo con sus subtítulos).

interface Line {
  s: number
  e: number
  text: string
}

const BEHIND = 90
const AHEAD = 400

export class SubTracks {
  private dom = new Map<number, TextTrack>()
  private lines = new Map<number, Map<number, Line>>()
  private selected = ''
  private prunedAt = 0
  private video: HTMLVideoElement

  constructor(video: HTMLVideoElement) {
    this.video = video
  }

  get count() {
    return this.dom.size
  }

  register(n: number, label: string, lang: string) {
    if (this.dom.has(n)) return
    const tt = this.video.addTextTrack('subtitles', label, lang)
    tt.mode = 'hidden'
    this.dom.set(n, tt)
    this.lines.set(n, new Map())
  }

  /** Muestra una pista ('' = ninguna). */
  show(id: string) {
    const changed = id !== this.selected
    this.selected = id
    for (const [n, tt] of this.dom) {
      const on = String(n) === id
      if (changed) {
        tt.mode = 'hidden' // (con la pista desactivada no se pueden leer sus líneas)
        for (const c of [...(tt.cues ?? [])]) tt.removeCue(c)
        if (on) for (const l of this.lines.get(n)!.values()) this.put(tt, l)
      }
      tt.mode = on ? 'showing' : 'disabled'
    }
  }

  add(n: number, s: number, e: number, text: string) {
    const list = this.lines.get(n)
    const key = Math.round(s * 1000)
    if (!list || list.has(key)) return
    const line = { s, e, text }
    list.set(key, line)
    if (String(n) === this.selected) this.put(this.dom.get(n)!, line)
    if (Date.now() - this.prunedAt > 20000) this.prune()
  }

  private put(tt: TextTrack, l: Line) {
    try {
      tt.addCue(new VTTCue(l.s, l.e, l.text))
    } catch {
      /* línea no válida */
    }
  }

  private prune() {
    this.prunedAt = Date.now()
    const t = this.video.currentTime
    const far = (s: number, e: number) => e < t - BEHIND || s > t + AHEAD
    for (const [n, list] of this.lines) {
      for (const [k, l] of list) if (far(l.s, l.e)) list.delete(k)
      if (String(n) !== this.selected) continue
      const tt = this.dom.get(n)!
      for (const c of [...(tt.cues ?? [])]) if (far(c.startTime, c.endTime)) tt.removeCue(c)
    }
  }
}
