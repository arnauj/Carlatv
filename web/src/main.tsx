import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { Gate } from './Gate'
import './styles.css'
import { startUpdates } from './update'
import { probeHls } from './hlsBridge'

startUpdates()
// AirPlay de .mkv: comprobamos pronto si el conversor está junto a la app
if ('WebKitPlaybackTargetAvailabilityEvent' in window) probeHls()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Gate />
  </StrictMode>,
)
