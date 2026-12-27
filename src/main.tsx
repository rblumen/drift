import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import Root from './Root.tsx'
import { captureAuthParams } from './sync/urlScrub'
import { hasStoredSession } from './sync/supabaseClient'
import { startSession } from './sync/session'
import { installErrorCapture } from './support/diagnostics'
import { registerServiceWorker } from './pwa/registerServiceWorker'

// Before anything renders or reports a page view: take auth tokens out of the
// address bar (the pages that need them read the captured copy).
captureAuthParams()

// Keep recent errors in memory (scrubbed of values) for a problem report (§5.9).
// Nothing is sent unless the user reviews and sends a report.
installErrorCapture()

// A returning signed-in visitor: confirm the stored session. Guests skip this
// and load no Supabase code (auth routes start it from Root instead).
if (hasStoredSession()) void startSession()

// Installable app: cache the static shell (never data; spec §5.10).
registerServiceWorker()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Root />
  </StrictMode>,
)
