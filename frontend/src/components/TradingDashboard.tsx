import { useState } from 'react'
import type { FormEvent } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import SymbolPicker from './SymbolPicker'
import { COINS } from '../coins'
import type { Portfolio } from '../api/portfolio'

type Request = <T>(path: string, method?: string, body?: unknown) => Promise<T>
type Config = { portfolio_id: number | null; connection_id?: string | null; symbol: string; interval: string; mode: 'paper' | 'sandbox'; strategy?: 'prediction' | 'target'; order_value?: string | null; min_quote_per_order?: string; max_quote_per_order?: string; max_open_positions?: number; slippage_bps?: number; enabled: boolean; confidence_threshold: string; order_amount?: string | null; max_open_trades: number; stop_loss_pct: string | null; take_profit_pct: string | null }
type Bot = { bot_id: string; config: Config; state: string; failures: number; last_error: string | null; last_result: string | null; last_tick_at: string | null; price_observed_at?: string | null; realized_pnl?: { realized_pnl: string } | null; fees?: { fee_currency: string; amount: string }[]; balances?: { currency: string; free: string; used: string; observed_at: string }[]; sandbox_orders?: { order_id: string; status: string; side: string; amount: string; filled: string; cost: string; last_error: string | null }[]; position?: { unrealized_pnl?: string; market_value?: string; invested?: string; quantity: string; entry_price: string; stop_loss_price: string | null; take_profit_price: string | null } | null; last_price?: string | null; trades?: ClosedTrade[] }
type ClosedTrade = { opened_at: string; closed_at: string; quantity: string; entry_price: string; exit_price: string; invested: string; proceeds: string; pnl: string; pnl_pct: string; reason: string }
type History = { items: { decision_id: number; signal: string; reason: string; order_status: string | null; quantity: string | null; simulation_price: string | null; created_at: string }[]; next_cursor: number | null }

const num = (value?: string | null) => value === null || value === undefined ? null : Number(value)
const amount = (value: number | null, currency: string) => value === null ? '—' : `${value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`
const signed = (value: number | null, currency: string) => value === null ? '—' : `${value > 0 ? '+' : ''}${amount(value, currency)}`
const percent = (value: number | null) => value === null || !Number.isFinite(value) ? '—' : `${value > 0 ? '+' : ''}${value.toFixed(2)}%`
const price = (value: number | null) => value === null ? '—' : value.toLocaleString(undefined, { maximumFractionDigits: value < 1 ? 8 : 2 })
const tone = (value: number | null) => value === null || value === 0 ? '' : value > 0 ? 'positive' : 'negative'
const ago = (value?: string | null) => { if (!value) return 'never'; const s = Math.max(0, Math.round((Date.now() - new Date(value).getTime()) / 1000)); return s < 90 ? `${s}s ago` : `${Math.round(s / 60)} min ago` }
const REASONS: Record<string, string> = { take_profit: 'Target reached', manual_close: 'Closed manually', stop_loss: 'Stop loss', prediction: 'AI sell signal' }

function Metric({ label, value, className = '', note }: { label: string; value: string; className?: string; note?: string }) {
  return <div><span>{label}</span><strong className={className}>{value}</strong>{note && <small className="muted">{note}</small>}</div>
}

const QUOTE = (mode: Config['mode']) => mode === 'paper' ? 'USD' : 'USDT'
const isTarget = (bot: Bot) => bot.config.strategy === 'target'

