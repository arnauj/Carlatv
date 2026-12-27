import { createContext, useContext } from 'react'
import type { Account, Kind } from './api'
import type { Playlist, Progress } from './store'

export interface PlayRequest {
  kind: Kind
  id: number
  ext: string
  title: string
  subtitle?: string
  icon: string | null
  /** duración conocida (de la ficha), en segundos */
  duration?: number | null
  /** posición desde la que continuar */
  resume?: number
  /** se reabre solo tras recargarse la página a mitad */
  interrupted?: 'crash' | 'reload'
  series?: Progress['series']
  /** siguiente episodio, si lo hay */
  next?: PlayRequest
  /** TV en vivo: la lista desde la que se abrió (para cambiar de canal) */
  channels?: ChannelRef[]
  /** TV en vivo: días de programas anteriores del canal */
  archiveDays?: number
  /** programa ya emitido (se ve como un vídeo, con barra de tiempo) */
  catchup?: { start: number; end: number; title: string }
}

export interface ChannelRef {
  id: number
  name: string
  icon: string | null
  archive?: number
}

export interface AppCtx {
  /** cuenta del proveedor, si ya ha respondido */
  account?: Account | null
  pid: string
  playlist: Playlist
  ffmpeg: boolean
  play: (r: PlayRequest) => void
}

export const Ctx = createContext<AppCtx>(null as unknown as AppCtx)
export const useApp = () => useContext(Ctx)
