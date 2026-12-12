import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { PRODUCT_CODES } from '../config/markets.js';
import { loadCandlesFromDb } from '../exchange/historical_loader.js';
import { runPortfolioBacktest } from '../backtest/simulator.js';
import { STRATEGIES } from '../strategies/strategies.js';
import { getDb } from '../db/database.js';

export function executeBacktestSuite({
  timeframe = '1hour',
  days = 180,
  startTs = null,
  endTs = null,
  initialCapital = 300000,
  feeRate = 0.0015,
  saveToDb = true
} = {}) {
  const candlesByProduct = {};
  for (const code of PRODUCT_CODES) {
    candlesByProduct[code] = loadCandlesFromDb(code, timeframe, 20000);
  }

  const runGroupId = crypto.randomUUID();
  const results = [];
  const db = getDb();
  const insertStmt = db.prepare(`
    INSERT INTO backtest_runs (
      run_group_id, strategy_id, strategy_name, timeframe, days,
      initial_capital, final_equity, net_return_pct, max_drawdown_pct,
      win_rate_pct, profit_factor, sharpe_ratio, total_trades,
      total_fees_jpy, benchmark_return_pct, summary_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (const strategy of STRATEGIES) {
    const res = runPortfolioBacktest({
      strategy,
      candlesByProduct,
      timeframe,
      days,
      startTs,
      endTs,
      initialCapital,
      feeRate
    });
    results.push(res);

    if (saveToDb) {
      insertStmt.run(
        runGroupId,
        res.strategyId,
        res.strategyName,
        res.timeframe,
        res.days,
        res.initialCapital,
        res.finalEquity,
        res.netReturnPct,
        res.maxDrawdownPct,
        res.winRatePct,
        res.profitFactor,
        res.sharpeRatio,
        res.totalTrades,
        res.totalFeesJpy,
        res.benchmarkReturnPct,
        JSON.stringify({
          perCoinStats: res.perCoinStats,
          alphaPct: res.alphaPct,
          netPnlJpy: res.netPnlJpy,
          equitySeries: res.equitySeries,
          recentTrades: res.recentTrades.slice(0, 20)
        }),
        Date.now()
      );
    }
  }

  results.sort((a, b) => b.netReturnPct - a.netReturnPct);
  return { runGroupId, timeframe, days, initialCapital, feeRate, results };
}

// Allow CLI invocation
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const suites = [
    { timeframe: '1hour', days: 180 },
    { timeframe: '4hour', days: 365 },
    { timeframe: '4hour', days: 680 },
    { timeframe: '15min', days: 45 }
  ];

  for (const s of suites) {
    const out = executeBacktestSuite({ ...s, initialCapital: 300000, feeRate: 0.0015, saveToDb: s.timeframe === '1hour' });
    console.log(`\n========================================================================`);
    console.log(`バックテスト結果 [${s.timeframe} / 過去${s.days}日 / 初期資金¥300,000 / 手数料0.15%+実測スプレッド]`);
    console.log(`4銘柄均等ガチホ(Buy&Hold)基準成績: ${out.results[0]?.benchmarkReturnPct}%`);
    console.log(`========================================================================`);
    for (const r of out.results) {
      console.log(
        `${r.strategyName.padEnd(28)} | 最終資産: ¥${String(r.finalEquity).padStart(7)} (${r.netReturnPct >= 0 ? '+' : ''}${r.netReturnPct}%) ` +
        `| 対市場α: ${r.alphaPct >= 0 ? '+' : ''}${r.alphaPct}% | 最大DD: -${r.maxDrawdownPct}% | 勝率: ${r.winRatePct}% | PF: ${r.profitFactor} | Sharpe: ${r.sharpeRatio} | 取引数: ${r.totalTrades} (手数料計¥${r.totalFeesJpy})`
      );
    }
  }
}
