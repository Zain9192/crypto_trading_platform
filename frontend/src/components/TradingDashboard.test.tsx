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

const account = { portfolio_id: 7, mode: 'paper', initial_cash: '1000', cash_balance: '905.2', available_cash: '905.2', reserved_cash: '0',
  total_value: '1007.2', realized_pnl: '5.2', unrealized_pnl: '2', total_pnl: '7.2', cash_allocation_pct: '89.87', valuation_complete: true,
  unpriced_symbols: [], holdings: [], pending_orders: [], risk_settings: {} }

function mount({ portfolios = [{ portfolio_id: 7 }], connections = [] as unknown[], bots = [] as unknown[], detail = targetBot() as unknown, details = {} as Record<string, unknown> } = {}) {
  const request = vi.fn(async (path: string, method?: string) => {
    if (path === '/portfolios') return portfolios
    if (path === '/portfolios/7') return account
    if (path === '/exchanges') return connections
    if (path === '/bots' && !method) return bots
    if (path === '/bots' && method === 'POST') return { bot_id: 'bot-1' }
    if (path.endsWith('/control/start')) return { state: 'running' }
    if (path.endsWith('/history')) return { items: [], next_cursor: null }
    const id = path.match(/^\/bots\/([^/]+)$/)?.[1]
    if (id && details[id]) return details[id]
    if (id === 'bot-1') return detail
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
  const card = await screen.findByRole('article', { name: 'paper ETH/USD bot' })
  expect(within(card).getByText('Amount 250 USD · Target +4% · No stop loss')).toBeInTheDocument()
  expect(within(card).getByText('· Paper · Target bot')).toBeInTheDocument()
  expect(within(card).getByText(/Target reached: the trade is closed/)).toBeInTheDocument()
  expect(within(card).getByRole('button', { name: 'Start (buy now)' })).toBeEnabled()
})

const metric = (region: HTMLElement, label: string) => within(region).getByText(label).parentElement!

it('shows the paper account balance and profit and loss', async () => {
  mount()
  const bar = await screen.findByRole('region', { name: 'Paper account' })
  expect(metric(bar, 'Cash balance')).toHaveTextContent('905.20 USD')
  expect(metric(bar, 'Holdings value')).toHaveTextContent('102.00 USD')
  expect(metric(bar, 'Total value')).toHaveTextContent('1,007.20 USD')
  expect(metric(bar, 'Realized P&L')).toHaveTextContent('+5.20 USD')
  expect(metric(bar, 'Unrealized P&L')).toHaveTextContent('+2.00 USD')
  expect(metric(bar, 'Total P&L')).toHaveTextContent('+7.20 USD+0.72% of 1,000.00 USD starting cash')
  expect(within(metric(bar, 'Total P&L')).getByText('+7.20 USD')).toHaveClass('positive')
})

it('shows the open position, its profit and the distance to the target', async () => {
  mount({ bots: [targetBot({ state: 'running' })], detail: targetBot({
    state: 'running', last_result: 'waiting_for_target', last_price: '51000', price_observed_at: new Date().toISOString(),
    realized_pnl: { realized_pnl: '0' }, trades: [],
    position: { quantity: '0.002', entry_price: '50000', invested: '100', market_value: '102', unrealized_pnl: '2', take_profit_price: '52500', stop_loss_price: null },
  }) })
  const panel = await screen.findByRole('region', { name: 'Bot profit and loss' })
  expect(metric(panel, 'Invested')).toHaveTextContent('100.00 USD')
  expect(metric(panel, 'Current value')).toHaveTextContent('102.00 USD')
  expect(metric(panel, 'Unrealized P&L')).toHaveTextContent('+2.00 USD+2.00%')
  expect(metric(panel, 'Target price')).toHaveTextContent('52,500 USD+2.94% to go')
  expect(metric(panel, 'Stop loss')).toHaveTextContent('NoneHeld until target or manual close')
  expect(metric(panel, 'Last checked price')).toHaveTextContent('51,000 USD')
})

it('lists closed trades with their profit', async () => {
  mount({ bots: [targetBot()], detail: targetBot({ last_price: '52600', realized_pnl: { realized_pnl: '5.2' }, trades: [
    { opened_at: '2026-12-26T10:00:00Z', closed_at: '2026-12-26T12:00:00Z', quantity: '0.002', entry_price: '50000', exit_price: '52600',
      invested: '100', proceeds: '105.2', pnl: '5.2', pnl_pct: '5.2', reason: 'take_profit' },
  ] }) })
  const panel = await screen.findByRole('region', { name: 'Bot profit and loss' })
  expect(metric(panel, 'Realized P&L (closed trades)')).toHaveTextContent('+5.20 USD1 closed trade, 1 profitable')
  expect(within(panel).getByText('No open position.')).toBeInTheDocument()
  fireEvent.click(screen.getByText('Closed trades (1)'))
  const row = screen.getByRole('cell', { name: 'Target reached' }).closest('tr')!
  expect(within(row).getByText('+5.20 USD')).toHaveClass('positive')
  expect(within(row).getByText('+5.20%')).toBeInTheDocument()
  expect(within(row).getByText('105.20 USD')).toBeInTheDocument()
})

it('shows every bot as its own card, one under the other, with its own controls', async () => {
  const btc = targetBot({ bot_id: 'bot-btc', state: 'running', last_result: 'waiting_for_target', config: { ...targetBot().config, symbol: 'BTC/USD', order_value: '100', take_profit_pct: '5' } })
  const sol = targetBot({ bot_id: 'bot-sol', state: 'error', last_result: 'entry_rejected', last_error: 'Insufficient available cash', config: { ...targetBot().config, symbol: 'SOL/USD', order_value: '5000', take_profit_pct: '2' } })
  const request = mount({ bots: [btc, sol, targetBot()], details: { 'bot-btc': btc, 'bot-sol': sol } })
  expect(screen.queryByLabelText('Saved bot')).toBeNull()
  const list = await screen.findByRole('region', { name: 'Your bots' })
  expect(await within(list).findByRole('heading', { name: 'Your bots (3)' })).toBeInTheDocument()
  const cards = await within(list).findAllByRole('article')
  expect(cards.map(c => c.getAttribute('aria-label'))).toEqual(['paper BTC/USD bot', 'paper SOL/USD bot', 'paper ETH/USD bot'])
  expect(within(cards[0]).getByText('running')).toBeInTheDocument()
  expect(within(cards[0]).getByText('Amount 100 USD · Target +5% · No stop loss')).toBeInTheDocument()
  expect(within(cards[1]).getByText('Insufficient available cash')).toBeInTheDocument()
  // Each card's buttons act on its own bot.
  fireEvent.click(within(cards[0]).getByRole('button', { name: 'Stop' }))
  await waitFor(() => expect(request).toHaveBeenCalledWith('/bots/bot-btc/control/stop', 'POST'))
  fireEvent.click(within(cards[1]).getByRole('button', { name: 'Reset error' }))
  await waitFor(() => expect(request).toHaveBeenCalledWith('/bots/bot-sol/control/reset', 'POST'))
  // History is only fetched once its section is opened.
  expect(request.mock.calls.some(([path]) => String(path).endsWith('/history'))).toBe(false)
})

it('says when there are no bots yet', async () => {
  mount({ bots: [] })
  expect(await screen.findByText('No bots yet. Create one above.')).toBeInTheDocument()
})
