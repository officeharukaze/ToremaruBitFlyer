import crypto from 'node:crypto';
import { MARKETS, PRODUCT_CODES, floorSize, roundPrice } from '../config/markets.js';
import { getDb, getSystemConfig, saveSystemConfig, logSystemEvent } from '../db/database.js';
import { loadApiCredentials } from '../exchange/bitflyer_client.js';
import { loadCandlesFromDb, syncHistoricalCandles, updateLiveCandleInMemory } from '../exchange/historical_loader.js';
import { precomputeMarketFeatures } from '../indicators/ta.js';
import { STRATEGIES, STRATEGY_MAP, classifyMarketRegime } from '../strategies/strategies.js';
import { runPortfolioBacktest } from '../backtest/simulator.js';

function todayJstString() {
  const jst = new Date(Date.now() + 9 * 3600 * 1000);
  return jst.toISOString().slice(0, 10);
}

export class TradingEngine {
  constructor({ restClient, marketFeed }) {
    this.rest = restClient;
    this.feed = marketFeed;
    this.running = false;
    this.fastTickRunning = false;
    this.evalTickRunning = false;
    this.fastTimer = null;
    this.signalTimer = null;
    this.candleSyncTimer = null;
    this.snapshotTimer = null;

    this.strategyRuntimeStates = {};
    this.lastEvaluatedBarTs = {}; // `${strategyId}_${timeframe}` -> barTimestamp
    this.stopConfirmCounts = {};  // posId -> consecutive suspicious stop ticks
    this.selfHealStats = { healedTrades: 0, blockedAnomalousTriggers: 0, rolledBackTradeIds: [] };
    this.latestRegimeReport = { globalRegime: 'NEUTRAL', coinRegimes: {}, coinDiagnostics: {} };
    this.startedAt = Date.now();

    for (const s of STRATEGIES) {
      this.strategyRuntimeStates[s.id] = s.createInitialState ? s.createInitialState() : { cooldownUntil: {} };
    }
  }

  async init() {
    this.ensureStrategyAccounts();
    const cfg = getSystemConfig();

    // Ensure historical candles exist in DB
    const sample = loadCandlesFromDb('BTC_JPY', cfg.candleTimeframe, 300);
    if (sample.length < 220) {
      await syncHistoricalCandles({ timeframe: cfg.candleTimeframe, days: 120 });
    } else {
      // Refresh latest 2 days quickly
      await syncHistoricalCandles({ timeframe: cfg.candleTimeframe, days: 2 });
    }

    this.computeLiveDiagnostics();
    const lastHeartbeatAt = this.getLastHeartbeat();
    if (lastHeartbeatAt > 0 && Date.now() - lastHeartbeatAt >= 5 * 60 * 1000) {
      this.reconcileOfflinePositionExits(lastHeartbeatAt, cfg);
    }
    this.reconcileReservedCash(cfg);
    this.recordHeartbeat();
    this.recordEquitySnapshots();
    logSystemEvent('INFO', 'ENGINE', `自動売買エンジン初期化完了 (モード: ${cfg.mode}, 判定足: ${cfg.candleTimeframe})`);
  }

  getLastHeartbeat() {
    const db = getDb();
    const row = db.prepare(`SELECT value FROM system_settings WHERE key = 'heartbeat'`).get();
    const ts = row ? Number(row.value) : 0;
    return Number.isFinite(ts) ? ts : 0;
  }

