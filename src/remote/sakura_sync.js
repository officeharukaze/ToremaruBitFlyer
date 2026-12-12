import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getDb, saveSystemConfig, logSystemEvent } from '../db/database.js';

const ENV_FILE_PATH = path.resolve(process.cwd(), '.env.local');

export function loadSakuraSyncConfig() {
  let syncUrl = process.env.SAKURA_SYNC_URL || '';
  let syncSecret = process.env.SAKURA_SYNC_SECRET || '';

  if ((!syncUrl || !syncSecret) && fs.existsSync(ENV_FILE_PATH)) {
    const lines = fs.readFileSync(ENV_FILE_PATH, 'utf8').split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const idx = trimmed.indexOf('=');
      if (idx === -1) continue;
      const k = trimmed.slice(0, idx).trim();
      const v = trimmed.slice(idx + 1).trim();
      if (k === 'SAKURA_SYNC_URL') syncUrl = v;
      if (k === 'SAKURA_SYNC_SECRET') syncSecret = v;
    }
  }
  return { syncUrl, syncSecret, enabled: Boolean(syncUrl && syncSecret) };
}

export class SakuraRemoteSync {
  constructor(engine) {
    this.engine = engine;
    this.timer = null;
    this.lastSyncAt = 0;
    this.lastSyncOk = false;
    this.syncing = false;
  }

  start(intervalMs = 60000) {
    const cfg = loadSakuraSyncConfig();
    if (!cfg.enabled) return;

    // Immediate initial sync on startup
    this.pushSnapshot().catch((err) => {
      logSystemEvent('WARN', 'SAKURA_SYNC', `初回さくらDB同期エラー: ${err.message}`);
    });

    this.timer = setInterval(() => {
      this.pushSnapshot().catch(() => {});
    }, intervalMs);

    logSystemEvent('INFO', 'SAKURA_SYNC', `さくらサーバ リモートSQLite自動同期を開始しました (${cfg.syncUrl})`);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  async pushSnapshot() {
    if (this.syncing) return;
    const cfg = loadSakuraSyncConfig();
    if (!cfg.enabled) return { ok: false, reason: 'not_configured' };

    this.syncing = true;
    try {
      const payload = this.engine.getDashboardPayload();
      // Trim bulky backtest chart series from 60s heartbeat to keep payload ~15KB & lightning fast
      const compactPayload = {
        ...payload,
        latestBacktests: undefined,
        equityHistory: undefined
      };
      const bodyStr = JSON.stringify(compactPayload);
      const ts = Date.now().toString();
      const sig = crypto
        .createHmac('sha256', cfg.syncSecret)
        .update(`${ts}.POST.${bodyStr}`)
        .digest('hex');

      const res = await fetch(cfg.syncUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Toremaru-Timestamp': ts,
          'X-Toremaru-Signature': sig
        },
        body: bodyStr,
        signal: AbortSignal.timeout(10000)
      });

      const json = await res.json();
      if (!res.ok || !json.ok) {
        throw new Error(json.error || `HTTP ${res.status}`);
      }
      this.lastSyncAt = Date.now();
      this.lastSyncOk = true;
      return json;
    } finally {
      this.syncing = false;
    }
  }

  /**
   * Pull account, position, and trade ledger from Sakura Remote SQLite DB to restore local trading.db
   */
  static async restoreFromRemote() {
    const cfg = loadSakuraSyncConfig();
    if (!cfg.enabled) {
      throw new Error('SAKURA_SYNC_URL / SAKURA_SYNC_SECRET が .env.local に設定されていません');
    }
    const ts = Date.now().toString();
    const sig = crypto.createHmac('sha256', cfg.syncSecret).update(`${ts}.GET.`).digest('hex');

    const res = await fetch(cfg.syncUrl, {
      method: 'GET',
      headers: {
        'X-Toremaru-Timestamp': ts,
        'X-Toremaru-Signature': sig
      },
      signal: AbortSignal.timeout(12000)
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }

    const db = getDb();
    if (data.config) {
      saveSystemConfig(data.config);
    }

    db.exec('BEGIN');
    try {
      for (const a of data.accounts || []) {
        db.prepare(`
          UPDATE strategy_accounts
          SET initial_capital = ?, cash_jpy = ?, total_trades = ?, winning_trades = ?,
              total_fees_jpy = ?, updated_at = ?
          WHERE strategy_id = ?
        `).run(
          Number(a.initial_capital),
          Number(a.cash_jpy),
          Number(a.total_trades),
          Number(a.winning_trades),
          Number(a.total_fees_jpy),
          Date.now(),
          a.strategy_id
        );
      }

      if (Array.isArray(data.positions) && data.positions.length > 0) {
        db.prepare(`DELETE FROM positions`).run();
        const insPos = db.prepare(`
          INSERT INTO positions (
            strategy_id, product_code, size, avg_entry_price, invested_jpy, entry_fee_jpy,
            highest_price, stop_loss, take_profit, trailing_atr_mult,
            partial_tp_price, partial_tp_ratio, partial_done, breakeven_trigger_price,
            entry_reason, opened_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const p of data.positions) {
          insPos.run(
            p.strategy_id, p.product_code, Number(p.size), Number(p.avg_entry_price),
            Number(p.invested_jpy), Number(p.entry_fee_jpy), Number(p.highest_price),
            Number(p.stop_loss), Number(p.take_profit), Number(p.trailing_atr_mult || 0),
            Number(p.partial_tp_price || 0), Number(p.partial_tp_ratio || 0),
            Number(p.partial_done || 0), Number(p.breakeven_trigger_price || 0),
            p.entry_reason || '', Number(p.opened_at), Date.now()
          );
        }
      }

      if (Array.isArray(data.trades) && data.trades.length > 0) {
        const insTr = db.prepare(`
          INSERT OR IGNORE INTO trades (
            id, strategy_id, mode, product_code, side, order_type, price, size,
            notional_jpy, fee_jpy, gross_pnl_jpy, net_pnl_jpy, net_return_pct,
            hold_minutes, reason, executed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const t of data.trades) {
          insTr.run(
            Number(t.id), t.strategy_id, t.mode, t.product_code, t.side, t.order_type,
            Number(t.price), Number(t.size), Number(t.notional_jpy), Number(t.fee_jpy),
            Number(t.gross_pnl_jpy), Number(t.net_pnl_jpy), Number(t.net_return_pct),
            Number(t.hold_minutes), t.reason || '', Number(t.executed_at)
          );
        }
      }

      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }

    return {
      ok: true,
      restoredAccounts: (data.accounts || []).length,
      restoredPositions: (data.positions || []).length,
      restoredTrades: (data.trades || []).length
    };
  }
}
