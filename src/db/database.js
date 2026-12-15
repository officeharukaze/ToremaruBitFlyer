import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_SYSTEM_CONFIG } from '../config/markets.js';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const DEFAULT_DB_PATH = path.join(DATA_DIR, 'trading.db');

let dbInstance = null;
let currentDbPath = null;

export function getDb() {
  const targetPath = process.env.TRADING_DB_PATH
    ? path.resolve(process.env.TRADING_DB_PATH)
    : DEFAULT_DB_PATH;
  if (dbInstance && currentDbPath === targetPath) return dbInstance;
  const targetDir = path.dirname(targetPath);
  if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true });
  }
  const db = new DatabaseSync(targetPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  initSchema(db);
  dbInstance = db;
  currentDbPath = targetPath;
  return db;
}

function initSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS system_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS candles (
      product_code TEXT NOT NULL,
      timeframe TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      open REAL NOT NULL,
      high REAL NOT NULL,
      low REAL NOT NULL,
      close REAL NOT NULL,
      volume REAL NOT NULL,
      source TEXT DEFAULT 'historical',
      PRIMARY KEY (product_code, timeframe, timestamp)
    );

    CREATE INDEX IF NOT EXISTS idx_candles_lookup
      ON candles (product_code, timeframe, timestamp DESC);

    CREATE TABLE IF NOT EXISTS strategy_accounts (
      strategy_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      initial_capital REAL NOT NULL,
      cash_jpy REAL NOT NULL,
      reserved_cash_jpy REAL NOT NULL DEFAULT 0,
      peak_equity REAL NOT NULL,
      daily_start_equity REAL NOT NULL,
      daily_reset_date TEXT NOT NULL,
      total_trades INTEGER NOT NULL DEFAULT 0,
      winning_trades INTEGER NOT NULL DEFAULT 0,
      total_fees_jpy REAL NOT NULL DEFAULT 0,
      realized_pnl_jpy REAL NOT NULL DEFAULT 0,
      halted_reason TEXT DEFAULT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS positions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      strategy_id TEXT NOT NULL,
      product_code TEXT NOT NULL,
      size REAL NOT NULL,
      avg_entry_price REAL NOT NULL,
      invested_jpy REAL NOT NULL,
      entry_fee_jpy REAL NOT NULL,
      highest_price REAL NOT NULL,
      stop_loss REAL NOT NULL,
      take_profit REAL NOT NULL,
      trailing_atr_mult REAL NOT NULL DEFAULT 2.5,
      partial_tp_price REAL NOT NULL DEFAULT 0,
      partial_tp_ratio REAL NOT NULL DEFAULT 0,
      partial_done INTEGER NOT NULL DEFAULT 0,
      breakeven_trigger_price REAL NOT NULL DEFAULT 0,
      entry_reason TEXT NOT NULL,
      opened_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE (strategy_id, product_code)
    );

    CREATE TABLE IF NOT EXISTS open_orders (
      order_id TEXT PRIMARY KEY,
      strategy_id TEXT NOT NULL,
      mode TEXT NOT NULL,
      product_code TEXT NOT NULL,
      side TEXT NOT NULL,
      order_type TEXT NOT NULL,
      price REAL,
      size REAL NOT NULL,
      filled_size REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      reason TEXT NOT NULL,
      exchange_acceptance_id TEXT,
      expires_at INTEGER NOT NULL,
      meta_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS trades (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      strategy_id TEXT NOT NULL,
      mode TEXT NOT NULL,
      product_code TEXT NOT NULL,
      side TEXT NOT NULL,
      order_type TEXT NOT NULL,
      price REAL NOT NULL,
      size REAL NOT NULL,
      notional_jpy REAL NOT NULL,
      fee_jpy REAL NOT NULL,
      gross_pnl_jpy REAL DEFAULT 0,
      net_pnl_jpy REAL DEFAULT 0,
      net_return_pct REAL DEFAULT 0,
      hold_minutes REAL DEFAULT 0,
      reason TEXT NOT NULL,
      position_backup_json TEXT DEFAULT NULL,
      audited INTEGER NOT NULL DEFAULT 0,
      executed_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_trades_strategy_time
      ON trades (strategy_id, executed_at DESC);

    CREATE TABLE IF NOT EXISTS equity_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      strategy_id TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      equity_jpy REAL NOT NULL,
      cash_jpy REAL NOT NULL,
      position_value_jpy REAL NOT NULL,
      drawdown_pct REAL NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_equity_strategy_time
      ON equity_snapshots (strategy_id, timestamp ASC);

    CREATE TABLE IF NOT EXISTS backtest_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_group_id TEXT NOT NULL,
      strategy_id TEXT NOT NULL,
      strategy_name TEXT NOT NULL,
      timeframe TEXT NOT NULL,
      days INTEGER NOT NULL,
      initial_capital REAL NOT NULL,
      final_equity REAL NOT NULL,
      net_return_pct REAL NOT NULL,
      max_drawdown_pct REAL NOT NULL,
      win_rate_pct REAL NOT NULL,
      profit_factor REAL NOT NULL,
      sharpe_ratio REAL NOT NULL,
      total_trades INTEGER NOT NULL,
      total_fees_jpy REAL NOT NULL,
      benchmark_return_pct REAL NOT NULL,
      summary_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS system_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      level TEXT NOT NULL,
      category TEXT NOT NULL,
      message TEXT NOT NULL,
      detail_json TEXT,
      created_at INTEGER NOT NULL
    );
  `);

  // Safe column migrations for existing trading.db
  for (const colDef of [
    'partial_tp_price REAL NOT NULL DEFAULT 0',
    'partial_tp_ratio REAL NOT NULL DEFAULT 0',
    'partial_done INTEGER NOT NULL DEFAULT 0',
    'breakeven_trigger_price REAL NOT NULL DEFAULT 0'
  ]) {
    try {
      db.exec(`ALTER TABLE positions ADD COLUMN ${colDef};`);
    } catch {}
  }

  for (const colDef of [
    'position_backup_json TEXT DEFAULT NULL',
    'audited INTEGER NOT NULL DEFAULT 0'
  ]) {
    try {
      db.exec(`ALTER TABLE trades ADD COLUMN ${colDef};`);
    } catch {}
  }

  // Initialize default config if missing
  const row = db.prepare('SELECT value FROM system_settings WHERE key = ?').get('config');
  if (!row) {
    db.prepare('INSERT INTO system_settings (key, value, updated_at) VALUES (?, ?, ?)')
      .run('config', JSON.stringify(DEFAULT_SYSTEM_CONFIG), Date.now());
  }
}

export function getSystemConfig() {
  const db = getDb();
  const row = db.prepare('SELECT value FROM system_settings WHERE key = ?').get('config');
  if (!row) return structuredClone(DEFAULT_SYSTEM_CONFIG);
  try {
    const parsed = JSON.parse(row.value);
    return {
      ...DEFAULT_SYSTEM_CONFIG,
      ...parsed,
      risk: { ...DEFAULT_SYSTEM_CONFIG.risk, ...(parsed.risk || {}) }
    };
  } catch {
    return structuredClone(DEFAULT_SYSTEM_CONFIG);
  }
}

export function saveSystemConfig(partial) {
  const db = getDb();
  const current = getSystemConfig();
  const merged = {
    ...current,
    ...partial,
    risk: { ...current.risk, ...(partial.risk || {}) }
  };
  db.prepare(`
    INSERT INTO system_settings (key, value, updated_at)
    VALUES ('config', ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(JSON.stringify(merged), Date.now());
  return merged;
}

export function logSystemEvent(level, category, message, detail = null) {
  try {
    const db = getDb();
    db.prepare(`
      INSERT INTO system_logs (level, category, message, detail_json, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(level, category, message, detail ? JSON.stringify(detail) : null, Date.now());

    // Keep logs bounded to 2,000 entries
    db.prepare(`
      DELETE FROM system_logs WHERE id NOT IN (
        SELECT id FROM system_logs ORDER BY id DESC LIMIT 2000
      )
    `).run();
  } catch (err) {
    console.error('[LOG_ERR]', err.message);
  }
}
