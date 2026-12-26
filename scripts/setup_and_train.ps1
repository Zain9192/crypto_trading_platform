<#
.SYNOPSIS
  Starts the platform and trains the AI models (docs/DEMO_WORKFLOW.md Parts A and B), checking every step.

.DESCRIPTION
  Steps: pre-checks -> docker compose up -> services running -> backend health -> migrations
  -> market history ready -> train models -> verify active models -> summary.
  Never deletes Docker volumes: existing data and trained models are kept.
  Full guide: docs/SETUP_SCRIPT.md

.EXAMPLE
  .\scripts\setup_and_train.ps1                          # full run
.EXAMPLE
  .\scripts\setup_and_train.ps1 -SkipBuild -SkipTraining # quick start only
.EXAMPLE
  .\scripts\setup_and_train.ps1 -Coins BTC,ETH -Intervals 1h,1d -Retrain
#>
#Requires -Version 5.1
[CmdletBinding()]
param(
  [string[]]$Coins = @('BTC','ETH','BNB','XRP','SOL','TRX','ZEC','DOGE','LINK','ADA','XLM','NEAR','BCH','LTC','AVAX','UNI','HBAR','AAVE','PAXG','USDC'),
  [string[]]$Intervals = @('1h','4h','1d','1w'),
  [switch]$SkipBuild,
  [switch]$SkipTraining,
  [switch]$Retrain,
  [ValidateRange(1, 600)][int]$HistoryTimeoutMinutes = 30,
  [ValidateRange(30, 3600)][int]$ServiceTimeoutSeconds = 300,
  [string]$LogDir = (Join-Path $env:USERPROFILE 'crypto-training-logs'),
  [ValidateRange(300, 5000)][int]$Limit = 1000,
  [ValidateRange(1, 500)][int]$Lookback = 20,
  [ValidateRange(1, 1000)][int]$Epochs = 10,
  [ValidateRange(1, 5000)][int]$Trees = 100
)

$ErrorActionPreference = 'Stop'
$MinCandles = 300          # training needs 300+ continuous candles
$IntervalMs = @{ '1h' = 3600000; '4h' = 14400000; '1d' = 86400000; '1w' = 604800000 }
$RequiredTables = @('admin_audit', 'verification_email_outbox', 'ml_models')
$MinTables = 27

# "-Coins BTC,ETH" arrives as one string under "powershell -File"; accept commas or spaces either way.
$Coins = @($Coins | ForEach-Object { $_ -split '[,\s]+' } | Where-Object { $_ } | ForEach-Object { $_.ToUpperInvariant() } | Select-Object -Unique)
# PowerShell parses an unquoted 1d as the decimal number 1, so "-Intervals 1h,1d" arrives as '1h','1'.
$Intervals = @($Intervals | ForEach-Object { $_ -split '[,\s]+' } | Where-Object { $_ } | ForEach-Object { $v = "$_".ToLowerInvariant(); if ($v -eq '1') { '1d' } else { $v } } | Select-Object -Unique)
foreach ($i in $Intervals) { if (-not $IntervalMs.ContainsKey($i)) { Write-Host "Unknown interval '$i'. Use 1h, 4h, 1d or 1w (1M cannot be trained)." -ForegroundColor Red; exit 1 } }
foreach ($c in $Coins) { if ($c -notmatch '^[A-Z0-9]{2,15}$') { Write-Host "Invalid coin symbol '$c'." -ForegroundColor Red; exit 1 } }
$Pairs = @(foreach ($c in $Coins) { foreach ($i in $Intervals) { "$c $i" } })

# ---------------------------------------------------------------- helpers
$Results = New-Object System.Collections.Generic.List[object]

function Write-Banner([string]$Text) { Write-Host ''; Write-Host "=== $Text ===" -ForegroundColor Cyan }
function Write-Ok([string]$Text) { Write-Host "  [ OK ] $Text" -ForegroundColor Green }
function Write-Warn([string]$Text) { Write-Host "  [WARN] $Text" -ForegroundColor Yellow }
function Write-Fail([string]$Text) { Write-Host "  [FAIL] $Text" -ForegroundColor Red }
function Write-Info([string]$Text) { Write-Host "         $Text" }

