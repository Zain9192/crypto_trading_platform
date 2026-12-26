import os
from datetime import datetime, timezone
from decimal import Decimal as D
from pathlib import Path
from uuid import uuid4

import psycopg
import pytest
from psycopg.conninfo import make_conninfo
from psycopg.rows import dict_row
from pydantic import ValidationError

from app.market.schemas import MarketAsset
from app.portfolio.risk import PortfolioError
from app.portfolio.schemas import PortfolioCreate
from app.portfolio.service import PortfolioService
from app.trading.contracts import BotConfig
from app.trading.engine import TradingEngine
from app.trading.execution import target_quantity
from app.trading.repository import TradingRepository
from app.trading.service import TradingService

PAPER = {'mode': 'paper', 'portfolio_id': 1, 'symbol': 'BTC/USD', 'strategy': 'target', 'enabled': True,
         'order_value': '100', 'take_profit_pct': '5'}


# ------------------------------------------------------------------ contract rules
def test_target_bot_needs_only_amount_and_target():
    config = BotConfig.model_validate(PAPER)
    assert (config.order_value, config.take_profit_pct, config.stop_loss_pct, config.order_amount) == (D('100'), D('5'), None, None)


@pytest.mark.parametrize('change, message', [
    ({'order_value': None}, 'require an amount in USD'),
    ({'take_profit_pct': None}, 'target profit percentage'),
    ({'stop_loss_pct': '5'}, 'no stop loss'),
])
def test_target_bot_rules(change, message):
    with pytest.raises(ValidationError, match=message):
        BotConfig.model_validate({**PAPER, **change})


def test_testnet_target_amount_must_fit_the_order_value_limits():
    sandbox = {**PAPER, 'mode': 'sandbox', 'portfolio_id': None, 'connection_id': str(uuid4()), 'symbol': 'BTC/USDT'}
    with pytest.raises(ValidationError, match='require an amount in USDT'):
        BotConfig.model_validate({**sandbox, 'order_value': None})
    with pytest.raises(ValidationError, match='within the minimum and maximum'):
        BotConfig.model_validate({**sandbox, 'order_value': '5000'})
    assert BotConfig.model_validate({**sandbox, 'order_value': '5000', 'max_quote_per_order': '5000'}).order_value == D('5000')


def test_prediction_bots_still_need_asset_units():
    with pytest.raises(ValidationError, match='asset amount per buy'):
        BotConfig.model_validate({'mode': 'paper', 'portfolio_id': 1, 'symbol': 'BTC/USD'})
    assert BotConfig.model_validate({'mode': 'paper', 'portfolio_id': 1, 'symbol': 'BTC/USD', 'order_amount': '0.001'}).strategy == 'prediction'


def test_target_quantity_spends_at_most_the_amount():
    assert target_quantity(D('100'), D('50000')) == D('0.002')
    assert target_quantity(D('100'), D('30000')) == D('0.00333333')  # rounded down, never over the amount
    assert target_quantity(D('100'), D('30000')) * D('30000') <= D('100')
    with pytest.raises(PortfolioError, match='too small'):
        target_quantity(D('0.00000001'), D('50000'))


# ------------------------------------------------------------------ paper trade flow (real PostgreSQL)
DSN = os.getenv('PREDICTION_TEST_DSN')
needs_db = pytest.mark.skipif(not DSN, reason='Disposable PostgreSQL required')


@pytest.fixture
def db():
    schema = 'qa_' + uuid4().hex
    with psycopg.connect(DSN, autocommit=True) as c:
        c.execute(psycopg.sql.SQL('CREATE SCHEMA {}').format(psycopg.sql.Identifier(schema)))
    dsn = make_conninfo(DSN, options=f'-c search_path={schema}')
    with psycopg.connect(dsn) as c:
        for path in sorted((Path(__file__).resolve().parents[3] / 'database/postgres').glob('*.sql')):
            c.execute(path.read_text())
        c.execute("INSERT INTO users(username,email,password_hash,role,is_email_verified) VALUES ('t','t@example.test','unused','trader',true)")
    yield dsn
    with psycopg.connect(DSN, autocommit=True) as c:
        c.execute(psycopg.sql.SQL('DROP SCHEMA {} CASCADE').format(psycopg.sql.Identifier(schema)))


def quote(price):
    return MarketAsset(id='bitcoin', symbol='btc', name='Bitcoin', current_price=price, last_updated=datetime.now(timezone.utc))


def setup_bot(db, cash='1000', value='100', target='5'):
    repo = TradingRepository(db)
    portfolio = PortfolioService(repo, None).create(1, PortfolioCreate(initial_cash=D(cash)))['portfolio_id']
    bot = repo.create(1, BotConfig.model_validate({**PAPER, 'portfolio_id': portfolio, 'order_value': value, 'take_profit_pct': target}))
    with psycopg.connect(db) as c:  # the worker heartbeat is not part of this test
        c.execute("UPDATE trading_bots SET state='running' WHERE bot_id=%s", (bot['bot_id'],))
    return repo, TradingEngine(repo), bot['bot_id'], portfolio