// Target bots: spend an amount, buy on start, sell only at the target profit (no stop loss), then stop.
function targetConfig(data: FormData, base: Partial<Config> & { mode: Config['mode'] }): Config {
  const value = String(data.get('amount'))
  return { interval: '1d', confidence_threshold: '0.7', max_open_trades: 1, ...base, strategy: 'target', enabled: true,
    portfolio_id: base.portfolio_id ?? null, symbol: base.symbol ?? '', order_value: value, order_amount: null,
    take_profit_pct: String(data.get('target')), stop_loss_pct: null,
    // Testnet caps each buy at max_quote_per_order; the amount is that cap.
    ...(base.mode === 'sandbox' ? { min_quote_per_order: '1', max_quote_per_order: value } : {}) } as Config
}
function TargetFields({ config, mode }: { config?: Config; mode: Config['mode'] }) {
  return <>
    <label>Amount ({QUOTE(mode)})<input name="amount" type="number" min="1" max="1000000000" step="0.01" defaultValue={config?.order_value ?? '100'} required /></label>
    <label>Target profit %<input name="target" type="number" min="0.01" max="1000" step="0.01" defaultValue={config?.take_profit_pct ?? '5'} required /></label>
  </>
}
// Bots created before target bots (AI-signal strategy) keep their full settings form.
function predictionConfig(data: FormData, existing: Config): Config {
  return { ...existing, enabled: data.get('enabled') === 'on', interval: String(data.get('interval')), confidence_threshold: String(data.get('confidence')),
    order_amount: String(data.get('amount')), max_open_trades: Number(data.get('max')), stop_loss_pct: String(data.get('stop')) || null, take_profit_pct: String(data.get('take')) || null,
    min_quote_per_order: String(data.get('minQuote') ?? existing.min_quote_per_order ?? '1'), max_quote_per_order: String(data.get('maxQuote') ?? existing.max_quote_per_order ?? '1000'),
    max_open_positions: Number(data.get('positions') ?? existing.max_open_positions ?? 5), slippage_bps: Number(data.get('slippage') ?? existing.slippage_bps ?? 50) }
}
function PredictionFields({ config }: { config: Config }) {
  const sandbox = config.mode === 'sandbox'
  return <>
    <label>Interval<select name="interval" defaultValue={config.interval}>{['1h', '4h', '1d', '1w'].map(v => <option key={v}>{v}</option>)}</select></label>
    <label>Asset units per buy<input name="amount" type="number" min="0.00000001" max="1000000000" step="0.00000001" defaultValue={config.order_amount ?? '0.001'} required /></label>
    <label>Minimum confidence (0.5–1)<input name="confidence" type="number" min="0.5" max="1" step="0.01" defaultValue={config.confidence_threshold} required /></label>
    <label>Maximum pending trades<input name="max" type="number" min="1" max="100" defaultValue={config.max_open_trades} required /></label>
    <label>Stop loss % ({sandbox ? 'blank disables' : 'blank uses portfolio setting'})<input name="stop" type="number" min="0.0001" max="99.9999" step="0.0001" defaultValue={config.stop_loss_pct ?? ''} /></label>
    <label>Take profit % ({sandbox ? 'blank disables' : 'blank uses portfolio setting'})<input name="take" type="number" min="0.0001" step="0.0001" defaultValue={config.take_profit_pct ?? ''} /></label>
    {sandbox && <>
      <label>Minimum order value (USDT)<input name="minQuote" type="number" min="0.00000001" step="any" defaultValue={config.min_quote_per_order ?? '1'} required /></label>
      <label>Maximum buy value (USDT)<input name="maxQuote" type="number" min="0.00000001" step="any" defaultValue={config.max_quote_per_order ?? '1000'} required /></label>
      <label>Maximum account positions<input name="positions" type="number" min="1" max="100" defaultValue={config.max_open_positions ?? 5} required /></label>
      <label>Price limit distance (basis points)<input name="slippage" type="number" min="1" max="200" defaultValue={config.slippage_bps ?? 50} required /></label>
    </>}
    <label><input name="enabled" type="checkbox" defaultChecked={config.enabled} /> Enable starting this {sandbox ? 'testnet' : 'paper'} bot</label>
  </>
}