  recordHeartbeat(now = Date.now()) {
    const db = getDb();
    db.prepare(`
      INSERT INTO system_settings (key, value, updated_at)
      VALUES ('heartbeat', ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(String(now), now);
  }

  /**
   * Reconcile open PAPER positions against historical candles that occurred while the engine was offline/restarting
   */
  reconcileOfflinePositionExits(lastHeartbeatAt, cfg = getSystemConfig()) {
    const db = getDb();
    const openPositions = db.prepare(`SELECT * FROM positions`).all();
    if (openPositions.length === 0) return 0;

    const timeframe = cfg.candleTimeframe || '1hour';
    const barMs = timeframe === '15min' ? 900000 : timeframe === '4hour' ? 14400000 : 3600000;
    let reconciledCount = 0;

    for (const pos of openPositions) {
      const effectiveMode = cfg.mode === 'LIVE' && pos.strategy_id === cfg.primaryStrategyId ? 'LIVE' : 'PAPER';
      if (effectiveMode !== 'PAPER') continue;
      if (pos.opened_at >= lastHeartbeatAt) continue;

      const bars = db.prepare(`
        SELECT timestamp, open, high, low, close
        FROM candles
        WHERE product_code = ? AND timeframe = ? AND timestamp >= ?
        ORDER BY timestamp ASC
      `).all(pos.product_code, timeframe, lastHeartbeatAt);

      if (bars.length === 0) continue;

      let curHighest = pos.highest_price;
      let curStop = pos.stop_loss;
      const diag = this.latestRegimeReport.coinDiagnostics?.[pos.product_code];
      const atrVal = diag?.atr14 || pos.avg_entry_price * 0.02;
      let closed = false;

      for (const bar of bars) {
        // 1. Check stop-loss hit first (conservative zero-lookahead ordering)
        if (curStop > 0 && bar.low <= curStop) {
          const fillPx = roundPrice(pos.product_code, Math.min(bar.open, curStop));
          this.recordSellClose(
            { ...pos, highest_price: curHighest, stop_loss: curStop },
            fillPx,
            'MARKET',
            'オフライン期間中の逆指値 / 建値ストップ約定補完',
            cfg,
            'PAPER',
            { executedAt: bar.timestamp + Math.round(barMs / 2), preAudited: true }
          );
          reconciledCount++;
          closed = true;
          break;
        }

        // 2. Check take-profit hit
        if (pos.take_profit > 0 && bar.high >= pos.take_profit) {
          const fillPx = roundPrice(pos.product_code, Math.max(bar.open, pos.take_profit));
          this.recordSellClose(
            { ...pos, highest_price: curHighest, stop_loss: curStop },
            fillPx,
            'MARKET',
            'オフライン期間中の利確ターゲット到達補完',
            cfg,
            'PAPER',
            { executedAt: bar.timestamp + Math.round(barMs / 2), preAudited: true }
          );
          reconciledCount++;
          closed = true;
          break;
        }

        // 3. Ratchet breakeven & trailing stop upward on intra-bar highs
        if (pos.breakeven_trigger_price > 0 && bar.high >= pos.breakeven_trigger_price) {
          const beStop = roundPrice(pos.product_code, pos.avg_entry_price * (1 + cfg.feeRate * 2.5));
          if (beStop > curStop) curStop = beStop;
        }
        if (bar.high > curHighest) {
          curHighest = bar.high;
          if (pos.trailing_atr_mult > 0) {
            const candidate = roundPrice(pos.product_code, curHighest - atrVal * pos.trailing_atr_mult);
            if (candidate > curStop) curStop = candidate;
          }
        }
      }

      if (!closed && (curHighest > pos.highest_price || curStop > pos.stop_loss)) {
        db.prepare(`UPDATE positions SET highest_price = ?, stop_loss = ?, updated_at = ? WHERE id = ?`)
          .run(curHighest, curStop, Date.now(), pos.id);
      }
    }
    return reconciledCount;
  }

  reconcileReservedCash(cfg = getSystemConfig()) {
    const db = getDb();
    const accounts = db.prepare(`SELECT strategy_id, reserved_cash_jpy FROM strategy_accounts`).all();
    const sumStmt = db.prepare(`
      SELECT COALESCE(SUM(size * price * ?), 0) AS expected_reserved
      FROM open_orders
      WHERE strategy_id = ? AND status = 'OPEN' AND side = 'BUY'
    `);
    const updStmt = db.prepare(`UPDATE strategy_accounts SET reserved_cash_jpy = ? WHERE strategy_id = ?`);
    for (const acc of accounts) {
      const row = sumStmt.get(1 + cfg.feeRate, acc.strategy_id);
      const expected = Number(row?.expected_reserved || 0);
      if (Math.abs(acc.reserved_cash_jpy - expected) > 1) {
        updStmt.run(expected, acc.strategy_id);
      }
    }
  }

  ensureStrategyAccounts() {
    const db = getDb();
    const cfg = getSystemConfig();
    const today = todayJstString();
    const now = Date.now();

    const selectStmt = db.prepare('SELECT * FROM strategy_accounts WHERE strategy_id = ?');
    const insertStmt = db.prepare(`
      INSERT INTO strategy_accounts (
        strategy_id, name, description, enabled, initial_capital, cash_jpy,
        reserved_cash_jpy, peak_equity, daily_start_equity, daily_reset_date,
        total_trades, winning_trades, total_fees_jpy, realized_pnl_jpy, updated_at
      ) VALUES (?, ?, ?, 1, ?, ?, 0, ?, ?, ?, 0, 0, 0, 0, ?)
    `);
    const updateMetaStmt = db.prepare(`
      UPDATE strategy_accounts SET name = ?, description = ? WHERE strategy_id = ?
    `);

    for (const strat of STRATEGIES) {
      const existing = selectStmt.get(strat.id);
      if (!existing) {
        insertStmt.run(
          strat.id,
          strat.name,
          strat.description,
          cfg.initialCapitalJpy,
          cfg.initialCapitalJpy,
          cfg.initialCapitalJpy,
          cfg.initialCapitalJpy,
          today,
          now
        );
      } else {
        updateMetaStmt.run(strat.name, strat.description, strat.id);
      }
    }
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.startedAt = Date.now();

    // Fast loop (every 5s): monitor limit fills, stop-loss, take-profit, trailing stops, risk limits
    this.fastTimer = setInterval(() => {
      this.fastTick().catch((err) => {
        logSystemEvent('ERROR', 'FAST_TICK', err.message);
      });
    }, 5000);

    // Signal evaluation loop (every 20s): evaluate closed candle bars & update diagnostics
    this.signalTimer = setInterval(() => {
      this.evaluateStrategiesTick().catch((err) => {
        logSystemEvent('ERROR', 'SIGNAL_TICK', err.message);
      });
    }, 20000);

    // Equity curve snapshot every 3 minutes
    this.snapshotTimer = setInterval(() => {
      try {
        this.recordEquitySnapshots();
      } catch {}
    }, 180000);

    // Periodic historical candle refresh every 15 minutes
    this.candleSyncTimer = setInterval(() => {
      const cfg = getSystemConfig();
      syncHistoricalCandles({ timeframe: cfg.candleTimeframe, days: 2 }).catch(() => {});
    }, 15 * 60 * 1000);

    // Run initial evaluation immediately
    this.evaluateStrategiesTick().catch(() => {});
  }

  stop() {
    this.running = false;
    if (this.fastTimer) clearInterval(this.fastTimer);
    if (this.signalTimer) clearInterval(this.signalTimer);
    if (this.snapshotTimer) clearInterval(this.snapshotTimer);
    if (this.candleSyncTimer) clearInterval(this.candleSyncTimer);
  }

  /**
   * Fast 5-second tick:
   * 0. Real-time Self-Healing Auditor: detect & auto-rollback any anomalous paper execution
   * 1. Fill/expire open LIMIT orders against verified healthy bitFlyer orderbook
   * 2. Enforce real-time intra-bar Stop-Loss (with LTP cross-check & REST verification), Take-Profit, and ATR Trailing Stop
   * 3. Enforce Daily Loss & Max Drawdown Circuit Breakers
   */
  async fastTick() {
    if (this.fastTickRunning) return;
    this.fastTickRunning = true;
    try {
      await this._runFastTickBody();
    } finally {
      this.fastTickRunning = false;
    }
  }

  async _runFastTickBody() {
    const db = getDb();
    const cfg = getSystemConfig();
    const now = Date.now();

    // 0. Record active engine heartbeat & run Real-time Self-Healing Paper Execution Auditor
    if (!this.lastHeartbeatSavedAt || now - this.lastHeartbeatSavedAt >= 30000) {
      this.lastHeartbeatSavedAt = now;
      this.recordHeartbeat(now);
    }
    this.auditAndHealPaperAnomalies(cfg);

    // 1. Process open orders
    const openOrders = db.prepare(`SELECT * FROM open_orders WHERE status = 'OPEN'`).all();
    for (const ord of openOrders) {
      if (now >= ord.expires_at) {
        await this.cancelOpenOrder(ord, '有効期限切れ自動キャンセル');
        continue;
      }

      const snap = this.feed.getSnapshot(ord.product_code);
      if (!snap || !(snap.ltp > 0)) continue;
      const quoteHealthy = this.feed.isQuoteHealthy ? this.feed.isQuoteHealthy(ord.product_code) : true;

      if (ord.mode === 'PAPER') {
        if (ord.side === 'BUY' && ord.order_type === 'LIMIT') {
          // Fill when verified healthy bestAsk <= limit price OR verified live execution traded <= limit price
          const recentLowTrade = snap.recentTrades
            .filter((t) => t.ts >= ord.created_at && Math.abs(t.price - snap.ltp) / snap.ltp <= 0.08)
            .some((t) => t.price <= ord.price);
          if ((quoteHealthy && snap.bestAsk > 0 && snap.bestAsk <= ord.price) || recentLowTrade) {
            // Resting passive Maker limit order fills at its limit price ord.price
            this.completePaperBuyFill(ord, ord.price, cfg);
          }
        } else if (ord.side === 'SELL' && ord.order_type === 'LIMIT') {
          const recentHighTrade = snap.recentTrades
            .filter((t) => t.ts >= ord.created_at && Math.abs(t.price - snap.ltp) / snap.ltp <= 0.08)
            .some((t) => t.price >= ord.price);
          if ((quoteHealthy && snap.bestBid > 0 && snap.bestBid >= ord.price) || recentHighTrade) {
            this.completePaperSellFill(ord, ord.price, cfg);
          }
        }
      } else if (ord.mode === 'LIVE' && ord.exchange_acceptance_id) {
        // Sync live order state from bitFlyer Private API
        try {
          const children = await this.rest.getChildOrders(ord.product_code, 'COMPLETED');
          const matched = Array.isArray(children)
            ? children.find((c) => c.child_order_acceptance_id === ord.exchange_acceptance_id)
            : null;
          if (matched && Number(matched.executed_size) > 0) {
            const avgPx = Number(matched.average_price) || ord.price;
            if (ord.side === 'BUY') {
              this.completePaperBuyFill({ ...ord, size: Number(matched.executed_size) }, avgPx, cfg);
            } else {
              this.completePaperSellFill({ ...ord, size: Number(matched.executed_size) }, avgPx, cfg);
            }
          }
        } catch {}
      }
    }

    // 2. Real-time Stop-Loss / Take-Profit / Trailing Stop across all open positions
    const allPositions = db.prepare(`SELECT * FROM positions`).all();
    for (const pos of allPositions) {
      let snap = this.feed.getSnapshot(pos.product_code);
      if (!snap || !(snap.ltp > 0)) continue;

      let quoteHealthy = this.feed.isQuoteHealthy ? this.feed.isQuoteHealthy(pos.product_code) : true;
      if (!quoteHealthy && this.feed.refreshProductViaRest) {
        this.selfHealStats.blockedAnomalousTriggers++;
        await this.feed.refreshProductViaRest(pos.product_code);
        snap = this.feed.getSnapshot(pos.product_code);
        quoteHealthy = this.feed.isQuoteHealthy(pos.product_code);
      }

      const checkBid = quoteHealthy && snap.bestBid > 0 ? snap.bestBid : snap.ltp;

      // Update highest price & ratchet trailing stop upward (only on verified LTP within 4% of Bid)
      if (quoteHealthy && snap.ltp > pos.highest_price) {
        const diag = this.latestRegimeReport.coinDiagnostics?.[pos.product_code];
        const atrVal = diag?.atr14 || pos.avg_entry_price * 0.02;
        let newStop = pos.stop_loss;
        if (pos.trailing_atr_mult > 0) {
          const candidate = roundPrice(pos.product_code, snap.ltp - atrVal * pos.trailing_atr_mult);
          if (candidate > newStop) newStop = candidate;
        }
        db.prepare(`
          UPDATE positions SET highest_price = ?, stop_loss = ?, updated_at = ?
          WHERE id = ?
        `).run(snap.ltp, newStop, now, pos.id);
        pos.highest_price = snap.ltp;
        pos.stop_loss = newStop;
      }

      if (pos.stop_loss > 0 && checkBid <= pos.stop_loss) {
        // Cross-check Bid against actual executed LTP so a single spoofed/corrupted board flicker never triggers a stop-out
        const ltpConfirmsStop = snap.ltp <= pos.stop_loss * 1.006;
        if (quoteHealthy && ltpConfirmsStop) {
          delete this.stopConfirmCounts[pos.id];
          await this.executeSellPosition(pos.strategy_id, pos.product_code, 'リアルタイム損切り / トレーリング決済', cfg);
          continue;
        }

        // Suspicious Bid-vs-LTP divergence -> re-verify via REST & require 2 consecutive ticks
        this.stopConfirmCounts[pos.id] = (this.stopConfirmCounts[pos.id] || 0) + 1;
        this.selfHealStats.blockedAnomalousTriggers++;
        if (this.feed.refreshProductViaRest) {
          await this.feed.refreshProductViaRest(pos.product_code);
          snap = this.feed.getSnapshot(pos.product_code);
        }
        const recheckedBid = snap.bestBid > 0 ? snap.bestBid : snap.ltp;
        if (this.stopConfirmCounts[pos.id] >= 2 && recheckedBid <= pos.stop_loss && snap.ltp <= pos.stop_loss * 1.008) {
          delete this.stopConfirmCounts[pos.id];
          await this.executeSellPosition(pos.strategy_id, pos.product_code, 'リアルタイム損切り / トレーリング決済', cfg);
          continue;
        }
        continue;
      } else {
        delete this.stopConfirmCounts[pos.id];
      }

      if (quoteHealthy && pos.take_profit > 0 && checkBid >= pos.take_profit && snap.ltp >= pos.take_profit * 0.994) {
        await this.executeSellPosition(pos.strategy_id, pos.product_code, 'リアルタイム利確ターゲット到達', cfg);
        continue;
      }

      // NotebookLM Partial Take-Profit + Automatic Breakeven Stop Ratchet
      if (
        quoteHealthy &&
        !pos.partial_done &&
        pos.partial_tp_price > 0 &&
        pos.partial_tp_ratio > 0 &&
        checkBid >= pos.partial_tp_price &&
        snap.ltp >= pos.partial_tp_price * 0.994
      ) {
        await this.executePartialSellPosition(pos, cfg);
        continue;
      }
      if (quoteHealthy && pos.breakeven_trigger_price > 0 && checkBid >= pos.breakeven_trigger_price && snap.ltp >= pos.breakeven_trigger_price * 0.994) {
        const beStop = roundPrice(pos.product_code, pos.avg_entry_price * (1 + cfg.feeRate * 2.5));
        if (beStop > pos.stop_loss) {
          db.prepare(`UPDATE positions SET stop_loss = ?, updated_at = ? WHERE id = ?`).run(beStop, now, pos.id);
          pos.stop_loss = beStop;
          logSystemEvent('INFO', 'BREAKEVEN_LOCK', `[${pos.strategy_id}] ${pos.product_code} 建値ストップ引き上げ完了 (@ ¥${beStop}・損失リスクゼロ化)`);
        }
      }
    }

    // 3. Risk Guard: Daily Reset & Drawdown Circuit Breakers
    this.checkRiskBreakers(cfg);
  }

  /**
   * Real-time Self-Healing Paper Auditor:
   * Inspects unaudited PAPER SELL executions against verified market price range (historical candles + healthy live LTP).
   * If a phantom/corrupted quote ever caused an off-market execution (>4.5% outside actual market range),
   * automatically rolls back the erroneous trade, restores the open position & account balance, and clears any false circuit-breaker halt!
   */
  auditAndHealPaperAnomalies(cfg) {
    const db = getDb();
    const now = Date.now();
    const pendingSells = db.prepare(`
      SELECT * FROM trades
      WHERE mode = 'PAPER' AND side = 'SELL' AND order_type = 'MARKET' AND audited = 0
      ORDER BY id ASC
      LIMIT 30
    `).all();

    if (pendingSells.length === 0) return;

    for (const trade of pendingSells) {
      const code = trade.product_code;
      const snap = this.feed.getSnapshot(code);
      const quoteHealthy = this.feed.isQuoteHealthy ? this.feed.isQuoteHealthy(code) : Boolean(snap?.ltp > 0);

      // Gather verified market [low, high] around trade.executed_at from 1h candles + live healthy feed
      const candleRange = db.prepare(`
        SELECT MIN(low) AS min_low, MAX(high) AS max_high, COUNT(*) AS cnt
        FROM candles
        WHERE product_code = ? AND timeframe = '1hour'
          AND timestamp BETWEEN ? AND ?
      `).get(code, trade.executed_at - 7200000, trade.executed_at + 3600000);

      let refLow = candleRange?.cnt > 0 ? Number(candleRange.min_low) : 0;
      let refHigh = candleRange?.cnt > 0 ? Number(candleRange.max_high) : 0;

      const isRecent = Math.abs(now - trade.executed_at) <= 15 * 60 * 1000;
      if (isRecent && quoteHealthy && snap.ltp > 0) {
        refLow = refLow > 0 ? Math.min(refLow, snap.ltp) : snap.ltp;
        refHigh = refHigh > 0 ? Math.max(refHigh, snap.ltp) : snap.ltp;
        for (const rt of snap.recentTrades || []) {
          if (rt.price > 0 && Math.abs(rt.price - snap.ltp) / snap.ltp <= 0.08) {
            refLow = Math.min(refLow, rt.price);
            refHigh = Math.max(refHigh, rt.price);
          }
        }
      }

      if (!(refLow > 0 && refHigh >= refLow)) {
        continue; // Wait until reference market data is available
      }

      const lowerAllowed = refLow * 0.955;
      const upperAllowed = refHigh * 1.045;

      if (trade.price < lowerAllowed || trade.price > upperAllowed) {
        this.rollbackAnomalousPaperSell(trade, { refLow, refHigh }, cfg);
        continue;
      }

      // Mark trade as verified clean once at least 10s have elapsed with healthy market confirmation
      if (now - trade.executed_at >= 10000 || (!isRecent && candleRange?.cnt > 0)) {
        db.prepare(`UPDATE trades SET audited = 1 WHERE id = ?`).run(trade.id);
      }
    }
  }

  rollbackAnomalousPaperSell(trade, { refLow, refHigh }, cfg) {
    const db = getDb();
    const now = Date.now();
    let backupPos = null;
    if (trade.position_backup_json) {
      try {
        backupPos = JSON.parse(trade.position_backup_json);
      } catch {}
    }

    if (!backupPos) {
      const lastBuy = db.prepare(`
        SELECT * FROM trades
        WHERE strategy_id = ? AND product_code = ? AND side = 'BUY' AND id < ?
        ORDER BY id DESC LIMIT 1
      `).get(trade.strategy_id, trade.product_code, trade.id);
      const entryPx = lastBuy ? lastBuy.price : refLow;
      const invested = lastBuy ? lastBuy.notional_jpy : trade.size * entryPx;
      const entryFee = lastBuy ? lastBuy.fee_jpy : invested * cfg.feeRate;
      backupPos = {
        strategy_id: trade.strategy_id,
        product_code: trade.product_code,
        size: trade.size,
        avg_entry_price: entryPx,
        invested_jpy: invested,
        entry_fee_jpy: entryFee,
        highest_price: Math.max(entryPx, refHigh),
        stop_loss: roundPrice(trade.product_code, entryPx * 0.975),
        take_profit: 0,
        trailing_atr_mult: 2.7,
        partial_tp_price: 0,
        partial_tp_ratio: 0,
        partial_done: 0,
        breakeven_trigger_price: 0,
        entry_reason: lastBuy?.reason || '[自己修復復元ポジション]',
        opened_at: lastBuy?.executed_at || (trade.executed_at - Math.round((trade.hold_minutes || 1) * 60000))
      };
    }

    const existingPos = db.prepare(
      `SELECT id FROM positions WHERE strategy_id = ? AND product_code = ?`
    ).get(trade.strategy_id, trade.product_code);

    const cashProceedsAdded = trade.notional_jpy - trade.fee_jpy;
    const wasWin = trade.net_pnl_jpy > 0 ? 1 : 0;

    db.exec('BEGIN');
    try {
      // 1. Reverse cash, fees, realized PnL, trade count, and false circuit-breaker halt on account
      db.prepare(`
        UPDATE strategy_accounts
        SET cash_jpy = cash_jpy - ?,
            total_trades = MAX(0, total_trades - 1),
            winning_trades = MAX(0, winning_trades - ?),
            total_fees_jpy = MAX(0, total_fees_jpy - ?),
            realized_pnl_jpy = realized_pnl_jpy - ?,
            halted_reason = NULL,
            updated_at = ?
        WHERE strategy_id = ?
      `).run(
        cashProceedsAdded,
        wasWin,
        trade.fee_jpy,
        trade.net_pnl_jpy,
        now,
        trade.strategy_id
      );

      // 2. Restore open position if slot is free (otherwise refund entry principal cleanly)
      if (!existingPos) {
        db.prepare(`
          INSERT INTO positions (
            strategy_id, product_code, size, avg_entry_price, invested_jpy,
            entry_fee_jpy, highest_price, stop_loss, take_profit,
            trailing_atr_mult, partial_tp_price, partial_tp_ratio, partial_done, breakeven_trigger_price,
            entry_reason, opened_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          trade.strategy_id,
          trade.product_code,
          backupPos.size,
          backupPos.avg_entry_price,
          backupPos.invested_jpy,
          backupPos.entry_fee_jpy,
          backupPos.highest_price,
          backupPos.stop_loss,
          backupPos.take_profit || 0,
          backupPos.trailing_atr_mult ?? 2.5,
          backupPos.partial_tp_price || 0,
          backupPos.partial_tp_ratio || 0,
          backupPos.partial_done || 0,
          backupPos.breakeven_trigger_price || 0,
          backupPos.entry_reason,
          backupPos.opened_at,
          now
        );
      } else {
        // Position slot already re-entered -> refund original entry outlay + fee so zero capital is lost
        db.prepare(`
          UPDATE strategy_accounts
          SET cash_jpy = cash_jpy + ?,
              total_fees_jpy = MAX(0, total_fees_jpy - ?)
          WHERE strategy_id = ?
        `).run(backupPos.invested_jpy + backupPos.entry_fee_jpy, backupPos.entry_fee_jpy, trade.strategy_id);
      }

      // 3. Remove phantom trade from ledger
      db.prepare(`DELETE FROM trades WHERE id = ?`).run(trade.id);
      db.exec('COMMIT');

      // 4. Clear any post-loss cooldown triggered by the phantom loss
      const st = this.strategyRuntimeStates[trade.strategy_id];
      if (st?.cooldownUntil) {
        delete st.cooldownUntil[trade.product_code];
      }
      this.selfHealStats.healedTrades++;
      this.selfHealStats.rolledBackTradeIds.push(trade.id);
      if (this.selfHealStats.rolledBackTradeIds.length > 50) {
        this.selfHealStats.rolledBackTradeIds.shift();
      }

      logSystemEvent(
        'WARN',
        'SELF_HEAL',
        `[自己修復ロールバック発動] ${trade.strategy_id} の異常値決済 (${trade.product_code} @ ¥${trade.price}, 市場実勢 ¥${refLow}〜¥${refHigh}) を自動検知し、決済取消・ポジション＆口座残高・停止ブレーカーをリアルタイム復元しました`,
        { tradeId: trade.id, strategyId: trade.strategy_id, productCode: trade.product_code, badPrice: trade.price, refLow, refHigh }
      );
    } catch (err) {
      db.exec('ROLLBACK');
      logSystemEvent('ERROR', 'SELF_HEAL', `自己修復ロールバック失敗: ${err.message}`);
    }
  }

  checkRiskBreakers(cfg) {
    const db = getDb();
    const today = todayJstString();
    const accounts = db.prepare(`SELECT * FROM strategy_accounts`).all();

    for (const acc of accounts) {
      const eqInfo = this.calculateAccountEquity(acc);
      let dailyStart = acc.daily_start_equity;
      if (acc.daily_reset_date !== today) {
        dailyStart = eqInfo.equityJpy;
        db.prepare(`
          UPDATE strategy_accounts
          SET daily_start_equity = ?, daily_reset_date = ?,
              halted_reason = CASE WHEN halted_reason LIKE '日次損失上限%' THEN NULL ELSE halted_reason END
          WHERE strategy_id = ?
        `).run(dailyStart, today, acc.strategy_id);
      }

      const peak = Math.max(acc.peak_equity, eqInfo.equityJpy);
      if (peak > acc.peak_equity) {
        db.prepare(`UPDATE strategy_accounts SET peak_equity = ? WHERE strategy_id = ?`).run(peak, acc.strategy_id);
      }

      const dailyLossPct = dailyStart > 0 ? ((dailyStart - eqInfo.equityJpy) / dailyStart) * 100 : 0;
      const maxDdPct = peak > 0 ? ((peak - eqInfo.equityJpy) / peak) * 100 : 0;

      if (!acc.halted_reason) {
        if (maxDdPct >= cfg.risk.maxDrawdownPct) {
          const msg = `最大DD上限到達 (-${maxDdPct.toFixed(2)}% / 上限-${cfg.risk.maxDrawdownPct}%)`;
          db.prepare(`UPDATE strategy_accounts SET halted_reason = ? WHERE strategy_id = ?`).run(msg, acc.strategy_id);
          logSystemEvent('WARN', 'RISK_GUARD', `[${acc.name}] サーキットブレーカー発動: ${msg}`);
        } else if (dailyLossPct >= cfg.risk.maxDailyLossPct) {
          const msg = `日次損失上限到達 (-${dailyLossPct.toFixed(2)}% / 上限-${cfg.risk.maxDailyLossPct}%)`;
          db.prepare(`UPDATE strategy_accounts SET halted_reason = ? WHERE strategy_id = ?`).run(msg, acc.strategy_id);
          logSystemEvent('WARN', 'RISK_GUARD', `[${acc.name}] 当日エントリー停止: ${msg}`);
        }
      }
    }
  }

  /**
   * Evaluate closed candle bars across strategies & refresh real-time diagnostics
   */
  async evaluateStrategiesTick() {
    if (this.evalTickRunning) return;
    this.evalTickRunning = true;
    try {
      await this._runEvaluateStrategiesBody();
    } finally {
      this.evalTickRunning = false;
    }
  }

  async _runEvaluateStrategiesBody() {
    const cfg = getSystemConfig();
    const { featuresByProduct, closedIdxByProduct, closedBarTs } = this.computeLiveDiagnostics();
    if (!closedBarTs || !cfg.tradingEnabled) return;

    // Scheduled future start gate
    if (cfg.scheduledStartAt && Date.now() < cfg.scheduledStartAt) {
      return;
    } else if (cfg.scheduledStartAt && Date.now() >= cfg.scheduledStartAt) {
      saveSystemConfig({ scheduledStartAt: null });
      logSystemEvent('INFO', 'SCHEDULE', '予約されていた開始日時に到達したため自動売買を稼働開始しました');
    }

    const db = getDb();
    const accounts = db.prepare(`SELECT * FROM strategy_accounts WHERE enabled = 1`).all();
    const liveMicrostructure = this.feed.getAllSnapshots();

    for (const acc of accounts) {
      // In LIVE mode, only execute live orders for primaryStrategyId; keep other 4 running in PAPER tournament!
      const effectiveMode =
        cfg.mode === 'LIVE' && acc.strategy_id === cfg.primaryStrategyId ? 'LIVE' : 'PAPER';

      const evalKey = `${acc.strategy_id}_${cfg.candleTimeframe}`;
      if (this.lastEvaluatedBarTs[evalKey] === closedBarTs) {
        continue; // Already evaluated this closed bar
      }
      this.lastEvaluatedBarTs[evalKey] = closedBarTs;

      const strategy = STRATEGY_MAP[acc.strategy_id];
      if (!strategy) continue;

      // Refresh resting LIMIT ambush orders on each new bar if strategy opts in
      if (strategy.refreshOpenOrdersEachBar) {
        const staleOrders = db.prepare(
          `SELECT * FROM open_orders WHERE strategy_id = ? AND status = 'OPEN'`
        ).all(acc.strategy_id);
        for (const ord of staleOrders) {
          await this.cancelOpenOrder(ord, '次足確定に伴う待ち伏せ指値価格の再計算・更新');
        }
      }
      const freshAcc = db.prepare(`SELECT * FROM strategy_accounts WHERE strategy_id = ?`).get(acc.strategy_id) || acc;

      const posRows = db.prepare(`SELECT * FROM positions WHERE strategy_id = ?`).all(acc.strategy_id);
      const posMap = {};
      for (const p of posRows) {
        posMap[p.product_code] = {
          ...p,
          avgEntryPrice: p.avg_entry_price,
          reason: p.entry_reason
        };
      }

      const eqInfo = this.calculateAccountEquity(freshAcc);
      const signals = strategy.onBar({
        timestamp: closedBarTs,
        timeframe: cfg.candleTimeframe,
        featuresByProduct,
        idxByProduct: closedIdxByProduct,
        positions: posMap,
        cash: freshAcc.cash_jpy - freshAcc.reserved_cash_jpy,
        equity: eqInfo.equityJpy,
        feeRate: cfg.feeRate,
        state: this.strategyRuntimeStates[acc.strategy_id],
        liveMicrostructure
      }) || [];

      // Process SELLs first, then BUYs
      signals.sort((a, b) => (a.side === 'SELL' ? -1 : 1) - (b.side === 'SELL' ? -1 : 1));

      for (const sig of signals) {
        if (sig.side === 'SELL') {
          await this.executeSellPosition(acc.strategy_id, sig.productCode, sig.reason, cfg, effectiveMode);
        } else if (sig.side === 'BUY') {
          if (freshAcc.halted_reason) continue; // Respect risk circuit breaker
          await this.executeBuySignal(acc.strategy_id, sig, cfg, effectiveMode);
        }
      }
    }
  }

  computeLiveDiagnostics() {
    const cfg = getSystemConfig();
    const timeframe = cfg.candleTimeframe || '1hour';
    const featuresByProduct = {};
    const liveIdxByProduct = {};
    const closedIdxByProduct = {};
    let minClosedTs = Infinity;

    for (const code of PRODUCT_CODES) {
      const dbCandles = loadCandlesFromDb(code, timeframe, 450);
      const snap = this.feed.getSnapshot(code);
      const merged = updateLiveCandleInMemory(dbCandles, snap, timeframe);
      const feat = precomputeMarketFeatures(merged);
      featuresByProduct[code] = feat;
      const lastIdx = merged.length - 1;
      const closedIdx = Math.max(0, lastIdx - 1);
      liveIdxByProduct[code] = lastIdx;
      closedIdxByProduct[code] = closedIdx;
      if (merged[closedIdx]?.timestamp < minClosedTs) {
        minClosedTs = merged[closedIdx].timestamp;
      }
    }

    const regime = classifyMarketRegime(featuresByProduct, liveIdxByProduct, timeframe);
    const coinDiagnostics = {};

    for (const code of PRODUCT_CODES) {
      const f = featuresByProduct[code];
      const i = liveIdxByProduct[code];
      if (!f || i < 205) continue;
      const close = f.closes[i];
      const snap = this.feed.getSnapshot(code);

      // Compute intuitive 0-100 readiness scores for Breakout & Oversold Bounce
      const high72 = Math.max(...f.candles.slice(Math.max(0, i - 72), i).map((c) => c.high));
      const distToBreakoutPct = high72 > 0 ? ((high72 - close) / close) * 100 : 99;
      const trendScore =
        (close > f.ema200[i] ? 35 : 0) +
        (f.ema50[i] > f.ema200[i] ? 25 : 0) +
        Math.min(25, Math.max(0, (f.adx14[i] - 12) * 1.8)) +
        Math.max(0, 15 - Math.max(0, distToBreakoutPct) * 3);

      const z = f.bb25.zScore[i] || 0;
      const reboundScore = Math.min(
        100,
        Math.max(0, (-z / 2.6) * 55 + Math.max(0, (35 - f.rsi14[i]) * 2.0))
      );

      coinDiagnostics[code] = {
        productCode: code,
        regime: regime.coinRegimes[code] || 'NEUTRAL',
        close,
        ema50: Number(f.ema50[i]?.toFixed(3)),
        ema200: Number(f.ema200[i]?.toFixed(3)),
        rsi14: Number(f.rsi14[i]?.toFixed(1)),
        adx14: Number(f.adx14[i]?.toFixed(1)),
        atr14: Number(f.atr14[i]?.toFixed(4)),
        atrPct: Number(((f.atr14[i] / close) * 100).toFixed(2)),
        roc24Pct: Number(f.roc24[i]?.toFixed(2)),
        zScore: Number(z.toFixed(2)),
        breakoutLevel: roundPrice(code, high72),
        distToBreakoutPct: Number(distToBreakoutPct.toFixed(2)),
        trendReadiness: Math.round(Math.min(100, Math.max(0, trendScore))),
        reboundReadiness: Math.round(reboundScore),
        boardImbalancePct: Number(((snap?.boardImbalance || 0) * 100).toFixed(1)),
        orderFlowImbalancePct: Number(((snap?.orderFlowImbalance || 0) * 100).toFixed(1))
      };
    }

    this.latestRegimeReport = {
      timeframe,
      globalRegime: regime.globalRegime,
      bullishCount: regime.bullishCount,
      bearishCount: regime.bearishCount,
      coinRegimes: regime.coinRegimes,
      coinDiagnostics,
      updatedAt: Date.now()
    };

    return {
      featuresByProduct,
      closedIdxByProduct,
      closedBarTs: Number.isFinite(minClosedTs) ? minClosedTs : null
    };
  }

  /**
   * Execute a BUY signal with full risk-management checks (Paper VWAP/Limit or Live bitFlyer API)
   */
  async executeBuySignal(strategyId, sig, cfg, mode = 'PAPER') {
    const db = getDb();
    const code = sig.productCode;
    const mkt = MARKETS[code];
    const acc = db.prepare(`SELECT * FROM strategy_accounts WHERE strategy_id = ?`).get(strategyId);
    if (!acc) return { ok: false, error: '戦略アカウントが存在しません' };

    const existingPos = db.prepare(`SELECT id FROM positions WHERE strategy_id = ? AND product_code = ?`).get(strategyId, code);
    if (existingPos) return { ok: false, error: '既に同一銘柄のポジションを保有中です' };

    const existingOrd = db.prepare(`SELECT order_id FROM open_orders WHERE strategy_id = ? AND product_code = ? AND status = 'OPEN'`).get(strategyId, code);
    if (existingOrd) return { ok: false, error: '既に同一銘柄の待機注文が存在します' };

    const snap = this.feed.getSnapshot(code);
    if (!snap || !(snap.ltp > 0)) return { ok: false, error: 'リアルタイム価格が未取得です' };

    // Enforce portfolio risk caps
    const eqInfo = this.calculateAccountEquity(acc);
    const maxTotalInvested = eqInfo.equityJpy * (cfg.risk.maxTotalExposurePct / 100);
    const remainingExposureRoom = Math.max(0, maxTotalInvested - eqInfo.positionValueJpy);
    const maxPerCoin = eqInfo.equityJpy * (cfg.risk.maxCoinExposurePct / 100);
    const availCash = Math.max(0, acc.cash_jpy - acc.reserved_cash_jpy);

    const allowedBudget = Math.min(
      sig.budgetJpy || maxPerCoin,
      maxPerCoin,
      remainingExposureRoom,
      availCash * 0.995
    );

    if (allowedBudget < Math.max(cfg.risk.minOrderJpy, mkt.minSize * snap.ltp * 1.02)) {
      return { ok: false, error: 'リスク上限または最小注文数量に対して余力が不足しています' };
    }

    const orderType = sig.orderType || 'MARKET';
    const refPrice =
      orderType === 'LIMIT' && sig.limitPrice > 0
        ? roundPrice(code, sig.limitPrice)
        : (snap.bestAsk > 0 ? snap.bestAsk : snap.ltp);

    const size = floorSize(code, allowedBudget / (refPrice * (1 + cfg.feeRate)));
    if (size < mkt.minSize) {
      return { ok: false, error: `最小注文数量 (${mkt.minSize} ${mkt.symbol}) 未満です` };
    }

    const orderId = `ORD-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const now = Date.now();
    const meta = {
      atr: sig.atr || snap.ltp * 0.02,
      stopAtrMult: sig.stopAtrMult || 2.5,
      trailingAtrMult: sig.trailingAtrMult || 3.0,
      stopLossPrice: sig.stopLossPrice || 0,
      takeProfitPrice: sig.takeProfitPrice || 0,
      partialTpPrice: sig.partialTpPrice || 0,
      partialTpRatio: sig.partialTpRatio || 0,
      breakevenTriggerPrice: sig.breakevenTriggerPrice || 0
    };

    if (mode === 'LIVE') {
      const creds = loadApiCredentials();
      if (!creds.configured) {
        logSystemEvent('ERROR', 'LIVE_ORDER', 'LIVEモードですがAPIキーが未設定のため発注をブロックしました');
        return { ok: false, error: 'bitFlyer APIキーが未設定です' };
      }
      // Verify actual available JPY balance on bitFlyer before placing LIVE buy order
      const liveBals = await this.rest.getBalance();
      const jpyRow = Array.isArray(liveBals) ? liveBals.find((b) => b.currency_code === 'JPY') : null;
      const realAvailJpy = Number(jpyRow?.available || 0);
      const effectiveBudget = Math.min(allowedBudget, realAvailJpy * 0.995);
      const liveSize = floorSize(code, effectiveBudget / (refPrice * (1 + cfg.feeRate)));
      if (liveSize < mkt.minSize) {
        const msg = `bitFlyer実口座の利用可能日本円 (¥${Math.round(realAvailJpy).toLocaleString()}) が最小発注額に満たないため買い発注を見送りました`;
        logSystemEvent('WARN', 'LIVE_ORDER', msg);
        return { ok: false, error: msg };
      }
      const expireMins = sig.expireMinutes || 20;
      const resp = await this.rest.sendChildOrder({
        productCode: code,
        childOrderType: orderType,
        side: 'BUY',
        price: orderType === 'LIMIT' ? refPrice : undefined,
        size: liveSize,
        minuteToExpire: expireMins
      });
      const acceptanceId = resp.child_order_acceptance_id;
      logSystemEvent('INFO', 'LIVE_ORDER', `[本番発注] BUY ${code} ${liveSize} (${orderType}) ID=${acceptanceId}`);

      if (orderType === 'MARKET') {
        const estFill = roundPrice(code, this.feed.estimateMarketFillPrice(code, 'BUY', liveSize));
        this.recordBuyPosition(strategyId, code, liveSize, estFill, 'MARKET', sig.reason, meta, cfg, 'LIVE');
        return { ok: true, mode: 'LIVE', fillPrice: estFill, size: liveSize };
      } else {
        const reserveJpy = liveSize * refPrice * (1 + cfg.feeRate);
        db.prepare(`UPDATE strategy_accounts SET reserved_cash_jpy = reserved_cash_jpy + ? WHERE strategy_id = ?`)
          .run(reserveJpy, strategyId);
        db.prepare(`
          INSERT INTO open_orders (
            order_id, strategy_id, mode, product_code, side, order_type, price, size,
            status, reason, exchange_acceptance_id, expires_at, meta_json, created_at, updated_at
          ) VALUES (?, ?, 'LIVE', ?, 'BUY', 'LIMIT', ?, ?, 'OPEN', ?, ?, ?, ?, ?, ?)
        `).run(orderId, strategyId, code, refPrice, liveSize, sig.reason, acceptanceId, now + expireMins * 60000, JSON.stringify(meta), now, now);
        return { ok: true, mode: 'LIVE', orderId, status: 'OPEN', price: refPrice, size: liveSize };
      }
    }

    // PAPER MODE: realistic execution against live bitFlyer orderbook
    if (orderType === 'LIMIT') {
      // If limit price >= current bestAsk, it crosses immediately as Taker
      if (snap.bestAsk > 0 && refPrice >= snap.bestAsk) {
        const vwapFill = roundPrice(code, this.feed.estimateMarketFillPrice(code, 'BUY', size));
        this.recordBuyPosition(strategyId, code, size, vwapFill, 'LIMIT_IMMEDIATE', sig.reason, meta, cfg, 'PAPER');
        return { ok: true, mode: 'PAPER', fillPrice: vwapFill, size };
      }
      const expireMins = sig.expireMinutes || 25;
      const reserveJpy = size * refPrice * (1 + cfg.feeRate);
      db.prepare(`UPDATE strategy_accounts SET reserved_cash_jpy = reserved_cash_jpy + ? WHERE strategy_id = ?`)
        .run(reserveJpy, strategyId);
      db.prepare(`
        INSERT INTO open_orders (
          order_id, strategy_id, mode, product_code, side, order_type, price, size,
          status, reason, exchange_acceptance_id, expires_at, meta_json, created_at, updated_at
        ) VALUES (?, ?, 'PAPER', ?, 'BUY', 'LIMIT', ?, ?, 'OPEN', ?, NULL, ?, ?, ?, ?)
      `).run(orderId, strategyId, code, refPrice, size, sig.reason, now + expireMins * 60000, JSON.stringify(meta), now, now);

      logSystemEvent('INFO', 'PAPER_ORDER', `[指値待機] ${strategyId} BUY ${code} ${size} @ ¥${refPrice}`);
      return { ok: true, mode: 'PAPER', orderId, status: 'OPEN', price: refPrice, size };
    }

    // Market BUY: walk live bitFlyer Asks orderbook (VWAP slippage)
    const vwapFill = roundPrice(code, this.feed.estimateMarketFillPrice(code, 'BUY', size));
    this.recordBuyPosition(strategyId, code, size, vwapFill, 'MARKET', sig.reason, meta, cfg, 'PAPER');
    return { ok: true, mode: 'PAPER', fillPrice: vwapFill, size };
  }

  completePaperBuyFill(ord, fillPrice, cfg) {
    const db = getDb();
    const reserveJpy = ord.size * ord.price * (1 + cfg.feeRate);
    db.prepare(`
      UPDATE strategy_accounts
      SET reserved_cash_jpy = MAX(0, reserved_cash_jpy - ?)
      WHERE strategy_id = ?
    `).run(reserveJpy, ord.strategy_id);

    db.prepare(`UPDATE open_orders SET status = 'FILLED', filled_size = size, updated_at = ? WHERE order_id = ?`)
      .run(Date.now(), ord.order_id);

    const meta = ord.meta_json ? JSON.parse(ord.meta_json) : {};
    this.recordBuyPosition(
      ord.strategy_id,
      ord.product_code,
      ord.size,
      roundPrice(ord.product_code, fillPrice),
      'LIMIT',
      ord.reason,
      meta,
      cfg,
      ord.mode
    );
  }

  recordBuyPosition(strategyId, code, size, fillPrice, orderType, reason, meta, cfg, mode) {
    const db = getDb();
    const notional = size * fillPrice;
    const fee = notional * cfg.feeRate;
    const totalCost = notional + fee;
    const now = Date.now();

    const atrVal = meta.atr || fillPrice * 0.022;
    const stopLoss = meta.stopLossPrice > 0
      ? roundPrice(code, meta.stopLossPrice)
      : roundPrice(code, fillPrice - atrVal * (meta.stopAtrMult || 2.6));
    const takeProfit = meta.takeProfitPrice > 0 ? roundPrice(code, meta.takeProfitPrice) : 0;

    db.exec('BEGIN');
    try {
      db.prepare(`
        UPDATE strategy_accounts
        SET cash_jpy = cash_jpy - ?,
            total_fees_jpy = total_fees_jpy + ?,
            updated_at = ?
        WHERE strategy_id = ?
      `).run(totalCost, fee, now, strategyId);

      db.prepare(`
        INSERT INTO positions (
          strategy_id, product_code, size, avg_entry_price, invested_jpy,
          entry_fee_jpy, highest_price, stop_loss, take_profit,
          trailing_atr_mult, partial_tp_price, partial_tp_ratio, partial_done, breakeven_trigger_price,
          entry_reason, opened_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
      `).run(
        strategyId,
        code,
        size,
        fillPrice,
        notional,
        fee,
        fillPrice,
        stopLoss,
        takeProfit,
        meta.trailingAtrMult || 0,
        meta.partialTpPrice ? roundPrice(code, meta.partialTpPrice) : 0,
        meta.partialTpRatio || 0,
        meta.breakevenTriggerPrice ? roundPrice(code, meta.breakevenTriggerPrice) : 0,
        reason,
        now,
        now
      );

      db.prepare(`
        INSERT INTO trades (
          strategy_id, mode, product_code, side, order_type, price, size,
          notional_jpy, fee_jpy, gross_pnl_jpy, net_pnl_jpy, net_return_pct,
          hold_minutes, reason, executed_at
        ) VALUES (?, ?, ?, 'BUY', ?, ?, ?, ?, ?, 0, ?, 0, 0, ?, ?)
      `).run(strategyId, mode, code, orderType, fillPrice, size, notional, fee, -fee, reason, now);

      db.exec('COMMIT');
      logSystemEvent(
        'INFO',
        'TRADE_BUY',
        `[${mode}] ${strategyId} 買い約定: ${code} ${size} @ ¥${fillPrice} (手数料 ¥${Math.round(fee)}) — ${reason}`
      );
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  async executePartialSellPosition(pos, cfg = getSystemConfig()) {
    const db = getDb();
    const code = pos.product_code;
    const mkt = MARKETS[code];
    const partSize = floorSize(code, pos.size * pos.partial_tp_ratio);
    const remSize = floorSize(code, pos.size - partSize);
    const beStop = roundPrice(code, pos.avg_entry_price * (1 + cfg.feeRate * 2.5));
    const now = Date.now();

    if (partSize < mkt.minSize || remSize < mkt.minSize) {
      const nextStop = Math.max(pos.stop_loss, beStop);
      db.prepare(`UPDATE positions SET partial_done = 1, stop_loss = ?, updated_at = ? WHERE id = ?`)
        .run(nextStop, now, pos.id);
      return { ok: true, skippedPartial: true };
    }

    const effectiveMode = cfg.mode === 'LIVE' && pos.strategy_id === cfg.primaryStrategyId ? 'LIVE' : 'PAPER';
    if (effectiveMode === 'LIVE') {
      const creds = loadApiCredentials();
      if (!creds.configured) return { ok: false, error: 'APIキー未設定' };
      await this.rest.sendChildOrder({
        productCode: code,
        childOrderType: 'MARKET',
        side: 'SELL',
        size: partSize
      });
    }

    const exitPrice = roundPrice(code, this.feed.estimateMarketFillPrice(code, 'SELL', partSize));
    const ratio = partSize / pos.size;
    const partNotional = partSize * exitPrice;
    const exitFee = partNotional * cfg.feeRate;
    const partInvested = pos.invested_jpy * ratio;
    const partEntryFee = pos.entry_fee_jpy * ratio;
    const grossPnl = partNotional - partInvested;
    const netPnl = grossPnl - partEntryFee - exitFee;
    const netRetPct = partInvested > 0 ? (netPnl / partInvested) * 100 : 0;
    const holdMinutes = (now - pos.opened_at) / 60000;
    const nextStop = Math.max(pos.stop_loss, beStop);

    db.exec('BEGIN');
    try {
      db.prepare(`
        UPDATE positions
        SET size = ?, invested_jpy = ?, entry_fee_jpy = ?, partial_done = 1, stop_loss = ?, updated_at = ?
        WHERE id = ?
      `).run(remSize, pos.invested_jpy - partInvested, pos.entry_fee_jpy - partEntryFee, nextStop, now, pos.id);

      db.prepare(`
        UPDATE strategy_accounts
        SET cash_jpy = cash_jpy + ?,
            total_trades = total_trades + 1,
            winning_trades = winning_trades + ?,
            total_fees_jpy = total_fees_jpy + ?,
            realized_pnl_jpy = realized_pnl_jpy + ?,
            updated_at = ?
        WHERE strategy_id = ?
      `).run(partNotional - exitFee, netPnl > 0 ? 1 : 0, exitFee, netPnl, now, pos.strategy_id);

      db.prepare(`
        INSERT INTO trades (
          strategy_id, mode, product_code, side, order_type, price, size,
          notional_jpy, fee_jpy, gross_pnl_jpy, net_pnl_jpy, net_return_pct,
          hold_minutes, reason, executed_at
        ) VALUES (?, ?, ?, 'SELL', 'PARTIAL_MARKET', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        pos.strategy_id,
        effectiveMode,
        code,
        exitPrice,
        partSize,
        partNotional,
        exitFee,
        grossPnl,
        netPnl,
        netRetPct,
        holdMinutes,
        'NotebookLM分割利確（1/4利確＋建値ストップ移行）',
        now
      );
      db.exec('COMMIT');
      logSystemEvent('INFO', 'PARTIAL_TP', `[${effectiveMode}] ${pos.strategy_id} 分割利確: ${code} ${partSize} @ ¥${exitPrice} (純益 +¥${Math.round(netPnl)}, 残り建値ストップ ¥${nextStop})`);
      return { ok: true, exitPrice, netPnlJpy: Math.round(netPnl) };
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }

  async executeSellPosition(strategyId, code, reason, cfg = getSystemConfig(), modeOverride = null) {
    const db = getDb();
    const pos = db.prepare(`SELECT * FROM positions WHERE strategy_id = ? AND product_code = ?`).get(strategyId, code);
    if (!pos) return { ok: false, error: '対象ポジションが存在しません' };

    const effectiveMode =
      modeOverride || (cfg.mode === 'LIVE' && strategyId === cfg.primaryStrategyId ? 'LIVE' : 'PAPER');

    if (effectiveMode === 'LIVE') {
      const creds = loadApiCredentials();
      if (!creds.configured) {
        return { ok: false, error: 'LIVE決済エラー: APIキーが未設定です' };
      }
      await this.rest.sendChildOrder({
        productCode: code,
        childOrderType: 'MARKET',
        side: 'SELL',
        size: pos.size
      });
    }

    const vwapExitPrice = roundPrice(code, this.feed.estimateMarketFillPrice(code, 'SELL', pos.size));
    return this.recordSellClose(pos, vwapExitPrice, 'MARKET', reason, cfg, effectiveMode);
  }

  completePaperSellFill(ord, fillPrice, cfg) {
    const db = getDb();
    db.prepare(`UPDATE open_orders SET status = 'FILLED', filled_size = size, updated_at = ? WHERE order_id = ?`)
      .run(Date.now(), ord.order_id);
    const pos = db.prepare(`SELECT * FROM positions WHERE strategy_id = ? AND product_code = ?`)
      .get(ord.strategy_id, ord.product_code);
    if (pos) {
      this.recordSellClose(pos, roundPrice(ord.product_code, fillPrice), 'LIMIT', ord.reason, cfg, ord.mode);
    }
  }

  recordSellClose(pos, exitPrice, orderType, reason, cfg, mode, opts = {}) {
    const db = getDb();
    const execTs = opts.executedAt || Date.now();
    const now = Date.now();
    const notional = pos.size * exitPrice;
    const exitFee = notional * cfg.feeRate;
    const grossPnl = notional - pos.invested_jpy;
    const netPnl = grossPnl - pos.entry_fee_jpy - exitFee;
    const netReturnPct = pos.invested_jpy > 0 ? (netPnl / pos.invested_jpy) * 100 : 0;
    const holdMinutes = Math.max(0, (execTs - pos.opened_at) / 60000);

    db.exec('BEGIN');
    try {
      db.prepare(`DELETE FROM positions WHERE id = ?`).run(pos.id);

      db.prepare(`
        UPDATE strategy_accounts
        SET cash_jpy = cash_jpy + ?,
            total_trades = total_trades + 1,
            winning_trades = winning_trades + ?,
            total_fees_jpy = total_fees_jpy + ?,
            realized_pnl_jpy = realized_pnl_jpy + ?,
            updated_at = ?
        WHERE strategy_id = ?
      `).run(
        notional - exitFee,
        netPnl > 0 ? 1 : 0,
        exitFee,
        netPnl,
        now,
        pos.strategy_id
      );

      db.prepare(`
        INSERT INTO trades (
          strategy_id, mode, product_code, side, order_type, price, size,
          notional_jpy, fee_jpy, gross_pnl_jpy, net_pnl_jpy, net_return_pct,
          hold_minutes, reason, position_backup_json, audited, executed_at
        ) VALUES (?, ?, ?, 'SELL', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        pos.strategy_id,
        mode,
        pos.product_code,
        orderType,
        exitPrice,
        pos.size,
        notional,
        exitFee,
        grossPnl,
        netPnl,
        netReturnPct,
        holdMinutes,
        reason,
        JSON.stringify(pos),
        opts.preAudited || mode === 'LIVE' ? 1 : 0,
        execTs
      );

      db.exec('COMMIT');

      if (netPnl < 0) {
        const st = this.strategyRuntimeStates[pos.strategy_id];
        if (st && st.cooldownUntil) {
          st.cooldownUntil[pos.product_code] = now + (cfg.risk.cooldownMinutesAfterLoss || 60) * 60000;
        }
      }

      logSystemEvent(
        'INFO',
        'TRADE_SELL',
        `[${mode}] ${pos.strategy_id} 売り決済: ${pos.product_code} ${pos.size} @ ¥${exitPrice} | 純損益 ${netPnl >= 0 ? '+' : ''}¥${Math.round(netPnl)} (${netReturnPct.toFixed(2)}%) — ${reason}`
      );
      return { ok: true, exitPrice, netPnlJpy: Math.round(netPnl), netReturnPct: Number(netReturnPct.toFixed(2)) };
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  async cancelOpenOrder(ord, reason = '手動キャンセル') {
    const db = getDb();
    const cfg = getSystemConfig();
    if (ord.mode === 'LIVE' && ord.exchange_acceptance_id) {
      try {
        await this.rest.cancelChildOrder(ord.product_code, ord.exchange_acceptance_id);
      } catch {}
    }
    if (ord.side === 'BUY') {
      const reserveJpy = ord.size * ord.price * (1 + cfg.feeRate);
      db.prepare(`
        UPDATE strategy_accounts
        SET reserved_cash_jpy = MAX(0, reserved_cash_jpy - ?)
        WHERE strategy_id = ?
      `).run(reserveJpy, ord.strategy_id);
    }
    db.prepare(`UPDATE open_orders SET status = 'CANCELLED', reason = ?, updated_at = ? WHERE order_id = ?`)
      .run(reason, Date.now(), ord.order_id);
    logSystemEvent('INFO', 'ORDER_CANCEL', `注文キャンセル: ${ord.order_id} (${ord.product_code}) — ${reason}`);
  }

  /**
   * Emergency Kill Switch: pause trading, cancel all open orders, optionally liquidate all positions
   */
  async emergencyStop({ liquidateAll = true, strategyId = null } = {}) {
    const db = getDb();
    const cfg = saveSystemConfig({ tradingEnabled: false });

    const openOrders = strategyId
      ? db.prepare(`SELECT * FROM open_orders WHERE status = 'OPEN' AND strategy_id = ?`).all(strategyId)
      : db.prepare(`SELECT * FROM open_orders WHERE status = 'OPEN'`).all();

    for (const ord of openOrders) {
      await this.cancelOpenOrder(ord, '緊急停止による全注文キャンセル');
    }

    let closedCount = 0;
    if (liquidateAll) {
      const positions = strategyId
        ? db.prepare(`SELECT * FROM positions WHERE strategy_id = ?`).all(strategyId)
        : db.prepare(`SELECT * FROM positions`).all();

      for (const p of positions) {
        await this.executeSellPosition(p.strategy_id, p.product_code, '緊急停止ボタンによる強制全決済', cfg);
        closedCount++;
      }
    }

    logSystemEvent('WARN', 'EMERGENCY_STOP', `緊急停止を実行しました (自動売買OFF, キャンセル注文:${openOrders.length}件, 決済:${closedCount}件)`);
    return { ok: true, cancelledOrders: openOrders.length, closedPositions: closedCount };
  }

  /**
   * Reset paper trading accounts with specified initial capital
   */
  resetPaperAccounts(newInitialCapital = null) {
    const db = getDb();
    const now = Date.now();
    const cfg = newInitialCapital
      ? saveSystemConfig({
          initialCapitalJpy: Number(newInitialCapital),
          mode: 'PAPER',
          paperStartAt: now,
          scheduledStartAt: null
        })
      : saveSystemConfig({ paperStartAt: now, scheduledStartAt: null });
    const cap = cfg.initialCapitalJpy;
    const today = todayJstString();

    db.exec('BEGIN');
    try {
      db.prepare(`DELETE FROM open_orders WHERE mode = 'PAPER'`).run();
      db.prepare(`DELETE FROM positions`).run();
      db.prepare(`DELETE FROM trades WHERE mode = 'PAPER'`).run();
      db.prepare(`DELETE FROM equity_snapshots`).run();
      db.prepare(`
        UPDATE strategy_accounts
        SET initial_capital = ?,
            cash_jpy = ?,
            reserved_cash_jpy = 0,
            peak_equity = ?,
            daily_start_equity = ?,
            daily_reset_date = ?,
            total_trades = 0,
            winning_trades = 0,
            total_fees_jpy = 0,
            realized_pnl_jpy = 0,
            halted_reason = NULL,
            updated_at = ?
      `).run(cap, cap, cap, cap, today, now);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }

    this.lastEvaluatedBarTs = {};
    this.stopConfirmCounts = {};
    this.recordEquitySnapshots();
    logSystemEvent('INFO', 'ACCOUNT_RESET', `ペーパートレード全${STRATEGIES.length}戦略の口座を初期資金 ¥${cap.toLocaleString()} (現在時刻スタート) に設定しました`);
    return { ok: true, sessionMode: 'NOW', initialCapitalJpy: cap, startAt: now };
  }

  /**
   * Configure initial capital + custom start date/time:
   * - Past timestamp: Replays historical candles from startTimeMs -> now, populates positions/trades/equity, and continues live!
   * - Current timestamp (within ±2m): Clean start right now.
   * - Future timestamp (> +2m): Schedules automatic trading start at startTimeMs.
   */
  async configurePaperSession({ initialCapitalJpy, startTimeMs }) {
    const db = getDb();
    const now = Date.now();
    const cap = Math.max(10000, Math.round(Number(initialCapitalJpy || getSystemConfig().initialCapitalJpy)));
    const targetTs = startTimeMs && Number.isFinite(Number(startTimeMs)) ? Number(startTimeMs) : now;

    // Case 1: Current time (within ±2 minutes)
    if (Math.abs(targetTs - now) <= 120000) {
      return this.resetPaperAccounts(cap);
    }

    // Case 2: Future scheduled start time
    if (targetTs > now + 120000) {
      this.resetPaperAccounts(cap);
      saveSystemConfig({
        initialCapitalJpy: cap,
        mode: 'PAPER',
        tradingEnabled: true,
        paperStartAt: targetTs,
        scheduledStartAt: targetTs
      });
      const jstLabel = new Date(targetTs).toLocaleString('ja-JP');
      logSystemEvent('INFO', 'SCHEDULE', `初期資金 ¥${cap.toLocaleString()}・開始予約日時 [${jstLabel}] を設定しました（開始時刻まで待機します）`);
      return { ok: true, sessionMode: 'SCHEDULED', initialCapitalJpy: cap, startAt: targetTs };
    }

    // Case 3: Past start time -> Historical Time-Machine Replay -> Seamless Live Handoff!
    const cfg = saveSystemConfig({
      initialCapitalJpy: cap,
      mode: 'PAPER',
      tradingEnabled: true,
      paperStartAt: targetTs,
      scheduledStartAt: null
    });
    const timeframe = cfg.candleTimeframe || '1hour';
    const daysNeeded = Math.ceil((now - targetTs) / 86400000) + 14;

    // Ensure DB has enough historical bars back to targetTs + 210 warmup bars
    const oldestRow = db.prepare(`
      SELECT MIN(timestamp) AS min_ts FROM candles WHERE product_code = 'BTC_JPY' AND timeframe = ?
    `).get(timeframe);
    const barMs = timeframe === '15min' ? 900000 : timeframe === '1hour' ? 3600000 : 14400000;
    const requiredMinTs = targetTs - barMs * 215;

    if (!oldestRow?.min_ts || oldestRow.min_ts > requiredMinTs) {
      const maxSyncDays = timeframe === '15min' ? Math.min(daysNeeded + 8, 90) : Math.min(daysNeeded + 15, 400);
      await syncHistoricalCandles({ timeframe, days: maxSyncDays, forceToday: true });
    }

    const candlesByProduct = {};
    for (const code of PRODUCT_CODES) {
      candlesByProduct[code] = loadCandlesFromDb(code, timeframe, 10000);
    }

    const replayResults = [];
    for (const strat of STRATEGIES) {
      const rep = runPortfolioBacktest({
        strategy: strat,
        candlesByProduct,
        timeframe,
        startTs: targetTs,
        endTs: now,
        initialCapital: cap,
        feeRate: cfg.feeRate,
        returnFinalState: true
      });
      replayResults.push({ strat, rep });
    }

    const today = todayJstString();
    db.exec('BEGIN');
    try {
      db.prepare(`DELETE FROM open_orders WHERE mode = 'PAPER'`).run();
      db.prepare(`DELETE FROM positions`).run();
      db.prepare(`DELETE FROM trades WHERE mode = 'PAPER'`).run();
      db.prepare(`DELETE FROM equity_snapshots`).run();

      const updateAccStmt = db.prepare(`
        UPDATE strategy_accounts
        SET initial_capital = ?,
            cash_jpy = ?,
            reserved_cash_jpy = 0,
            peak_equity = ?,
            daily_start_equity = ?,
            daily_reset_date = ?,
            total_trades = ?,
            winning_trades = ?,
            total_fees_jpy = ?,
            realized_pnl_jpy = ?,
            halted_reason = NULL,
            updated_at = ?
        WHERE strategy_id = ?
      `);

      const insertPosStmt = db.prepare(`
        INSERT INTO positions (
          strategy_id, product_code, size, avg_entry_price, invested_jpy,
          entry_fee_jpy, highest_price, stop_loss, take_profit,
          trailing_atr_mult, partial_tp_price, partial_tp_ratio, partial_done, breakeven_trigger_price,
          entry_reason, opened_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const insertTradeStmt = db.prepare(`
        INSERT INTO trades (
          strategy_id, mode, product_code, side, order_type, price, size,
          notional_jpy, fee_jpy, gross_pnl_jpy, net_pnl_jpy, net_return_pct,
          hold_minutes, reason, executed_at
        ) VALUES (?, 'PAPER', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const insertSnapStmt = db.prepare(`
        INSERT INTO equity_snapshots (strategy_id, timestamp, equity_jpy, cash_jpy, position_value_jpy, drawdown_pct)
        VALUES (?, ?, ?, ?, ?, ?)
      `);

      for (const { strat, rep } of replayResults) {
        const fs = rep.finalState;
        updateAccStmt.run(
          cap,
          fs.cashJpy,
          Math.max(cap, fs.peakEquity),
          rep.finalEquity,
          today,
          rep.totalTrades,
          rep.winningTrades,
          rep.totalFeesJpy,
          rep.realizedPnlJpy,
          now,
          strat.id
        );

        for (const p of Object.values(fs.positions)) {
          insertPosStmt.run(
            strat.id,
            p.productCode,
            p.size,
            p.avgEntryPrice,
            p.investedJpy,
            p.entryFeeJpy,
            p.highestPrice,
            p.stopLoss,
            p.takeProfit,
            p.trailingAtrMult || 0,
            p.partialTpPrice || 0,
            p.partialTpRatio || 0,
            p.partialDone ? 1 : 0,
            p.breakevenTriggerPrice || 0,
            p.reason,
            p.openedAt,
            now
          );
        }

        for (const ev of fs.ledgerEvents) {
          insertTradeStmt.run(
            strat.id,
            ev.productCode,
            ev.side,
            ev.orderType,
            ev.price,
            ev.size,
            ev.notionalJpy,
            ev.feeJpy,
            ev.grossPnlJpy,
            ev.netPnlJpy,
            ev.netReturnPct,
            ev.holdMinutes,
            ev.reason,
            ev.executedAt
          );
        }

        for (const pt of rep.equitySeries) {
          insertSnapStmt.run(
            strat.id,
            pt.timestamp,
            pt.equity,
            pt.cash,
            pt.positionValue || Math.max(0, pt.equity - pt.cash),
            pt.drawdownPct
          );
        }

        this.lastEvaluatedBarTs[`${strat.id}_${timeframe}`] = fs.lastEvaluatedTs;
      }

      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    this.recordEquitySnapshots();
    const startLabel = new Date(targetTs).toLocaleString('ja-JP');
    logSystemEvent(
      'INFO',
      'TIME_MACHINE',
      `開始日時 [${startLabel}]・初期資金 ¥${cap.toLocaleString()} から現在までを再現し、リアルタイム運用へ引き継ぎました`
    );

    return {
      ok: true,
      sessionMode: 'HISTORICAL_REPLAY_LIVE',
      initialCapitalJpy: cap,
      startAt: targetTs,
      summary: replayResults.map(({ strat, rep }) => ({
        strategyId: strat.id,
        name: strat.name,
        finalEquity: rep.finalEquity,
        netReturnPct: rep.netReturnPct,
        totalTrades: rep.totalTrades
      }))
    };
  }

  calculateAccountEquity(acc) {
    const db = getDb();
    const cfg = getSystemConfig();
    const positions = db.prepare(`SELECT * FROM positions WHERE strategy_id = ?`).all(acc.strategy_id);

    let positionValueJpy = 0;
    let unrealizedNetPnlJpy = 0;
    const enrichedPositions = [];

    for (const p of positions) {
      const snap = this.feed.getSnapshot(p.product_code);
      const quoteOk = this.feed.isQuoteHealthy ? this.feed.isQuoteHealthy(p.product_code) : Boolean(snap?.bestBid > 0);
      const bid = quoteOk && snap?.bestBid > 0 ? snap.bestBid : (snap?.ltp || p.avg_entry_price);
      const grossLiquidation = p.size * bid;
      const estExitFee = grossLiquidation * cfg.feeRate;
      const netLiquidation = grossLiquidation - estExitFee;
      const netUnrealized = netLiquidation - p.invested_jpy - p.entry_fee_jpy;
      const netUnrealizedPct = p.invested_jpy > 0 ? (netUnrealized / p.invested_jpy) * 100 : 0;

      positionValueJpy += netLiquidation;
      unrealizedNetPnlJpy += netUnrealized;
      enrichedPositions.push({
        ...p,
        currentBid: bid,
        currentLtp: snap?.ltp || bid,
        netValueJpy: Math.round(netLiquidation),
        unrealizedNetPnlJpy: Math.round(netUnrealized),
        unrealizedNetPct: Number(netUnrealizedPct.toFixed(2))
      });
    }

    const equityJpy = acc.cash_jpy + positionValueJpy;
    const totalNetPnlJpy = equityJpy - acc.initial_capital;
    const totalReturnPct = acc.initial_capital > 0 ? (totalNetPnlJpy / acc.initial_capital) * 100 : 0;
    const peak = Math.max(acc.peak_equity, equityJpy);
    const drawdownPct = peak > 0 ? ((peak - equityJpy) / peak) * 100 : 0;

    return {
      equityJpy: Math.round(equityJpy),
      cashJpy: Math.round(acc.cash_jpy),
      availableCashJpy: Math.round(Math.max(0, acc.cash_jpy - acc.reserved_cash_jpy)),
      reservedCashJpy: Math.round(acc.reserved_cash_jpy),
      positionValueJpy: Math.round(positionValueJpy),
      unrealizedNetPnlJpy: Math.round(unrealizedNetPnlJpy),
      totalNetPnlJpy: Math.round(totalNetPnlJpy),
      totalReturnPct: Number(totalReturnPct.toFixed(2)),
      drawdownPct: Number(drawdownPct.toFixed(2)),
      positions: enrichedPositions
    };
  }

  recordEquitySnapshots() {
    const db = getDb();
    const now = Date.now();
    const accounts = db.prepare(`SELECT * FROM strategy_accounts`).all();
    const insertStmt = db.prepare(`
      INSERT INTO equity_snapshots (strategy_id, timestamp, equity_jpy, cash_jpy, position_value_jpy, drawdown_pct)
      VALUES (?, ?, ?, ?, ?, ?)
    `);

    for (const acc of accounts) {
      const eq = this.calculateAccountEquity(acc);
      insertStmt.run(acc.strategy_id, now, eq.equityJpy, eq.cashJpy, eq.positionValueJpy, eq.drawdownPct);
    }

    // Keep max 10,000 snapshots total (~1,000 per strategy across 10 strategies)
    db.prepare(`
      DELETE FROM equity_snapshots WHERE id NOT IN (
        SELECT id FROM equity_snapshots ORDER BY id DESC LIMIT 10000
      )
    `).run();
  }

  getDashboardPayload() {
    const db = getDb();
    const cfg = getSystemConfig();
    const creds = loadApiCredentials();

    const accountsRaw = db.prepare(`SELECT * FROM strategy_accounts`).all();
    const strategiesSummary = accountsRaw.map((acc) => {
      const eq = this.calculateAccountEquity(acc);
      const winRatePct = acc.total_trades > 0 ? (acc.winning_trades / acc.total_trades) * 100 : 0;
      return {
        strategyId: acc.strategy_id,
        name: acc.name,
        description: acc.description,
        isPrimary: acc.strategy_id === cfg.primaryStrategyId,
        enabled: Boolean(acc.enabled),
        initialCapitalJpy: acc.initial_capital,
        ...eq,
        realizedPnlJpy: Math.round(acc.realized_pnl_jpy),
        totalFeesJpy: Math.round(acc.total_fees_jpy),
        totalTrades: acc.total_trades,
        winningTrades: acc.winning_trades,
        winRatePct: Number(winRatePct.toFixed(1)),
        haltedReason: acc.halted_reason
      };
    });

    // Sort primary first, then by equity descending
    strategiesSummary.sort((a, b) => (b.isPrimary - a.isPrimary) || (b.equityJpy - a.equityJpy));

    const openOrders = db.prepare(`SELECT * FROM open_orders WHERE status = 'OPEN' ORDER BY created_at DESC`).all();
    const recentTrades = db.prepare(`
      SELECT id, strategy_id, mode, product_code, side, order_type, price, size,
             notional_jpy, fee_jpy, gross_pnl_jpy, net_pnl_jpy, net_return_pct,
             hold_minutes, reason, audited, executed_at
      FROM trades
      ORDER BY executed_at DESC
      LIMIT 80
    `).all();
    const recentLogs = db.prepare(`SELECT * FROM system_logs ORDER BY id DESC LIMIT 60`).all();

    // Latest backtest run group from DB
    const latestGroupRow = db.prepare(`SELECT run_group_id FROM backtest_runs ORDER BY id DESC LIMIT 1`).get();
    let latestBacktests = [];
    if (latestGroupRow) {
      latestBacktests = db.prepare(`
        SELECT * FROM backtest_runs WHERE run_group_id = ? ORDER BY net_return_pct DESC
      `).all(latestGroupRow.run_group_id).map((r) => ({
        ...r,
        summary: JSON.parse(r.summary_json || '{}')
      }));
    }

    const equityHistory = {};
    for (const s of STRATEGIES) {
      equityHistory[s.id] = db.prepare(`
        SELECT timestamp, equity_jpy, drawdown_pct
        FROM equity_snapshots
        WHERE strategy_id = ?
        ORDER BY timestamp ASC
        LIMIT 300
      `).all(s.id);
    }

    const markets = {};
    const snaps = this.feed.getAllSnapshots();
    for (const code of PRODUCT_CODES) {
      markets[code] = {
        ...MARKETS[code],
        ...snaps[code],
        bids: (snaps[code]?.bids || []).slice(0, 6),
        asks: (snaps[code]?.asks || []).slice(0, 6),
        recentTradesCount: snaps[code]?.recentTrades?.length || 0,
        recentTrades: undefined,
        diagnostics: this.latestRegimeReport.coinDiagnostics?.[code] || null
      };
    }

    return {
      serverTime: Date.now(),
      uptimeSec: Math.floor((Date.now() - this.startedAt) / 1000),
      wsConnected: this.feed.connected,
      lastWsMessageAt: this.feed.lastWsMessageAt,
      feedAnomalyStats: this.feed.anomalyStats || { rejectedBoards: 0, rejectedTickers: 0 },
      selfHealStats: this.selfHealStats,
      apiCredentialsConfigured: creds.configured,
      config: cfg,
      regimeReport: this.latestRegimeReport,
      markets,
      strategies: strategiesSummary,
      openOrders,
      recentTrades,
      equityHistory,
      latestBacktests,
      logs: recentLogs
    };
  }
}
