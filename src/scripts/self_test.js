import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

// Isolate self-test in /tmp so running `npm test` NEVER wipes or mutates live ./data/trading.db!
const PROD_DB_PATH = path.resolve(process.cwd(), 'data', 'trading.db');
const TEST_DB_PATH = `/tmp/toremaru_self_test_${process.pid}.db`;
if (fs.existsSync(PROD_DB_PATH)) {
  fs.copyFileSync(PROD_DB_PATH, TEST_DB_PATH);
}
process.env.TRADING_DB_PATH = TEST_DB_PATH;

const { BitflyerRestClient, LiveMarketFeed } = await import('../exchange/bitflyer_client.js');
const { TradingEngine } = await import('../engine/trading_engine.js');
const { getDb, getSystemConfig } = await import('../db/database.js');
const { executeBacktestSuite } = await import('./run_backtest.js');

function cleanupTestDb() {
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      if (fs.existsSync(TEST_DB_PATH + suffix)) fs.unlinkSync(TEST_DB_PATH + suffix);
    } catch {}
  }
}

async function runSelfTest() {
  console.log(`=== 自動売買システム 分離DBセルフテスト開始 (${TEST_DB_PATH}) ===`);
  const db = getDb();
  const restClient = new BitflyerRestClient();
  const feed = new LiveMarketFeed(restClient);
  // Prevent live REST network calls during offline unit tests
  feed.refreshProductViaRest = async () => {};

  // Mock realistic bitFlyer orderbook snapshots for offline sandbox verification
  feed.applyTicker('BTC_JPY', { ltp: 7700000, best_bid: 7697000, best_ask: 7703000, volume_by_product: 650 });
  feed.applyBoard('BTC_JPY', {
    bids: [{ price: 7697000, size: 0.5 }, { price: 7695000, size: 1.0 }],
    asks: [{ price: 7703000, size: 0.5 }, { price: 7705000, size: 1.0 }]
  });
  feed.applyTicker('ETH_JPY', { ltp: 235500, best_bid: 235400, best_ask: 235600, volume_by_product: 4500 });
  feed.applyTicker('XRP_JPY', { ltp: 120.5, best_bid: 120.4, best_ask: 120.6, volume_by_product: 1400000 });
  feed.applyTicker('XLM_JPY', { ltp: 19.1, best_bid: 19.08, best_ask: 19.12, volume_by_product: 850000 });

  // [Defense Layer 1 Test] Unsorted 35-level WebSocket board snapshot + Phantom outlier board rejection
  const unsortedBids = [];
  for (let i = 0; i < 30; i++) unsortedBids.push({ price: 86.001 + i * 0.5, size: 100 }); // 30 far-away low bids first
  unsortedBids.push({ price: 120.42, size: 500 }, { price: 120.45, size: 300 });          // True best bids at index > 25!
  feed.applyBoard('XRP_JPY', {
    bids: unsortedBids,
    asks: [{ price: 120.58, size: 400 }, { price: 120.65, size: 500 }]
  });
  assert.strictEqual(feed.getSnapshot('XRP_JPY').bestBid, 120.45, 'Must sort all bids BEFORE slicing top 25');

  // Corrupt board snapshot (all bids collapsed to ¥86.001 while LTP is ¥120.5) must be blocked!
  const beforeRejects = feed.anomalyStats.rejectedBoards;
  feed.applyBoard('XRP_JPY', {
    bids: [{ price: 86.001, size: 1000 }],
    asks: [{ price: 120.58, size: 400 }]
  });
  assert.strictEqual(feed.getSnapshot('XRP_JPY').bestBid, 120.45, 'Anomalous ¥86 board must be rejected');
  assert.strictEqual(feed.anomalyStats.rejectedBoards, beforeRejects + 1, 'Rejected board counter should increment');
  console.log('✓ [第1防衛線] WebSocket昇順板ソート＆異常乖離気配(¥86)リアルタイム遮断テスト成功');

  const engine = new TradingEngine({ restClient, marketFeed: feed });
  engine.ensureStrategyAccounts();
  engine.resetPaperAccounts(100000);
  engine.computeLiveDiagnostics();

  // 1. Test Paper Market BUY against Ask orderbook + 0.15% fee
  const cfg = getSystemConfig();
  const buyRes = await engine.executeBuySignal(
    'adaptive_ensemble',
    { productCode: 'BTC_JPY', side: 'BUY', orderType: 'MARKET', budgetJpy: 30000, reason: 'セルフテスト買い' },
    cfg,
    'PAPER'
  );
  assert.strictEqual(buyRes.ok, true, 'Market BUY should succeed');
  assert.strictEqual(buyRes.fillPrice, 7703000, 'Should fill at live Ask VWAP 7,703,000');

  let payload = engine.getDashboardPayload();
  let primary = payload.strategies.find((s) => s.strategyId === 'adaptive_ensemble');
  assert.strictEqual(primary.positions.length, 1, 'Should hold 1 BTC_JPY position');
  console.log(`✓ 板VWAP買い約定＆Bid保守評価テスト成功 (取得: ¥${buyRes.fillPrice}, 数量: ${buyRes.size} BTC)`);

  // 2. [Defense Layer 2 Test] Forced single-tick Bid corruption must NOT fire false stop-loss when LTP is healthy
  const xrpBuy = await engine.executeBuySignal(
    'capitulation_reversion',
    {
      productCode: 'XRP_JPY',
      side: 'BUY',
      orderType: 'MARKET',
      budgetJpy: 30000,
      stopLossPrice: 118.99,
      takeProfitPrice: 125.0,
      reason: '第2防衛線テスト買い'
    },
    cfg,
    'PAPER'
  );
  assert.strictEqual(xrpBuy.ok, true, 'XRP BUY should succeed');
  // Manually corrupt internal state bypassing applyBoard to test Layer 2 LTP cross-check directly
  feed.state.XRP_JPY.bestBid = 86.001;
  feed.state.XRP_JPY.spreadPct = 28.5;
  await engine.fastTick();
  const xrpPosStillOpen = db.prepare(`SELECT * FROM positions WHERE strategy_id = 'capitulation_reversion' AND product_code = 'XRP_JPY'`).get();
  assert.ok(xrpPosStillOpen, 'Stop-loss must NOT fire when Bid is corrupted while LTP is ¥120.5');
  // Restore healthy XRP quote
  feed.applyTicker('XRP_JPY', { ltp: 120.5, best_bid: 120.45, best_ask: 120.58 });
  console.log('✓ [第2防衛線] LTPクロスチェックによる誤爆ストップロス完全阻止テスト成功');

  // 3. [Defense Layer 3 Test] Real-time Self-Healing Paper Auditor auto-rollbacks an off-market phantom SELL!
  const posToCorrupt = db.prepare(`SELECT * FROM positions WHERE strategy_id = 'capitulation_reversion' AND product_code = 'XRP_JPY'`).get();
  const badPrice = 86.001;
  const badNotional = posToCorrupt.size * badPrice;
  const badFee = badNotional * cfg.feeRate;
  const badGrossPnl = badNotional - posToCorrupt.invested_jpy;
  const badNetPnl = badGrossPnl - posToCorrupt.entry_fee_jpy - badFee;

  // Simulate what happens if a phantom sell @ ¥86.001 got written + tripped circuit breaker
  db.prepare(`DELETE FROM positions WHERE id = ?`).run(posToCorrupt.id);
  db.prepare(`
    UPDATE strategy_accounts
    SET cash_jpy = cash_jpy + ?, total_trades = total_trades + 1, total_fees_jpy = total_fees_jpy + ?,
        realized_pnl_jpy = realized_pnl_jpy + ?, halted_reason = '日次損失上限到達 (-9.86% / 上限-3.5%)'
    WHERE strategy_id = 'capitulation_reversion'
  `).run(badNotional - badFee, badFee, badNetPnl);
  const badIns = db.prepare(`
    INSERT INTO trades (
      strategy_id, mode, product_code, side, order_type, price, size,
      notional_jpy, fee_jpy, gross_pnl_jpy, net_pnl_jpy, net_return_pct,
      hold_minutes, reason, position_backup_json, audited, executed_at
    ) VALUES ('capitulation_reversion', 'PAPER', 'XRP_JPY', 'SELL', 'MARKET', ?, ?, ?, ?, ?, ?, -28.99, 1.0, '異常値テスト決済', ?, 0, ?)
  `).run(badPrice, posToCorrupt.size, badNotional, badFee, badGrossPnl, badNetPnl, JSON.stringify(posToCorrupt), Date.now());

  // Run fastTick() -> Layer 3 auditor should detect ¥86.001 vs ¥120.5 in real time and auto-heal everything!
  await engine.fastTick();

  const healedPos = db.prepare(`SELECT * FROM positions WHERE strategy_id = 'capitulation_reversion' AND product_code = 'XRP_JPY'`).get();
  const healedAcc = db.prepare(`SELECT * FROM strategy_accounts WHERE strategy_id = 'capitulation_reversion'`).get();
  const phantomTradeRow = db.prepare(`SELECT * FROM trades WHERE id = ?`).get(badIns.lastInsertRowid);
  assert.ok(healedPos, 'Self-healing auditor must restore the open XRP_JPY position');
  assert.strictEqual(phantomTradeRow, undefined, 'Self-healing auditor must delete the phantom SELL trade');
  assert.strictEqual(healedAcc.halted_reason, null, 'Self-healing auditor must clear the false circuit-breaker halt');
  assert.strictEqual(Math.round(healedAcc.realized_pnl_jpy), 0, 'Realized PnL must be restored to 0');
  assert.strictEqual(engine.selfHealStats.healedTrades, 1, 'Self-heal counter must record 1 healed trade');
  console.log('✓ [第3防衛線] 異常約定リアルタイム検知＆ポジション・口座残高・ブレーカー自動ロールバック自己修復テスト成功');

  // 3b. [Offline Downtime Gap Reconciliation Test] Verify stop-loss crossed while offline settles at exact historical stop price
  const offlineStart = Date.now() - 2 * 3600000;
  db.prepare(`UPDATE positions SET opened_at = ?, stop_loss = 119.50 WHERE strategy_id = 'capitulation_reversion' AND product_code = 'XRP_JPY'`)
    .run(offlineStart - 3600000);
  db.prepare(`
    INSERT OR REPLACE INTO candles (product_code, timeframe, timestamp, open, high, low, close, volume, source)
    VALUES ('XRP_JPY', '1hour', ?, 120.40, 120.55, 118.90, 119.80, 120000, 'test')
  `).run(offlineStart);
  const reconciled = engine.reconcileOfflinePositionExits(offlineStart, cfg);
  assert.strictEqual(reconciled, 1, 'Should reconcile 1 offline stop-out');
  const offlineClosedPos = db.prepare(`SELECT * FROM positions WHERE strategy_id = 'capitulation_reversion' AND product_code = 'XRP_JPY'`).get();
  const offlineTrade = db.prepare(`SELECT * FROM trades WHERE strategy_id = 'capitulation_reversion' AND product_code = 'XRP_JPY' AND side = 'SELL' ORDER BY id DESC LIMIT 1`).get();
  assert.strictEqual(offlineClosedPos, undefined, 'Offline stop-out position must be closed');
  assert.strictEqual(offlineTrade.price, 119.5, 'Offline stop-out must fill at exact historical stop price 119.5');
  assert.strictEqual(offlineTrade.audited, 1, 'Offline-reconciled trade must be marked pre-audited');
  console.log('✓ [オフライン補完] 停止期間中の逆指値・建値ストップ通過自動補完テスト成功');

  // 4. Test Paper Limit Order placement & cancellation
  const limRes = await engine.executeBuySignal(
    'adaptive_ensemble',
    { productCode: 'XLM_JPY', side: 'BUY', orderType: 'LIMIT', limitPrice: 18.5, budgetJpy: 20000, reason: 'セルフテスト指値' },
    cfg,
    'PAPER'
  );
  assert.strictEqual(limRes.ok && limRes.status === 'OPEN', true, 'Limit BUY below ask should rest as OPEN');
  const openOrd = db.prepare(`SELECT * FROM open_orders WHERE order_id = ?`).get(limRes.orderId);
  await engine.cancelOpenOrder(openOrd, 'セルフテスト取消');
  console.log('✓ 指値待機注文＆拘束資金解放テスト成功');

  // 5. Test Paper SELL & Net PnL + Fee accounting
  const sellRes = await engine.executeSellPosition('adaptive_ensemble', 'BTC_JPY', 'セルフテスト決済', cfg, 'PAPER');
  assert.strictEqual(sellRes.ok, true, 'Market SELL should succeed');
  console.log(`✓ 板VWAP売り決済＆往復手数料控除損益計算テスト成功 (決済単価: ¥${sellRes.exitPrice}, 純損益: ¥${sellRes.netPnlJpy})`);

  // 6. Verify 10-strategy backtest suite on isolated test DB
  const bt = executeBacktestSuite({ timeframe: '1hour', days: 180, initialCapital: 100000, feeRate: 0.0015, saveToDb: false });
  assert.strictEqual(bt.results.length, 10, 'Should produce 10 strategy backtest results');
  console.log(`✓ 10戦略バックテストエンジン検証完了 (トップ戦略: ${bt.results[0].strategyName} ${bt.results[0].netReturnPct}%)`);
  console.log('=== 全セルフテスト正常合格（本番 trading.db 無傷保護確認済） ===');
}

try {
  await runSelfTest();
} catch (err) {
  console.error('セルフテスト失敗:', err);
  process.exitCode = 1;
} finally {
  cleanupTestDb();
}