function ProfitPanel({ bot }: { bot: Bot }) {
  const quote = QUOTE(bot.config.mode), p = bot.position, last = num(bot.last_price)
  const realized = num(bot.realized_pnl?.realized_pnl) ?? 0, trades = bot.trades ?? []
  const wins = trades.filter(t => Number(t.pnl) > 0).length
  const summary = <div className="portfolio-metrics bot-metrics">
    <Metric label="Realized P&L (closed trades)" value={signed(realized, quote)} className={tone(realized)} note={bot.config.mode === 'paper' ? `${trades.length} closed trade${trades.length === 1 ? '' : 's'}${trades.length ? `, ${wins} profitable` : ''}` : 'Excludes third-currency fees'} />
    <Metric label="Last checked price" value={last === null ? '—' : `${price(last)} ${quote}`} note={`Checked ${ago(bot.price_observed_at)}`} />
  </div>
  if (!p) return <section className="portfolio-card" aria-label="Bot profit and loss"><h4>Profit &amp; loss</h4>{summary}<p className="muted">No open position.</p></section>
  const qty = Number(p.quantity), entry = Number(p.entry_price), invested = num(p.invested) ?? qty * entry
  const value = num(p.market_value), unrealized = num(p.unrealized_pnl), target = num(p.take_profit_price), stop = num(p.stop_loss_price)
  return <section className="portfolio-card" aria-label="Bot profit and loss"><h4>Open position &amp; profit</h4>
    <div className="portfolio-metrics bot-metrics">
      <Metric label="Units held" value={price(qty)} note={bot.config.symbol.split('/')[0]} />
      <Metric label="Entry price" value={`${price(entry)} ${quote}`} />
      <Metric label="Invested" value={amount(invested, quote)} />
      <Metric label="Current value" value={amount(value, quote)} />
      <Metric label="Unrealized P&L" value={signed(unrealized, quote)} className={tone(unrealized)} note={unrealized === null ? 'Waiting for a price' : percent(unrealized / invested * 100)} />
      <Metric label="Target price" value={target === null ? 'Off' : `${price(target)} ${quote}`} note={target !== null && last !== null ? (last >= target ? 'Reached: sells on the next check' : `${percent((target / last - 1) * 100)} to go`) : undefined} />
      <Metric label="Stop loss" value={stop === null ? 'None' : `${price(stop)} ${quote}`} note={stop === null ? 'Held until target or manual close' : undefined} />
    </div>
    {summary}
  </section>
}

