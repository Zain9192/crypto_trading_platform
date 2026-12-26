# One-Command Setup & Training

[`scripts/setup_and_train.ps1`](../scripts/setup_and_train.ps1) runs [DEMO_WORKFLOW.md](DEMO_WORKFLOW.md) **Part A (start the stack)** and **Part B (train the AI models)** in one go, and checks the result of every command before moving on.

- Use it for a **fresh start** (empty machine) or a **daily start** (existing data and models).
- It **never deletes data**: it never runs `docker compose down -v` or removes volumes. Your Postgres, MongoDB and Redis data and trained models (`model_artifacts`) are kept.
- It is **safe to rerun**: models that already have an active version are skipped, so a rerun after a failure only trains what is missing.
- **A coin that fails to train never stops it.** The other models still train, the app keeps running, and the end of the run lists every coin/interval that was not trained and why.

---

## Contents

1. [Prerequisites](#1-prerequisites)
2. [Quick start](#2-quick-start)
3. [Which command do I run?](#3-which-command-do-i-run)
4. [All options](#4-all-options)
5. [The flow, step by step](#5-the-flow-step-by-step)
6. [Example output](#6-example-output)
7. [Logs and exit codes](#7-logs-and-exit-codes)
8. [Troubleshooting](#8-troubleshooting)

---

## 1. Prerequisites

| Requirement | How to check |
| --- | --- |
| Windows PowerShell 5.1 (built into Windows 10/11) or PowerShell 7 | `$PSVersionTable.PSVersion` |
| Docker Desktop running ("Engine running") | `docker info` |
| `.env` in the project folder, copied from `.env.example` | See the README for generating `JWT_SECRET_KEY`, `AUTH_DATA_ENCRYPTION_KEY` and `EXCHANGE_ENCRYPTION_KEY` |

If Windows refuses to run scripts ("running scripts is disabled on this system"), allow it for the current window only:

```powershell
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass
```

Or run the script through `powershell -ExecutionPolicy Bypass -File .\scripts\setup_and_train.ps1 ...` (same options).

---

## 2. Quick start

From the project folder:

```powershell
cd crypto_trading_platform
.\scripts\setup_and_train.ps1
```

That one command builds and starts all services, waits until market history is ready, trains every coin on every interval (20 × 4 = 80 models), activates them and confirms they are active.

| Situation | Time |
| --- | --- |
| Fresh start (empty volumes) | 30–60 min: 10–20 min history backfill + 15–40 min training |
| Daily start, models already trained | 1–5 min |

Keep the laptop awake during training.

---

## 3. Which command do I run?

| I want to… | Command |
| --- | --- |
| **Set up from scratch** (new machine / empty volumes) | `.\scripts\setup_and_train.ps1` |
| **Start the app only**, latest code, no training | `.\scripts\setup_and_train.ps1 -SkipTraining` |
| **Start the app only, fastest** (no image rebuild, no training) | `.\scripts\setup_and_train.ps1 -SkipBuild -SkipTraining` |
| **Start and train only missing models** | `.\scripts\setup_and_train.ps1` |
| **Retrain everything** (e.g. models are stale) | `.\scripts\setup_and_train.ps1 -Retrain` |
| **Retrain only the short intervals** (recommended daily/weekly) | `.\scripts\setup_and_train.ps1 -SkipBuild -Intervals 1h,4h -Retrain` |
| **Train a few coins only** | `.\scripts\setup_and_train.ps1 -Coins BTC,ETH,SOL` |
| **Retry failed models** | Rerun the same command — trained pairs are skipped |
| **Add a new coin** (top-50, Binance USDT pair) | `.\scripts\setup_and_train.ps1 -SkipBuild -Coins SUI -Intervals 1h,4h,1d` |
| **Wait longer for history** on a slow first start | `.\scripts\setup_and_train.ps1 -HistoryTimeoutMinutes 60` |
| **Quicker, lighter training** for a demo | `.\scripts\setup_and_train.ps1 -Epochs 5 -Trees 50` |

> `-Coins` only changes which models are **trained**. The **AI predictions** screen lists its own 20 coins (`COINS` in `frontend/src/components/PredictionsDashboard.tsx`).

---

## 4. All options

Every option is optional and can be combined.

### What to do

| Option | Default | Effect |
| --- | --- | --- |
| `-SkipBuild` | off | Runs `docker compose up -d` **without** `--build`. Faster, but code changes are not picked up. |
| `-SkipTraining` | off | Starts and checks the stack and reports market history **once** (no waiting), then skips training. Existing models stay active. |
| `-Retrain` | off | Trains every selected pair, even those with an active model. Each run activates a new version and keeps the old one for rollback. |

### What to train

| Option | Default | Effect |
| --- | --- | --- |
| `-Coins` | the 20 coins: `BTC ETH BNB XRP SOL TRX ZEC DOGE LINK ADA XLM NEAR BCH LTC AVAX UNI HBAR AAVE PAXG USDC` | Coins to check and train. Comma or space separated: `-Coins BTC,ETH`. |
| `-Intervals` | `1h,4h,1d,1w` | Intervals to check and train. Only `1h`, `4h`, `1d`, `1w` are allowed (`1M` has too few candles to train). No quotes needed: `-Intervals 1h,1d` works. |

### Training settings (passed to `prediction-trainer`)

| Option | Default | Effect |
| --- | --- | --- |
| `-Limit` | `1000` | Latest candles read per model. The history check uses the same window. |
| `-Lookback` | `20` | Candles per input sequence. |
| `-Epochs` | `10` | LSTM training epochs. |
| `-Trees` | `100` | Random Forest / XGBoost trees. |

### Timeouts and logs

| Option | Default | Effect |
| --- | --- | --- |
| `-HistoryTimeoutMinutes` | `30` | How long step 5 waits for history backfill before training whatever is ready. |
| `-ServiceTimeoutSeconds` | `300` | How long steps 2 and 3 wait for containers and the backend. |
| `-LogDir` | `%USERPROFILE%\crypto-training-logs` | Where the run log and per-model logs go. |

Built-in help: `Get-Help .\scripts\setup_and_train.ps1 -Detailed`

---

## 5. The flow, step by step

```text
 0 Pre-checks ──► 1 Start stack ──► 2 Services running ──► 3 Backend health ──► 4 Migrations
                                                                                     │
       ┌─────────────────────────────────────────────────────────────────────────────┘
       ▼
 5 Market history ──► 6 Train models ──► 7 Verify models ──► Summary
 (waits while LOW)    (skips trained)    (active count)
```

Steps 0–4 are **fatal**, because the app cannot run without them: if one fails the script stops, prints the summary and exits `1`.
Steps 5–7 **never stop the run**: a problem there (history not ready, a model that fails to train, the check itself erroring) is shown as `WARN`, the script carries on, and the run ends with the list of untrained pairs and `App is running`.

| # | Step | Runs | Passes when | On failure |
| --- | --- | --- | --- | --- |
| 0 | **Pre-checks** | `docker info`, `docker compose version`, reads `.env` | Docker engine running; `.env` exists; `JWT_SECRET_KEY` is 32+ characters; `AUTH_DATA_ENCRYPTION_KEY` is set. Warns if `EXCHANGE_ENCRYPTION_KEY` is empty. Reads `POSTGRES_USER`, `POSTGRES_DB`, `MONGO_DB`, `BACKEND_PORT` from `.env`. | Stops with the exact fix |
| 1 | **Start stack** | `docker compose up -d --build` (no `--build` with `-SkipBuild`) | Exit code 0 | Stops; the Docker error is shown above |
| 2 | **Services running** | `docker compose ps -a` every 5 s | All 8 services `running` and postgres `healthy` | Stops after `-ServiceTimeoutSeconds`, listing services that are not up |
| 3 | **Backend health** | `GET http://localhost:8000/api/v1/health` every 5 s | `"status":"ok"` | Stops after `-ServiceTimeoutSeconds` |
| 4 | **Migrations** | SQL count of tables in Postgres; applies `014_google_signin.sql` if `users.google_sub` is missing | 27+ tables, including `admin_audit`, `verification_email_outbox`, `ml_models` | Stops: the volume is older than the migrations |
| 5 | **Market history** | The Part B Step 1 MongoDB check | Every selected pair has 300+ continuous candles (`OK`). Rechecks every 60 s **while any pair still to be trained is `LOW`**. With `-SkipTraining`, or when everything is already trained, it checks once. | `WARN`: prints the table, the `GAPS` fix and still-`LOW` pairs; training continues with the ready pairs |
| 6 | **Train models** | `docker compose --profile training run --rm prediction-trainer --symbol <COIN> --interval <IV> --limit 1000 --lookback 20 --epochs 10 --trees 100 --activate`, one per pair | Exit code 0 per model | `WARN`: that pair is shown as `not trained` with its log path and last error line; the others continue |
| 7 | **Verify models** | SQL: active models in `ml_models` | Every selected pair has an active model | `WARN`, listing the missing pairs |

### Which pairs get trained (step 6)

```text
selected pairs (Coins × Intervals)
   └─ minus pairs with an active model   (unless -Retrain)
        └─ minus pairs not OK in step 5  (LOW or GAPS: reported as "not ready")
             = trained now
```

### History statuses (step 5)

| Status | Meaning | What to do |
| --- | --- | --- |
| `OK` | 300+ continuous candles in the latest `-Limit` | Ready |
| `LOW` | Ingestion is still backfilling (fresh setup: 10–20 min) | The script waits; if it times out, rerun later or raise `-HistoryTimeoutMinutes` |
| `GAPS` on `1h` | The stack was off for 3+ weeks and ingestion only refetches the latest 500 candles | Set `MARKET_HISTORY_CANDLE_LIMIT=1000` in `.env`, run `docker compose up -d market-ingestion`, wait ~20 min, rerun |
| `GAPS` on `USDC 1w` | A gap in Binance's own data | Cannot be fixed; expect **79 / 80** models |

---

## 6. Example output

Fresh start (shortened):

```text
Project : C:\Users\you\crypto_trading_platform
Pairs   : 20 coins x 4 intervals = 80
Mode    : rebuild images, train, skip trained

=== 0. Pre-checks ===
  [ OK ] Docker engine 29.8.1
  [ OK ] Docker Compose 5.5.1
  [ OK ] .env has JWT_SECRET_KEY and AUTH_DATA_ENCRYPTION_KEY

=== 2. Services running ===
         Waiting for: postgres (starting)
  [ OK ] 8 services running: postgres, mongodb, redis, backend, ...

=== 3. Backend health ===
  [ OK ] http://localhost:8000/api/v1/health -> status ok (development)

=== 4. Migrations ===
  [ OK ] 27 tables, including admin_audit, verification_email_outbox, ml_models

=== 5. Market history ===
         Ready 41/80, still backfilling 39 (e.g. BTC 1h, ETH 1h, ...). Rechecking in 60 s; gives up at 15:42.
         ...
         BTC   1h=1000   OK    4h=684    OK    1d=531    OK    1w=484    OK
         USDC  1h=1000   OK    4h=684    OK    1d=531    OK    1w=393    GAPS
         Ready to train: 79 / 80   (OK = 300+ candles and no gaps in the latest 1000)
  [WARN] Not trainable now (gaps): USDC 1w  - USDC 1w is a gap in Binance data and cannot be fixed

=== 6. Train models ===
  [WARN] Not training (history not ready): USDC 1w
  [1/79] BTC 1h ... done (34s)
  [2/79] BTC 4h ... done (21s)
  ...
  [ OK ] 79 model(s) trained and activated

=== 7. Verify models ===
         trained | expected | missing
              79 |       80 | USDC 1w

=== Summary ===
Step                 Status Time  Detail
----                 ------ ----  ------
0. Pre-checks        OK     00:01 Docker running, .env valid (db crypto_trading, user crypto_user)
1. Start stack       OK     03:12 Images rebuilt and started
2. Services running  OK     00:15 8/8 services running
3. Backend health    OK     00:05 Backend healthy (development)
4. Migrations        OK     00:01 27 tables present
5. Market history    WARN   14:03 Ready 79/80; LOW 0; GAPS 1
6. Train models      OK     31:40 Trained 79/79; failed 0; not ready 1; already active 0
7. Verify models     WARN   00:01 79/80 active; missing: USDC 1w

Not trained (1) - the app runs without them; their forecast cards show 'No trained model':
  USDC 1w    history not ready (GAPS) - see step 5
Rerun the same command later to train only these.
App is running: http://localhost:5173   API docs: http://localhost:8000/docs
```

When a model fails to train (e.g. `ETH 1d`), step 6 and the final list show:

```text
  [3/79] ETH 1d ... not trained (12s) - C:\Users\you\crypto-training-logs\ETH-1d.log
             ValueError: Stored candles contain duplicates or gaps
...
Not trained (2) - the app runs without them; their forecast cards show 'No trained model':
  ETH 1d     training failed - see C:\Users\you\crypto-training-logs\ETH-1d.log
  USDC 1w    history not ready (GAPS) - see step 5
App is running: http://localhost:5173   API docs: http://localhost:8000/docs
```

Daily start with `-SkipBuild -SkipTraining`: steps 0–4 as above, step 5 checks once, step 6 shows `SKIP`, step 7 reports the active models. Takes about a minute.

---

## 7. Logs and exit codes

| File | Contents |
| --- | --- |
| `%USERPROFILE%\crypto-training-logs\setup-<date>-<time>.log` | Full transcript of the run |
| `%USERPROFILE%\crypto-training-logs\<COIN>-<interval>.log` | One trainer run: metrics and backtest on success, the error on failure (overwritten on retrain) |

| Exit code | Meaning |
| --- | --- |
| `0` | The app is running. Some pairs may be untrained: they are listed at the end of the run |
| `1` | A fatal step (0–4) failed or an option was invalid: the app is not ready and nothing was trained |

Use it in other scripts: `.\scripts\setup_and_train.ps1 -SkipTraining; if ($LASTEXITCODE -ne 0) { ... }`

---

## 8. Troubleshooting

| Message | Cause | Fix |
| --- | --- | --- |
| `Docker engine is not running` | Docker Desktop is closed or starting | Start Docker Desktop, wait for "Engine running", rerun |
| `.env not found` | No `.env` file | `Copy-Item .env.example .env`, fill in the secrets (README) |
| `JWT_SECRET_KEY in .env must be a real secret…` | Placeholder or too short | Generate one as described in the README |
| `running scripts is disabled on this system` | Windows execution policy | `Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass` |
| `Not running after 300 s: backend (exited)` | A container crashed | `docker compose logs backend`; fix and rerun |
| `Missing tables: …` | Postgres volume created before newer migrations | Apply `database/postgres/*.sql` in order (README) |
| Step 5 stays `LOW` | Fresh setup, ingestion still backfilling | Wait; rerun the same command later |
| Step 5 `GAPS` on `1h` | Stack was off for weeks | See the [history statuses](#history-statuses-step-5) table |
| Model `not trained` – *At least 200 supervised sequences are required* | Not enough history | Wait for backfill, rerun |
| Model `not trained` – *Stored candles contain duplicates or gaps* | Gaps in history | Fix the gaps (above), rerun |
| Changes to the frontend don't show | Ran with `-SkipBuild` | Rerun without `-SkipBuild` (or `docker compose up -d --build frontend`), then hard refresh with Ctrl+Shift+R |

More known messages: [DEMO_WORKFLOW.md → F. Troubleshooting](DEMO_WORKFLOW.md#f-troubleshooting).

### What the script never does

- `docker compose down -v`, `docker volume rm` or `docker volume prune` — data and trained models are never deleted.
- Change `.env` or any project files.
- Deactivate or delete existing model versions (retraining adds a new active version; old ones stay for rollback).
