import '@testing-library/jest-dom/vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import TradingDashboard from './TradingDashboard'

type Call = [string, string | undefined, unknown]
afterEach(() => { cleanup(); vi.restoreAllMocks() })

const targetBot = (overrides: Record<string, unknown> = {}) => ({
  bot_id: 'bot-1', state: 'stopped', failures: 0, last_error: null, last_result: 'target_reached', last_tick_at: null, position: null,
  config: { mode: 'paper', strategy: 'target', portfolio_id: 7, connection_id: null, symbol: 'ETH/USD', interval: '1d', enabled: true,
    confidence_threshold: '0.7', order_amount: null, order_value: '250', max_open_trades: 1, stop_loss_pct: null, take_profit_pct: '4' },
  ...overrides,
})

function mount({ portfolios = [{ portfolio_id: 7 }], connections = [] as unknown[], bots = [] as unknown[] } = {}) {
  const request = vi.fn(async (path: string, method?: string) => {
    if (path === '/portfolios') return portfolios
    if (path === '/exchanges') return connections
    if (path === '/bots' && !method) return bots
    if (path === '/bots' && method === 'POST') return { bot_id: 'bot-1' }
    if (path.endsWith('/control/start')) return { state: 'running' }
    if (path === '/bots/bot-1') return targetBot()
    if (path.startsWith('/bots/bot-1/history')) return { items: [], next_cursor: null }
    throw new Error(`unexpected ${method ?? 'GET'} ${path}`)
  })
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><TradingDashboard request={request as never} /></QueryClientProvider>)
  return request
}
const posted = (request: ReturnType<typeof vi.fn>) => (request.mock.calls as Call[]).find(([path, method]) => path === '/bots' && method === 'POST')?.[2]

it('creates and starts a paper target bot from coin, amount and target only', async () => {
  const request = mount()
  const form = screen.getByRole('region', { name: 'Create a target bot' })
  // Only the four inputs the requirement asks for (plus the mode).
  expect(within(form).getAllByRole('spinbutton').map(i => i.getAttribute('name'))).toEqual(['amount', 'target'])
  fireEvent.click(within(form).getByRole('combobox', { name: 'Coin (USD pair)' }))
  fireEvent.click(screen.getByRole('option', { name: 'ETH' }))
  fireEvent.change(within(form).getByLabelText('Amount (USD)'), { target: { value: '250' } })
  fireEvent.change(within(form).getByLabelText('Target profit %'), { target: { value: '4' } })
  const create = within(form).getByRole('button', { name: 'Create and start bot' })
  await waitFor(() => expect(create).toBeEnabled())
  fireEvent.click(create)
  await waitFor(() => expect(request).toHaveBeenCalledWith('/bots/bot-1/control/start', 'POST'))
  expect(posted(request)).toEqual(expect.objectContaining({
    mode: 'paper', strategy: 'target', symbol: 'ETH/USD', portfolio_id: 7, connection_id: null, enabled: true,
    order_value: '250', order_amount: null, take_profit_pct: '4', stop_loss_pct: null,
  }))
})

it('uses a USDT pair and caps testnet buys at the amount', async () => {
  const request = mount({ connections: [{ connection_id: 'conn-1', exchange: 'binance', sandbox: true, label: 'QA' }] })
  const form = screen.getByRole('region', { name: 'Create a target bot' })
  fireEvent.change(within(form).getByLabelText('Trading mode'), { target: { value: 'sandbox' } })
  const fresh = screen.getByRole('region', { name: 'Create a target bot' })
  expect(within(fresh).getByRole('combobox', { name: 'Coin (USDT pair)' })).toHaveTextContent('BTC')
  fireEvent.change(within(fresh).getByLabelText('Amount (USDT)'), { target: { value: '50' } })
  const create = within(fresh).getByRole('button', { name: 'Create and start bot' })
  await waitFor(() => expect(create).toBeEnabled())
  fireEvent.click(create)
  await waitFor(() => expect(posted(request)).toBeDefined())
  expect(posted(request)).toEqual(expect.objectContaining({
    mode: 'sandbox', symbol: 'BTC/USDT', connection_id: 'conn-1', portfolio_id: null, order_value: '50', max_quote_per_order: '50', min_quote_per_order: '1',
  }))
})

it('asks for a paper portfolio before a paper bot can be created', async () => {
  mount({ portfolios: [] })
  expect(await screen.findByText(/Create a paper portfolio in Portfolio & risk first/)).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Create and start bot' })).toBeDisabled()
})

it('shows the target, no stop loss and a closed trade for a finished target bot', async () => {
  mount({ bots: [targetBot()] })
  await screen.findByRole('option', { name: 'paper · ETH/USD · stopped' })
  fireEvent.change(screen.getByLabelText('Saved bot'), { target: { value: 'bot-1' } })
  expect(await screen.findByText('Target bot · Amount 250 USD · Target +4% · No stop loss')).toBeInTheDocument()
  expect(screen.getByText(/Target reached: the trade is closed/)).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Start (buy now)' })).toBeEnabled()
})
