import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { Gate } from './Gate'
import { ErrorBoundary } from './components/ErrorBoundary'
import './styles.css'
import { startUpdates } from './update'
import { probeHls } from './hlsBridge'
import { initTv } from './tv'

startUpdates()
initTv()
// AirPlay de .mkv: comprobamos pronto si el conversor está junto a la app
if ('WebKitPlaybackTargetAvailabilityEvent' in window) probeHls()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <Gate />
    </ErrorBoundary>
  </StrictMode>,
)
