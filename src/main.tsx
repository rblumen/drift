import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import Root from './Root.tsx'
import { captureAuthParams } from './sync/urlScrub'
import { hasStoredSession } from './sync/supabaseClient'
import { startSession } from './sync/session'

// Before anything renders or reports a page view: take auth tokens out of the
// address bar (the pages that need them read the captured copy).
captureAuthParams()

// A returning signed-in visitor: confirm the stored session. Guests skip this
// and load no Supabase code (auth routes start it from Root instead).
if (hasStoredSession()) void startSession()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Root />
  </StrictMode>,
)