function BotCard({ request, summary, cacheKey, refresh }: { request: Request; summary: Bot; cacheKey: string; refresh: () => Promise<unknown> }) {
  const id = summary.bot_id
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [cursor, setCursor] = useState<number | null>(null)
  const [historyOpen, setHistoryOpen] = useState(false)
  const common = { retry: false as const, gcTime: 0, refetchInterval: 5000 }
  const detail = useQuery({ queryKey: ['bot', cacheKey, id], queryFn: () => request<Bot>(`/bots/${id}`), ...common })
  // History loads only while its section is open, so many bots do not mean many history requests.
  const history = useQuery({ queryKey: ['bot-history', cacheKey, id, cursor], queryFn: () => request<History>(`/bots/${id}/history${cursor ? `?before=${cursor}` : ''}`), enabled: historyOpen, ...common })
  const bot = detail.data ?? summary
  const quote = QUOTE(bot.config.mode)
  async function action(operation: () => Promise<unknown>) {
    setBusy(true); setError('')
    try { await operation(); await refresh() }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Request failed') }
    finally { setBusy(false) }
  }
  const post = (path: string) => () => void action(() => request(`/bots/${id}${path}`, 'POST'))
  function edit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const config = isTarget(bot) ? targetConfig(data, bot.config) : predictionConfig(data, bot.config)
    void action(() => request<Bot>(`/bots/${id}`, 'PUT', config))
  }
  const failure = error || (detail.error ? String(detail.error) : '')
  return <article className="portfolio-card bot-card" aria-label={`${bot.config.mode} ${bot.config.symbol} bot`}>
    <div className="bot-card-header">
      <h3>{bot.config.symbol} <span className="muted">· {bot.config.mode === 'paper' ? 'Paper' : 'Testnet'} · {isTarget(bot) ? 'Target bot' : 'AI bot'}</span></h3>
      <span className={`bot-state bot-state-${bot.state}`}>{bot.state}</span>
    </div>
    {isTarget(bot) && <p>Amount {bot.config.order_value} {quote} · Target +{bot.config.take_profit_pct}% · No stop loss</p>}
    <p className="muted">Last result: {bot.last_result ?? 'Not run'} · Consecutive failures: {bot.failures} · Last tick: {bot.last_tick_at ? new Date(bot.last_tick_at).toLocaleString() : 'Never'}</p>
    {isTarget(bot) && bot.last_result === 'target_reached' && <p className="positive">Target reached: the trade is closed. Press Start to trade again.</p>}
    {bot.last_error && <p role="alert">{bot.last_error}</p>}
    {failure && <p role="alert" className="error-banner">{failure}</p>}
    <div className="portfolio-toolbar">
      <button disabled={busy || bot.state !== 'stopped' || !bot.config.enabled} onClick={post('/control/start')}>{isTarget(bot) && !bot.position ? 'Start (buy now)' : 'Start'}</button>
      <button disabled={busy || !['running', 'stopping'].includes(bot.state)} onClick={post('/control/stop')}>Stop</button>
      <button disabled={busy || bot.state !== 'error'} onClick={post('/control/reset')}>Reset error</button>
      <button disabled={busy || !bot.position || !['stopped', 'error'].includes(bot.state)} onClick={post('/close-position')}>Close {bot.config.mode} position</button>
    </div>
    {detail.data && <ProfitPanel bot={detail.data} />}
    {!!bot.trades?.length && <details><summary>Closed trades ({bot.trades.length})</summary>
      <div className="table-wrap"><table><thead><tr><th>Opened</th><th>Closed</th><th>Units</th><th>Entry</th><th>Exit</th><th>Invested</th><th>Proceeds</th><th>P&amp;L</th><th>P&amp;L %</th><th>Closed by</th></tr></thead>
        <tbody>{bot.trades.map(t => <tr key={t.closed_at}><td>{new Date(t.opened_at).toLocaleString()}</td><td>{new Date(t.closed_at).toLocaleString()}</td><td>{price(Number(t.quantity))}</td><td>{price(Number(t.entry_price))}</td><td>{price(Number(t.exit_price))}</td><td>{amount(Number(t.invested), 'USD')}</td><td>{amount(Number(t.proceeds), 'USD')}</td><td className={tone(Number(t.pnl))}>{signed(Number(t.pnl), 'USD')}</td><td className={tone(Number(t.pnl))}>{percent(Number(t.pnl_pct))}</td><td>{REASONS[t.reason] ?? t.reason}</td></tr>)}</tbody></table></div>
    </details>}
    {bot.config.mode === 'sandbox' && detail.data && <details><summary>Testnet balances and orders</summary>
      <p>Recorded fees: {bot.fees?.map(f => `${f.amount} ${f.fee_currency}`).join(', ') || 'None'}</p>
      <div className="table-wrap"><table><thead><tr><th>Asset</th><th>Free</th><th>Used</th><th>Observed</th></tr></thead><tbody>{bot.balances?.map(b => <tr key={b.currency}><td>{b.currency}</td><td>{b.free}</td><td>{b.used}</td><td>{new Date(b.observed_at).toLocaleString()}</td></tr>)}</tbody></table></div>
      <p>Unknown outcomes block new orders and continue reconciling. Orders are never automatically resubmitted.</p>
      <div className="table-wrap"><table><thead><tr><th>Client ID</th><th>Status</th><th>Side</th><th>Filled / requested</th><th>Cost</th><th>Actions</th></tr></thead><tbody>{bot.sandbox_orders?.map(o => <tr key={o.order_id}><td>{o.order_id}</td><td>{o.status}{o.last_error && <p>{o.last_error}</p>}</td><td>{o.side}</td><td>{o.filled} / {o.amount}</td><td>{o.cost}</td><td>{['submitting', 'unknown', 'open', 'partially_filled'].includes(o.status) && <><button disabled={busy} onClick={post(`/sandbox/reconcile?order_id=${o.order_id}`)}>Reconcile</button><button disabled={busy} onClick={post(`/sandbox/cancel?order_id=${o.order_id}`)}>Cancel</button></>}</td></tr>)}</tbody></table></div>
    </details>}
    <details onToggle={e => setHistoryOpen((e.currentTarget as HTMLDetailsElement).open)}><summary>Decisions and fills</summary>
      <div className="table-wrap"><table><thead><tr><th>Time</th><th>Signal</th><th>Result</th><th>Units</th><th>{quote} price</th></tr></thead><tbody>{history.data?.items.map(item => <tr key={item.decision_id}><td>{new Date(item.created_at).toLocaleString()}</td><td>{item.signal}</td><td>{item.order_status ?? item.reason}</td><td>{item.quantity ?? '—'}</td><td>{item.simulation_price ?? '—'}</td></tr>)}</tbody></table></div>
      {history.isSuccess && !history.data.items.length && <p>No decisions yet.</p>}
      {history.error && <p role="alert">{String(history.error)}</p>}
      <div className="portfolio-toolbar"><button disabled={!cursor} onClick={() => setCursor(null)}>Latest</button><button disabled={!history.data?.next_cursor} onClick={() => setCursor(history.data?.next_cursor ?? null)}>Older</button></div>
    </details>
    {bot.state === 'stopped' && <details key={JSON.stringify(bot.config)}><summary>Edit bot settings</summary><p>Exit thresholds on an existing position remain fixed at entry.</p>
      <form className="portfolio-form" onSubmit={edit}>{isTarget(bot) ? <TargetFields config={bot.config} mode={bot.config.mode} /> : <PredictionFields config={bot.config} />}<button disabled={busy}>Save settings</button></form>
    </details>}
  </article>
}

