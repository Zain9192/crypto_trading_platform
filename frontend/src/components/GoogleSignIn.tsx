import { useEffect, useRef, useState } from 'react'
import { api } from '../api/portfolio'

type GoogleId = {
  initialize(options: { client_id: string; callback: (response: { credential: string }) => void; ux_mode?: 'popup'; auto_select?: boolean }): void
  renderButton(parent: HTMLElement, options: Record<string, string | number>): void
}
declare global { interface Window { google?: { accounts: { id: GoogleId } } } }

const SCRIPT = 'https://accounts.google.com/gsi/client'
let loading: Promise<void> | null = null

// Google Identity Services must load from Google; allowed by the CSP in frontend/nginx.conf.
function loadGoogle(): Promise<void> {
  if (window.google?.accounts?.id) return Promise.resolve()
  loading ??= new Promise<void>((resolve, reject) => {
    const script = document.createElement('script')
    script.src = SCRIPT; script.async = true; script.defer = true
    script.onload = () => resolve()
    script.onerror = () => { loading = null; script.remove(); reject(new Error('Google sign-in could not load')) }
    document.head.appendChild(script)
  })
  return loading
}

/** "Continue with Google" button; renders nothing until the backend reports a configured client ID. */
export default function GoogleSignIn({ onCredential }: { onCredential: (credential: string) => void }) {
  const [clientId, setClientId] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const container = useRef<HTMLDivElement>(null)
  const callback = useRef(onCredential)
  callback.current = onCredential

  useEffect(() => {
    let active = true
    api<{ enabled?: boolean; client_id?: string | null }>('/auth/google/config')
      .then(config => { if (active && config?.enabled && config.client_id) setClientId(config.client_id) })
      .catch(() => undefined)  // Unreachable config just hides the button; password sign-in still works.
    return () => { active = false }
  }, [])

  useEffect(() => {
    if (!clientId) return
    let active = true
    loadGoogle().then(() => {
      if (!active || !container.current || !window.google) return
      window.google.accounts.id.initialize({ client_id: clientId, ux_mode: 'popup', auto_select: false,
        callback: response => callback.current(response.credential) })
      window.google.accounts.id.renderButton(container.current, { type: 'standard', theme: 'filled_black', size: 'large', text: 'continue_with', shape: 'pill', width: 300 })
    }).catch(() => { if (active) setFailed(true) })
    return () => { active = false }
  }, [clientId])

  if (!clientId) return null
  return <div className="google-signin">
    <p className="auth-divider"><span>or</span></p>
    <div ref={container} data-testid="google-button" />
    {failed && <p role="alert">Google sign-in could not load. Check your connection, or sign in with email and password.</p>}
  </div>
}