def tick(repo, engine, bot_id, price):
    with psycopg.connect(repo.dsn, row_factory=dict_row) as c:
        c.execute('UPDATE trading_bots SET next_run_at=now() WHERE bot_id=%s', (bot_id,))
        revision = c.execute('SELECT revision FROM trading_bots WHERE bot_id=%s', (bot_id,)).fetchone()['revision']
    return engine.tick(1, bot_id, revision, quote(price))


def bot(repo, bot_id):
    return repo.get(1, bot_id)


@needs_db
def test_buys_on_start_holds_on_any_loss_and_closes_at_target(db):
    repo, engine, bot_id, portfolio = setup_bot(db)
    # Start: buys $100 at 50,000 -> 0.002 BTC, target 52,500, no stop loss (the portfolio's 5% default is ignored).
    assert tick(repo, engine, bot_id, 50000)['status'] == 'filled'
    position = bot(repo, bot_id)['position']
    assert (position['quantity'], position['entry_price'], position['take_profit_price'], position['stop_loss_price']) == \
        (D('0.002'), D('50000'), D('52500'), None)
    # A 60% drop never sells, and the AI is never consulted.
    assert tick(repo, engine, bot_id, 20000)['status'] == 'waiting_for_target'
    falling = bot(repo, bot_id)
    assert falling['last_price'] == D('20000')
    assert (falling['position']['invested'], falling['position']['market_value'], falling['position']['unrealized_pnl']) ==         (D('100'), D('40'), D('-60'))
    assert tick(repo, engine, bot_id, 52499.99)['status'] == 'waiting_for_target'
    assert bot(repo, bot_id)['position'] is not None
    # Target reached: sells everything and the bot stops.
    assert tick(repo, engine, bot_id, 52600)['status'] == 'filled'
    done = bot(repo, bot_id)
    assert (done['position'], done['state'], done['last_result']) == (None, 'stopped', 'target_reached')
    with psycopg.connect(db, row_factory=dict_row) as c:
        cash = c.execute('SELECT cash_balance FROM portfolios WHERE portfolio_id=%s', (portfolio,)).fetchone()['cash_balance']
        reasons = [r['reason'] for r in c.execute('SELECT reason FROM trading_decisions WHERE bot_id=%s ORDER BY decision_id', (bot_id,))]
    assert cash == D('1005.2')  # 1000 - 100 + 0.002 * 52600
    assert reasons == ['target_entry', 'take_profit']
    assert done['realized_pnl'] == {'realized_pnl': D('5.2')}
    (trade,) = done['trades']
    assert (trade['entry_price'], trade['exit_price'], trade['invested'], trade['proceeds'], trade['pnl'], trade['pnl_pct'], trade['reason']) ==         (D('50000'), D('52600'), D('100'), D('105.2'), D('5.2'), D('5.2'), 'take_profit')


@needs_db
def test_starting_again_opens_a_new_trade(db):
    repo, engine, bot_id, _ = setup_bot(db)
    tick(repo, engine, bot_id, 50000)
    tick(repo, engine, bot_id, 53000)
    assert bot(repo, bot_id)['state'] == 'stopped'
    with psycopg.connect(db) as c:
        c.execute("INSERT INTO trading_worker_heartbeat(worker_id) VALUES ('qa')")
    TradingService(repo).control(1, bot_id, 'start')
    assert tick(repo, engine, bot_id, 40000)['status'] == 'filled'
    again = bot(repo, bot_id)
    assert again['position']['quantity'] == D('0.0025')
    assert len(again['trades']) == 1  # the open trade is not counted until it closes


@needs_db
def test_a_rejected_buy_stops_the_bot_with_the_reason(db):
    repo, engine, bot_id, _ = setup_bot(db, cash='50', value='100')
    assert tick(repo, engine, bot_id, 50000)['status'] == 'skipped'
    failed = bot(repo, bot_id)
    assert (failed['state'], failed['last_result'], failed['last_error'], failed['position']) == \
        ('error', 'entry_rejected', 'Insufficient available cash', None)


@needs_db
def test_manual_close_still_works_without_a_stop_loss(db):
    repo, engine, bot_id, _ = setup_bot(db)
    tick(repo, engine, bot_id, 50000)
    with psycopg.connect(db) as c:
        c.execute("UPDATE trading_bots SET state='stopped' WHERE bot_id=%s", (bot_id,))
    revision = bot(repo, bot_id)['revision']
    assert engine.tick(1, bot_id, revision, quote(45000), close=True)['status'] == 'filled'
    assert bot(repo, bot_id)['position'] is None
