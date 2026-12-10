import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { Gate } from './Gate'
import './styles.css'
import { startUpdates } from './update'

startUpdates()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Gate />
  </StrictMode>,
)