# Runs docker with stderr merged into the output; never throws on a non-zero exit code.
function Invoke-Docker([string[]]$Arguments) {
  $previous = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  try {
    $output = & docker @Arguments 2>&1 | ForEach-Object { "$_" }
    return [pscustomobject]@{ Code = $LASTEXITCODE; Lines = @($output); Text = ($output -join "`n") }
  } finally { $ErrorActionPreference = $previous }
}

# Runs one step, records it in the summary. A step returns @{ Status = 'OK'|'WARN'|'SKIP'; Detail = '...' } or throws.
function Invoke-Step([string]$Name, [scriptblock]$Body, [switch]$Fatal) {
  Write-Banner $Name
  $clock = [Diagnostics.Stopwatch]::StartNew()
  try { $r = & $Body } catch {
    # Only steps 0-4 can fail the run; a problem in steps 5-7 is reported and the run carries on.
    $r = @{ Status = $(if ($Fatal) { 'FAIL' } else { 'WARN' }); Detail = $_.Exception.Message }
    if ($Fatal) { Write-Fail $r.Detail } else { Write-Warn $r.Detail }
  }
  $clock.Stop()
  $Results.Add([pscustomobject]@{ Step = $Name; Status = $r.Status; Time = ('{0:mm\:ss}' -f $clock.Elapsed); Detail = $r.Detail })
  if ($Fatal -and $r.Status -eq 'FAIL') { Show-Summary; exit 1 }
  return $r
}

function Show-Summary {
  Write-Banner 'Summary'
  $Results | Format-Table -AutoSize -Wrap Step, Status, Time, Detail | Out-String -Width 200 | Write-Host
  Write-Host "Full log: $TranscriptPath"
}

function Read-DotEnv([string]$Path) {
  $values = @{}
  foreach ($line in Get-Content -LiteralPath $Path) {
    if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$') {
      $values[$Matches[1]] = $Matches[2].Trim('"').Trim("'")
    }
  }
  return $values
}

function Invoke-Sql([string]$Sql) {
  $r = Invoke-Docker @('compose', 'exec', '-T', 'postgres', 'psql', '-U', $PgUser, '-d', $PgDb, '-At', '-v', 'ON_ERROR_STOP=1', '-c', $Sql)
  if ($r.Code -ne 0) { throw "psql failed: $($r.Text)" }
  return @($r.Lines | Where-Object { $_ -and $_ -notmatch '^(psql|time=|level=)' })
}

function Get-ActiveModelPairs {
  return @(Invoke-Sql "select distinct symbol || ' ' || timeframe from ml_models where is_active")
}

# Same rule as the trainer: the latest $Limit candles must hold $MinCandles+ with no gaps.
function Get-HistoryStatus {
  $coinList = ($Coins | ForEach-Object { "'$_'" }) -join ','
  $ivList = ($Intervals | ForEach-Object { "'$_':$($IntervalMs[$_])" }) -join ','
  $js = "const coins=[$coinList]; const ivs={$ivList}; coins.forEach(s=>{ Object.keys(ivs).forEach(i=>{ const t=db.market_data.find({symbol:s,interval:i},{timestamp:1,_id:0}).sort({timestamp:-1}).limit($Limit).toArray().map(x=>+x.timestamp); let g=0; for(let k=1;k<t.length;k++){ if(t[k-1]-t[k]!==ivs[i]) g++; } const st=t.length<$MinCandles?'LOW':(g?'GAPS':'OK'); print('ROW|'+s+'|'+i+'|'+t.length+'|'+st); }); });"
  $r = Invoke-Docker @('compose', 'exec', '-T', 'mongodb', 'mongosh', $MongoDb, '--quiet', '--eval', $js)
  if ($r.Code -ne 0) { throw "mongosh failed: $($r.Text)" }
  $rows = @{}
  foreach ($line in $r.Lines) {
    if ($line -match '^ROW\|([^|]+)\|([^|]+)\|(\d+)\|(OK|LOW|GAPS)$') { $rows["$($Matches[1]) $($Matches[2])"] = [pscustomobject]@{ Count = [int]$Matches[3]; Status = $Matches[4] } }
  }
  if ($rows.Count -ne $Pairs.Count) { throw "History check returned $($rows.Count) of $($Pairs.Count) pairs. Output: $($r.Text)" }
  return $rows
}

