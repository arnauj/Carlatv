import { createContext, useContext } from 'react'
import type { Kind } from './api'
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
  series?: Progress['series']
  /** siguiente episodio, si lo hay */
  next?: PlayRequest
  /** TV en vivo: la lista desde la que se abrió (para cambiar de canal) */
  channels?: ChannelRef[]
}

export interface ChannelRef {
  id: number
  name: string
  icon: string | null
}

export interface AppCtx {
  pid: string
  playlist: Playlist
  ffmpeg: boolean
  play: (r: PlayRequest) => void
}

export const Ctx = createContext<AppCtx>(null as unknown as AppCtx)
export const useApp = () => useContext(Ctx)