export default function TradingDashboard({ request }: { request: Request }) {
  const [key] = useState(() => crypto.randomUUID())
  const [newMode, setNewMode] = useState<'paper' | 'sandbox'>('paper')
  const [coin, setCoin] = useState('BTC')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const cache = useQueryClient()
  const common = { retry: false as const, gcTime: 0 }
  const portfolios = useQuery({ queryKey: ['bot-portfolios', key], queryFn: () => request<{ portfolio_id: number }[]>('/portfolios'), ...common })
  const connections = useQuery({ queryKey: ['bot-connections', key], queryFn: () => request<{ connection_id: string; exchange: string; sandbox: boolean; label: string }[]>('/exchanges'), ...common })
  const bots = useQuery({ queryKey: ['bots', key], queryFn: () => request<Bot[]>('/bots'), refetchInterval: 5000, ...common })
  const paperPortfolio = portfolios.data?.[0]?.portfolio_id
  const account = useQuery({ queryKey: ['bot-account', key, paperPortfolio], queryFn: () => request<Portfolio>(`/portfolios/${paperPortfolio}`), enabled: paperPortfolio !== undefined, refetchInterval: 5000, ...common })
  const testnet = connections.data?.filter(c => c.exchange === 'binance' && c.sandbox) ?? []
  const refresh = () => Promise.all(['bots', 'bot', 'bot-history', 'bot-account'].map(name => cache.invalidateQueries({ queryKey: [name, key] })))
  function createTarget(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const connection = String(data.get('connection') ?? testnet[0]?.connection_id ?? '')
    const config = targetConfig(data, { mode: newMode, symbol: `${coin}/${QUOTE(newMode)}`,
      portfolio_id: newMode === 'paper' ? paperPortfolio ?? null : null, connection_id: newMode === 'sandbox' ? connection : null })
    setBusy(true); setError('')
    void (async () => {
      try {
        const created = await request<Bot>('/bots', 'POST', config)
        await request(`/bots/${created.bot_id}/control/start`, 'POST')
      } catch (cause) { setError(cause instanceof Error ? cause.message : 'Request failed') }
      finally { await refresh(); setBusy(false) }
    })()
  }
  const listError = bots.error ?? portfolios.error ?? connections.error
  return <section className="market-panel picker-panel">
    <p className="eyebrow">Automated spot trading</p><h2>Trading bots</h2>
    <p>Paper USD or Binance Spot Testnet virtual assets. Each bot manages one position at a time using fresh market prices. Stopping pauses monitoring and leaves holdings open.</p>
    <p>Paper fills use the latest USD quote with zero simulated fees. Exit thresholds are checked on worker ticks, not guaranteed execution prices. Testnet uses price-limited immediate-or-cancel orders. Only one unresolved order per testnet account is allowed.</p>
    {listError && <p role="alert" className="error-banner">{String(listError)}</p>}
    {account.data && (() => {
      const a = account.data, initial = Number(a.initial_cash), cash = Number(a.cash_balance), total = num(a.total_value), pnl = num(a.total_pnl)
      return <section className="portfolio-card" aria-label="Paper account">
        <h3>Paper account (USD)</h3>
        <div className="portfolio-metrics bot-metrics">
          <Metric label="Cash balance" value={amount(cash, 'USD')} />
          <Metric label="Available cash" value={amount(Number(a.available_cash), 'USD')} note={Number(a.reserved_cash) ? `${amount(Number(a.reserved_cash), 'USD')} reserved` : undefined} />
          <Metric label="Holdings value" value={amount(total === null ? null : total - cash, 'USD')} />
          <Metric label="Total value" value={amount(total, 'USD')} />
          <Metric label="Realized P&L" value={signed(Number(a.realized_pnl), 'USD')} className={tone(Number(a.realized_pnl))} />
          <Metric label="Unrealized P&L" value={signed(num(a.unrealized_pnl), 'USD')} className={tone(num(a.unrealized_pnl))} />
          <Metric label="Total P&L" value={signed(pnl, 'USD')} className={tone(pnl)} note={pnl === null ? undefined : `${percent(pnl / initial * 100)} of ${amount(initial, 'USD')} starting cash`} />
        </div>
        {!a.valuation_complete && <p className="muted">No live price for {a.unpriced_symbols.join(', ')}: totals that need it show —.</p>}
        <p className="muted">Whole portfolio: every bot plus manual trades from Portfolio &amp; risk.</p>
      </section>
    })()}
    <section className="portfolio-card" aria-label="Create a target bot"><h3>Create a bot</h3>
      <p>The bot buys the amount of the coin as soon as it starts, then sells everything when the price reaches the target profit and stops. There is no stop loss: if the price falls, the position stays open until the target is reached or you close it.</p>
      {error && <p role="alert" className="error-banner">{error}</p>}
      <form className="portfolio-form" key={newMode} onSubmit={createTarget}>
        <label>Trading mode<select value={newMode} onChange={e => setNewMode(e.target.value as 'paper' | 'sandbox')}><option value="paper">Paper USD</option><option value="sandbox">Binance Spot Testnet</option></select></label>
        <SymbolPicker label={`Coin (${QUOTE(newMode)} pair)`} options={COINS} value={coin} onChange={setCoin} />
        {newMode === 'paper' && portfolios.isSuccess && !portfolios.data.length && <p role="alert">Create a paper portfolio in Portfolio &amp; risk first.</p>}
        {newMode === 'sandbox' && connections.isSuccess && !testnet.length && <p role="alert">Add a Binance Spot Testnet connection in Exchanges first.</p>}
        {newMode === 'sandbox' && testnet.length > 1 && <label>Testnet connection<select name="connection" required>{testnet.map(c => <option key={c.connection_id} value={c.connection_id}>{c.label}</option>)}</select></label>}
        <TargetFields mode={newMode} />
        <button className="primary-button" disabled={busy || (newMode === 'paper' ? !portfolios.data?.length : !testnet.length)}>Create and start bot</button>
      </form>
    </section>
    <section aria-label="Your bots" className="bot-list">
      <h3>Your bots{bots.data ? ` (${bots.data.length})` : ''}</h3>
      {bots.isPending && <p role="status">Loading bots…</p>}
      {bots.isSuccess && !bots.data.length && <p className="muted">No bots yet. Create one above.</p>}
      {bots.data?.map(b => <BotCard key={b.bot_id} request={request} summary={b} cacheKey={key} refresh={refresh} />)}
    </section>
  </section>
}
