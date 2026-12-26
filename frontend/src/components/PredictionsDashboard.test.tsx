import '@testing-library/jest-dom/vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import PredictionsDashboard, { COINS, INTERVALS } from './PredictionsDashboard'
import type { Forecast } from './PredictionsDashboard'

const forecast = (symbol: string, direction: Forecast['direction'], expected_return: number, interval = '1d'): Forecast => ({
  symbol, interval, quote_asset: 'USDT', model_version: `${symbol}-${interval}-v1`,
  as_of: '2026-11-13T00:00:00Z', forecast_for: '2026-11-15T00:00:00Z', generated_at: '2026-11-14T12:00:00Z',
  current_price: 65000, predicted_price: 65000 * (1 + expected_return), direction,
  up_probability: direction === 'up' ? 0.7 : 0.3, confidence: 0.71, confidence_kind: 'uncalibrated',
  expected_return, estimated_risk: 0.025, validation_error_p95: 0.05, drift: { status: 'review' },
})
const version = (version: string, trained_at: string, is_active: boolean) => ({ version, algorithm: 'ensemble', trained_at, is_active })
function mount(request: ReturnType<typeof vi.fn>) {
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><PredictionsDashboard request={request as never} /></QueryClientProvider>)
}
const card = (name: string) => screen.getByRole('region', { name })
afterEach(() => { cleanup(); vi.restoreAllMocks() })

it('shows a forecast card for every trained interval of the coin', async () => {
  const request = vi.fn(async (path: string) => {
    if (path === '/predictions/BTC?interval=1h') return forecast('BTC', 'up', 0.0042, '1h')
    if (path === '/predictions/BTC?interval=4h') return forecast('BTC', 'neutral', 0.0001, '4h')
    if (path === '/predictions/BTC?interval=1d') return forecast('BTC', 'down', -0.012, '1d')
    if (path === '/predictions/BTC?interval=1w') return forecast('BTC', 'up', 0.031, '1w')
    if (path.startsWith('/predictions/models/BTC')) return []
    throw new Error(`unexpected ${path}`)
  })
  mount(request)
  expect(await within(card('BTC 1h forecast')).findByText('▲ UP')).toBeInTheDocument()
  expect(await within(card('BTC 4h forecast')).findByText('◆ NEUTRAL')).toBeInTheDocument()
  const daily = card('BTC 1d forecast')
  expect(await within(daily).findByText('▼ DOWN')).toBeInTheDocument()
  expect(within(daily).getByText('-1.20%')).toBeInTheDocument()
  expect(within(daily).getByText('71.0%')).toBeInTheDocument()
  expect(within(daily).getByText('review')).toBeInTheDocument()
  expect(within(daily).getByText('BTC-1d-v1')).toBeInTheDocument()
  expect(await within(card('BTC 1w forecast')).findByText('+3.10%')).toBeInTheDocument()
  for (const interval of INTERVALS) expect(request).toHaveBeenCalledWith(`/predictions/BTC?interval=${interval}`)

  // No interval dropdown for the forecast: the coin alone drives it.
  expect(screen.queryByLabelText('Interval')).toBeNull()
  const picker = screen.getByRole('combobox', { name: 'Symbol' })
  expect(picker).toHaveTextContent('BTC')
  fireEvent.click(picker)
  const coins = within(screen.getByRole('listbox')).getAllByRole('option').map(o => o.textContent?.replace('✓', ''))
  expect(coins).toEqual(COINS)
  expect(coins).toHaveLength(20)
  fireEvent.keyDown(picker, { key: 'Escape' })
  expect(screen.queryByRole('listbox')).toBeNull()
})

it('marks only the untrained intervals and reloads every interval for a new coin', async () => {
  const request = vi.fn(async (path: string) => {
    if (path.startsWith('/predictions/models/')) return []
    if (path === '/predictions/DOGE?interval=4h') return forecast('DOGE', 'up', 0.01, '4h')
    throw new Error('No active model')
  })
  mount(request)
  expect(await screen.findByText('No trained model for BTC 1d.')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('combobox', { name: 'Symbol' }))
  fireEvent.click(screen.getByRole('option', { name: 'DOGE' }))
  expect(await within(card('DOGE 4h forecast')).findByText('▲ UP')).toBeInTheDocument()
  for (const interval of ['1h', '1d', '1w']) expect(await screen.findByText(`No trained model for DOGE ${interval}.`)).toBeInTheDocument()
  for (const interval of INTERVALS) expect(request).toHaveBeenCalledWith(`/predictions/DOGE?interval=${interval}`)
  expect(await screen.findByText('No trained versions yet.')).toBeInTheDocument()
})

it('lists model versions across all intervals with an Interval column', async () => {
  const request = vi.fn(async (path: string) => {
    if (path === '/predictions/models/BTC?interval=1h') return [version('BTC-1h-v1', '2026-11-10T10:00:00Z', false), version('BTC-1h-v2', '2026-11-14T10:00:00Z', true)]
    if (path === '/predictions/models/BTC?interval=1d') return [version('BTC-1d-v1', '2026-11-12T10:00:00Z', true)]
    if (path.startsWith('/predictions/models/')) return []
    throw new Error('No active model')
  })
  mount(request)
  expect(await screen.findByText('BTC-1d-v1')).toBeInTheDocument()
  const table = screen.getByRole('columnheader', { name: 'Interval' }).closest('table')!
  const rows = within(table).getAllByRole('row').slice(1).map(row => [...row.children].slice(0, 2).map(c => c.textContent))
  expect(rows).toEqual([['1h', 'BTC-1h-v2'], ['1h', 'BTC-1h-v1'], ['1d', 'BTC-1d-v1']])
  expect(within(table).getAllByText('Active')).toHaveLength(2)
  for (const interval of INTERVALS) expect(request).toHaveBeenCalledWith(`/predictions/models/BTC?interval=${interval}`)
})

it('ranks opportunities on its own interval', async () => {
  const request = vi.fn(async (path: string, method?: string, body?: unknown) => {
    if (path === '/predictions/opportunities' && method === 'POST') {
      expect(body).toEqual({ symbols: ['BTC', 'ETH', 'SOL', 'BNB', 'XRP'], interval: '4h' })
      return { items: [{ forecast: forecast('ETH', 'up', 0.02, '4h'), score: 0.4 }, { forecast: forecast('BTC', 'down', -0.012, '4h'), score: -0.1 }], unavailable: { SOL: 'no model', BNB: 'no model', XRP: 'no model' } }
    }
    if (path.startsWith('/predictions/models/')) return []
    throw new Error('No active model')
  })
  mount(request)
  const select = screen.getByLabelText('Ranking interval')
  expect(within(select).getAllByRole('option').map(o => o.textContent)).toEqual(INTERVALS)
  expect(select).toHaveValue('1d')
  fireEvent.change(select, { target: { value: '4h' } })
  fireEvent.click(screen.getByRole('button', { name: 'Rank on 4h' }))
  expect(await screen.findByText('No active model: SOL, BNB, XRP')).toBeInTheDocument()
  const first = screen.getAllByRole('row').find(row => row.firstElementChild?.textContent === '1')
  expect(first).toBeDefined()
  expect(within(first!).getByText('ETH')).toBeInTheDocument()
})
