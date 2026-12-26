import '@testing-library/jest-dom/vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import PortfolioAccess from './PortfolioAccess'

type Init = { client_id: string; callback: (response: { credential: string }) => void }
const tokens = { access_token: 'google-access', refresh_token: 'google-refresh', expires_in: 900 }
const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body })
const fail = (status: number, detail: string) => ({ ok: false, status, json: async () => ({ detail }) })

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); delete window.google; document.head.querySelectorAll('script[src*="accounts.google.com"]').forEach(s => s.remove()) })

function mount() {
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><PortfolioAccess /></QueryClientProvider>)
}
// Stands in for Google Identity Services, which cannot load in tests.
function fakeGoogle() {
  const google = { init: undefined as Init | undefined, renderButton: vi.fn(), initialize: vi.fn((options: Init) => { google.init = options }) }
  window.google = { accounts: { id: { initialize: google.initialize, renderButton: google.renderButton } } }
  return google
}
function backend(google: (body: { credential: string; totp_code: string | null }) => unknown, enabled = true) {
  const fetchMock = vi.fn(async (url: string, options?: RequestInit) => {
    if (url.endsWith('/auth/google/config')) return ok(enabled ? { enabled: true, client_id: 'client-123.apps.googleusercontent.com' } : { enabled: false, client_id: null })
    if (url.endsWith('/auth/google')) return google(JSON.parse(String(options?.body)))
    if (url.endsWith('/auth/me')) return ok({ role: 'trader' })
    if (url.endsWith('/portfolios')) return ok([])
    return ok({})
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}
const googleCalls = (fetchMock: ReturnType<typeof backend>) =>
  fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/auth/google')).map(([, options]) => JSON.parse(String((options as RequestInit).body)))

it('hides the Google button when Google sign-in is not configured', async () => {
  const fetchMock = backend(() => ok(tokens), false)
  mount()
  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/auth/google/config'), expect.anything()))
  expect(screen.queryByTestId('google-button')).toBeNull()
  expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument()
})

it('signs in with the Google credential and opens the workspace', async () => {
  const google = fakeGoogle()
  const fetchMock = backend(() => ok(tokens))
  mount()
  await waitFor(() => expect(google.renderButton).toHaveBeenCalled())
  expect(google.init?.client_id).toBe('client-123.apps.googleusercontent.com')
  expect(google.renderButton.mock.calls[0][0]).toBe(screen.getByTestId('google-button'))
  expect(google.renderButton.mock.calls[0][1]).toEqual(expect.objectContaining({ text: 'continue_with' }))
  google.init!.callback({ credential: 'google-id-token-for-test-user' })
  expect(await screen.findByRole('button', { name: 'Sign out' })).toBeInTheDocument()
  expect(googleCalls(fetchMock)).toEqual([{ credential: 'google-id-token-for-test-user', totp_code: null }])
})

it('asks for the 2FA code when the account has two-factor authentication', async () => {
  const google = fakeGoogle()
  const fetchMock = backend(body => body.totp_code === '123456' ? ok(tokens) : fail(401, 'Two-factor authentication code is required'))
  mount()
  await waitFor(() => expect(google.renderButton).toHaveBeenCalled())
  google.init!.callback({ credential: 'google-id-token-with-2fa' })
  expect(await screen.findByText(/Enter the 6-digit code from your authenticator app/)).toBeInTheDocument()
  expect(screen.queryByTestId('google-button')).toBeNull()
  fireEvent.change(screen.getByLabelText('2FA code'), { target: { value: '123456' } })
  fireEvent.click(screen.getByRole('button', { name: 'Continue with Google' }))
  expect(await screen.findByRole('button', { name: 'Sign out' })).toBeInTheDocument()
  expect(googleCalls(fetchMock)).toEqual([
    { credential: 'google-id-token-with-2fa', totp_code: null },
    { credential: 'google-id-token-with-2fa', totp_code: '123456' },
  ])
})

it('shows the reason when Google sign-in is rejected', async () => {
  const google = fakeGoogle()
  backend(() => fail(401, 'Your Google account email is not verified'))
  mount()
  await waitFor(() => expect(google.renderButton).toHaveBeenCalled())
  google.init!.callback({ credential: 'google-id-token-unverified' })
  expect(await screen.findByRole('alert')).toHaveTextContent('Your Google account email is not verified')
  expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull()
})

it('loads the Google script and explains when it cannot load', async () => {
  backend(() => ok(tokens))
  mount()
  const script = await waitFor(() => {
    const found = document.head.querySelector<HTMLScriptElement>('script[src="https://accounts.google.com/gsi/client"]')
    expect(found).not.toBeNull()
    return found!
  })
  script.dispatchEvent(new Event('error'))
  expect(await screen.findByRole('alert')).toHaveTextContent('Google sign-in could not load')
})