function Show-HistoryTable($Rows) {
  foreach ($c in $Coins) {
    $cells = foreach ($i in $Intervals) { $x = $Rows["$c $i"]; ("{0}={1}" -f $i, $x.Count).PadRight(9) + $x.Status.PadRight(5) }
    Write-Info ($c.PadRight(6) + ($cells -join ' '))
  }
}

# ---------------------------------------------------------------- start
$ProjectRoot = Split-Path -Parent $PSScriptRoot
Push-Location $ProjectRoot
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$TranscriptPath = Join-Path $LogDir ("setup-{0:yyyyMMdd-HHmmss}.log" -f (Get-Date))
try { Start-Transcript -Path $TranscriptPath | Out-Null } catch { $TranscriptPath = '(transcript unavailable)' }
$exitCode = 1

try {
  Write-Host "Project : $ProjectRoot"
  Write-Host "Pairs   : $($Coins.Count) coins x $($Intervals.Count) intervals = $($Pairs.Count)"
  Write-Host ("Mode    : {0}, {1}, {2}" -f ($(if ($SkipBuild) { 'no rebuild' } else { 'rebuild images' })), ($(if ($SkipTraining) { 'no training' } else { 'train' })), ($(if ($Retrain) { 'retrain all' } else { 'skip trained' })))
  Write-Host "Logs    : $LogDir"

  # 0. Pre-checks -------------------------------------------------------
  Invoke-Step '0. Pre-checks' -Fatal {
    if (-not (Get-Command docker -ErrorAction SilentlyContinue)) { throw 'docker is not installed or not on PATH. Install Docker Desktop.' }
    $info = Invoke-Docker @('info', '--format', '{{.ServerVersion}}')
    if ($info.Code -ne 0) { throw 'Docker engine is not running. Start Docker Desktop and wait for "Engine running".' }
    Write-Ok "Docker engine $($info.Lines[-1])"
    $compose = Invoke-Docker @('compose', 'version', '--short')
    if ($compose.Code -ne 0) { throw 'docker compose is not available.' }
    Write-Ok "Docker Compose $($compose.Lines[-1])"

    if (-not (Test-Path -LiteralPath '.env')) { throw '.env not found. Copy .env.example to .env and fill in the secrets (see README).' }
    $script:DotEnv = Read-DotEnv (Join-Path $ProjectRoot '.env')
    $jwt = [string]$DotEnv['JWT_SECRET_KEY']
    if ($jwt.Length -lt 32 -or $jwt -like 'replace-with*') { throw 'JWT_SECRET_KEY in .env must be a real secret of at least 32 characters.' }
    $auth = [string]$DotEnv['AUTH_DATA_ENCRYPTION_KEY']
    if (-not $auth -or $auth -like 'replace-with*') { throw 'AUTH_DATA_ENCRYPTION_KEY in .env must be a Fernet key (see README).' }
    Write-Ok '.env has JWT_SECRET_KEY and AUTH_DATA_ENCRYPTION_KEY'
    $status = 'OK'
    if (-not $DotEnv['EXCHANGE_ENCRYPTION_KEY']) { Write-Warn 'EXCHANGE_ENCRYPTION_KEY is empty: saving exchange connections will not work.'; $status = 'WARN' }

    $script:PgUser = if ($DotEnv['POSTGRES_USER']) { $DotEnv['POSTGRES_USER'] } else { 'crypto_user' }
    $script:PgDb = if ($DotEnv['POSTGRES_DB']) { $DotEnv['POSTGRES_DB'] } else { 'crypto_trading' }
    $script:MongoDb = if ($DotEnv['MONGO_DB']) { $DotEnv['MONGO_DB'] } else { 'crypto_market' }
    $port = if ($DotEnv['BACKEND_PORT']) { $DotEnv['BACKEND_PORT'] } else { '8000' }
    $prefix = if ($DotEnv['API_V1_PREFIX']) { $DotEnv['API_V1_PREFIX'] } else { '/api/v1' }
    $script:HealthUrl = "http://localhost:$port$prefix/health"
    @{ Status = $status; Detail = "Docker running, .env valid (db $PgDb, user $PgUser)" }
  } | Out-Null

  # 1. Start the stack --------------------------------------------------
  Invoke-Step '1. Start stack' -Fatal {
    $composeArgs = @('compose', 'up', '-d')
    if (-not $SkipBuild) { $composeArgs += '--build' }
    Write-Info "docker $($composeArgs -join ' ')"
    $previous = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    try { & docker @composeArgs | Out-Host; $code = $LASTEXITCODE } finally { $ErrorActionPreference = $previous }
    if ($code -ne 0) { throw "docker compose up failed (exit $code). Read the error above." }
    Write-Ok 'docker compose up finished'
    @{ Status = 'OK'; Detail = $(if ($SkipBuild) { 'Started existing images' } else { 'Images rebuilt and started' }) }
  } | Out-Null

  # 2. Services running -------------------------------------------------
  Invoke-Step '2. Services running' -Fatal {
    $expected = @((Invoke-Docker @('compose', 'config', '--services')).Lines | Where-Object { $_ -match '^[a-z0-9_-]+$' })
    $deadline = (Get-Date).AddSeconds($ServiceTimeoutSeconds)
    do {
      $ps = Invoke-Docker @('compose', 'ps', '-a', '--format', 'json')
      $json = ($ps.Lines | Where-Object { $_ -match '^\s*[\[{]' }) -join "`n"
      $items = @()
      if ($json.TrimStart().StartsWith('[')) { $items = @($json | ConvertFrom-Json | ForEach-Object { $_ }) }
      else { $items = @($ps.Lines | Where-Object { $_ -match '^\s*{' } | ForEach-Object { $_ | ConvertFrom-Json }) }
      $notReady = @(foreach ($svc in $expected) {
        $c = $items | Where-Object { $_.Service -eq $svc } | Select-Object -First 1
        if (-not $c) { "$svc (missing)" }
        elseif ($c.State -ne 'running') { "$svc ($($c.State))" }
        elseif ($c.Health -and $c.Health -ne 'healthy') { "$svc ($($c.Health))" }
      })
      if (-not $notReady) { break }
      Write-Info "Waiting for: $($notReady -join ', ')"
      Start-Sleep -Seconds 5
    } while ((Get-Date) -lt $deadline)
    if ($notReady) { throw "Not running after $ServiceTimeoutSeconds s: $($notReady -join ', '). Check: docker compose logs <service>" }
    Write-Ok "$($expected.Count) services running: $($expected -join ', ')"
    @{ Status = 'OK'; Detail = "$($expected.Count)/$($expected.Count) services running" }
  } | Out-Null

  # 3. Backend health ---------------------------------------------------
  Invoke-Step '3. Backend health' -Fatal {
    $deadline = (Get-Date).AddSeconds($ServiceTimeoutSeconds); $last = ''
    do {
      try {
        $h = Invoke-RestMethod -Uri $HealthUrl -TimeoutSec 5 -UseBasicParsing
        if ($h.status -eq 'ok') { Write-Ok "$HealthUrl -> status ok ($($h.environment))"; return @{ Status = 'OK'; Detail = "Backend healthy ($($h.environment))" } }
        $last = "status '$($h.status)'"
      } catch { $last = $_.Exception.Message }
      Write-Info "Waiting for backend: $last"
      Start-Sleep -Seconds 5
    } while ((Get-Date) -lt $deadline)
    throw "Backend not healthy at $HealthUrl after $ServiceTimeoutSeconds s ($last). Check: docker compose logs backend"
  } | Out-Null

  # 4. Migrations -------------------------------------------------------
  Invoke-Step '4. Migrations' -Fatal {
    $tables = @(Invoke-Sql "select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'")
    $missing = @($RequiredTables | Where-Object { $tables -notcontains $_ })
    if ($missing) { throw "Missing tables: $($missing -join ', '). The postgres volume is older than the migrations: apply database/postgres/*.sql in order (README)." }
    if ($tables.Count -lt $MinTables) { throw "Only $($tables.Count) tables (expected $MinTables+). Apply missing migrations from database/postgres (README)." }
    Write-Ok "$($tables.Count) tables, including $($RequiredTables -join ', ')"
    # Postgres runs database/postgres/*.sql only on a new volume. 014 is idempotent, so apply it to older volumes.
    $detail = "$($tables.Count) tables present"
    $google = @(Invoke-Sql "select 1 from information_schema.columns where table_schema = 'public' and table_name = 'users' and column_name = 'google_sub'")
    if (-not $google) {
      # Comment lines are dropped: Windows PowerShell 5.1 mangles double quotes in native arguments.
      $sql = (Get-Content -LiteralPath (Join-Path $ProjectRoot 'database/postgres/014_google_signin.sql') | Where-Object { $_ -notmatch '^\s*--' }) -join ' '
      Invoke-Sql $sql | Out-Null
      Write-Ok 'Applied 014_google_signin.sql (Google sign-in column)'
      $detail += '; applied 014'
    }
    @{ Status = 'OK'; Detail = $detail }
  } | Out-Null

  # Which pairs need training? (decides whether step 5 waits)
  $script:Active = @()
  try { $script:Active = Get-ActiveModelPairs } catch { Write-Warn "Could not read active models: $($_.Exception.Message)" }
  $ToTrain = @(if ($Retrain) { $Pairs } else { $Pairs | Where-Object { $Active -notcontains $_ } })

  # 5. Market history ---------------------------------------------------
  $script:History = $null
  Invoke-Step '5. Market history' {
    $wait = (-not $SkipTraining) -and $ToTrain.Count -gt 0
    if (-not $wait) { Write-Info $(if ($SkipTraining) { '-SkipTraining: checking once, not waiting.' } else { 'Every pair already has an active model: checking once, not waiting.' }) }
    $deadline = (Get-Date).AddMinutes($HistoryTimeoutMinutes)
    while ($true) {
      $rows = Get-HistoryStatus
      $ok = @($rows.Values | Where-Object Status -eq 'OK').Count
      $low = @($Pairs | Where-Object { $rows[$_].Status -eq 'LOW' })
      $gaps = @($Pairs | Where-Object { $rows[$_].Status -eq 'GAPS' })
      # Only LOW can improve by waiting; GAPS needs a fix, so stop waiting when no pair we train is LOW.
      $lowToTrain = @($low | Where-Object { $ToTrain -contains $_ })
      if (-not $wait -or -not $lowToTrain -or (Get-Date) -ge $deadline) { break }
      Write-Info ("Ready {0}/{1}, still backfilling {2} (e.g. {3}). Rechecking in 60 s; gives up at {4:HH:mm}." -f $ok, $Pairs.Count, $low.Count, (($low | Select-Object -First 4) -join ', '), $deadline)
      Start-Sleep -Seconds 60
    }
    $script:History = $rows
    Show-HistoryTable $rows
    Write-Info "Ready to train: $ok / $($Pairs.Count)   (OK = $MinCandles+ candles and no gaps in the latest $Limit)"
    $gaps1h = @($gaps | Where-Object { $_ -like '* 1h' })
    if ($gaps1h) { Write-Warn "GAPS on 1h ($($gaps1h -join ', ')): set MARKET_HISTORY_CANDLE_LIMIT=1000 in .env, run 'docker compose up -d market-ingestion', wait ~20 min, rerun this script." }
    if ($gaps) { Write-Warn "Not trainable now (gaps): $($gaps -join ', ')$(if ($gaps -contains 'USDC 1w') { '  - USDC 1w is a gap in Binance data and cannot be fixed' })" }
    if ($low) { Write-Warn "Still backfilling (LOW): $($low -join ', ')$(if ($wait) { " after $HistoryTimeoutMinutes min. Rerun later, or raise -HistoryTimeoutMinutes." })" }
    if ($ok -eq $Pairs.Count) { Write-Ok "All $ok pairs ready" }
    @{ Status = $(if ($ok -eq $Pairs.Count) { 'OK' } else { 'WARN' }); Detail = "Ready $ok/$($Pairs.Count); LOW $($low.Count); GAPS $($gaps.Count)" }
  } | Out-Null

  # 6. Train ------------------------------------------------------------
  $Failed = @(); $NotReady = @(); $Missing = @()
  Invoke-Step '6. Train models' {
    if ($SkipTraining) { Write-Info 'Skipped (-SkipTraining).'; return @{ Status = 'SKIP'; Detail = '-SkipTraining' } }
    $skipped = $Pairs.Count - $ToTrain.Count
    if ($skipped -gt 0) { Write-Info "$skipped pair(s) already have an active model and are skipped (use -Retrain to retrain them)." }
    if (-not $ToTrain) { Write-Ok 'Nothing to train.'; return @{ Status = 'OK'; Detail = "Nothing to train ($skipped already active)" } }
    $ready = @($ToTrain | Where-Object { -not $History -or $History[$_].Status -eq 'OK' })
    $script:NotReady = @($ToTrain | Where-Object { $ready -notcontains $_ })
    if ($NotReady) { Write-Warn "Not training (history not ready): $($NotReady -join ', ')" }
    $n = 0; $done = 0; $failedList = @()
    foreach ($pair in $ready) {
      $n++; $s, $i = $pair -split ' '
      $log = Join-Path $LogDir "$s-$i.log"
      $clock = [Diagnostics.Stopwatch]::StartNew()
      Write-Host ("  [{0}/{1}] {2} {3} ..." -f $n, $ready.Count, $s, $i) -NoNewline
      $previous = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
      try {
        & docker compose --profile training run --rm prediction-trainer --symbol $s --interval $i --limit $Limit --lookback $Lookback --epochs $Epochs --trees $Trees --activate 2>&1 |
          ForEach-Object { "$_" } | Out-File -FilePath $log -Encoding utf8
        $code = $LASTEXITCODE
      } finally { $ErrorActionPreference = $previous }
      $clock.Stop()
      if ($code -eq 0) { $done++; Write-Host (" done ({0:N0}s)" -f $clock.Elapsed.TotalSeconds) -ForegroundColor Green }
      else {
        $failedList += $pair
        $reason = (Get-Content -LiteralPath $log -ErrorAction SilentlyContinue | Where-Object { $_ -match 'Error|error|required|gaps' } | Select-Object -Last 1)
        Write-Host (" not trained ({0:N0}s) - {1}" -f $clock.Elapsed.TotalSeconds, $log) -ForegroundColor Yellow
        if ($reason) { Write-Info "    $($reason.Trim())" }
      }
    }
    $script:Failed = $failedList
    if ($failedList) { Write-Warn "Not trained (training failed): $($failedList -join ', '). Continuing." }
    if ($done) { Write-Ok "$done model(s) trained and activated" }
    @{ Status = $(if ($failedList -or $NotReady) { 'WARN' } else { 'OK' }); Detail = "Trained $done/$($ready.Count); failed $($failedList.Count); not ready $($NotReady.Count); already active $skipped" }
  } | Out-Null

  # 7. Verify -----------------------------------------------------------
  Invoke-Step '7. Verify models' {
    $active = Get-ActiveModelPairs
    $missing = @($Pairs | Where-Object { $active -notcontains $_ })
    $have = $Pairs.Count - $missing.Count
    Write-Info "trained | expected | missing"
    Write-Info ("{0,7} | {1,8} | {2}" -f $have, $Pairs.Count, $(if ($missing) { $missing -join ', ' } else { 'none' }))
    if (-not $missing) { Write-Ok "All $have pairs have an active model"; return @{ Status = 'OK'; Detail = "$have/$($Pairs.Count) active models" } }
    $script:Missing = $missing
    @{ Status = 'WARN'; Detail = "$have/$($Pairs.Count) active; missing: $($missing -join ', ')" }
  } | Out-Null

  Show-Summary
  # If step 7 could not read the registry, fall back to what step 6 knows.
  if (-not $Missing) { $Missing = @(@($Failed) + @($NotReady) | Where-Object { $_ }) }
  if ($Missing) {
    Write-Host "Not trained ($($Missing.Count)) - the app runs without them; their forecast cards show 'No trained model':" -ForegroundColor Yellow
    foreach ($pair in $Missing) {
      $s, $i = $pair -split ' '
      $why = if ($Failed -contains $pair) { "training failed - see $(Join-Path $LogDir "$s-$i.log")" }
        elseif ($History -and $History[$pair] -and $History[$pair].Status -ne 'OK') { "history not ready ($($History[$pair].Status)) - see step 5" }
        elseif ($SkipTraining) { 'not trained yet (-SkipTraining)' }
        else { 'no active model' }
      Write-Host ("  {0,-10} {1}" -f $pair, $why) -ForegroundColor Yellow
    }
    Write-Host "Rerun the same command later to train only these." -ForegroundColor Yellow
  }
  Write-Host "App is running: http://localhost:$(if ($DotEnv['FRONTEND_PORT']) { $DotEnv['FRONTEND_PORT'] } else { '5173' })   API docs: $($HealthUrl -replace '/api/v1/health$', '/docs')" -ForegroundColor Green
  $exitCode = 0
} finally {
  try { Stop-Transcript | Out-Null } catch { }
  Pop-Location
}
exit $exitCode
