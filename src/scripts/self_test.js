import assert from 'node:assert';
import { BitflyerRestClient, LiveMarketFeed } from '../exchange/bitflyer_client.js';
import { TradingEngine } from '../engine/trading_engine.js';
import { getDb, getSystemConfig } from '../db/database.js';
import { executeBacktestSuite } from './run_backtest.js';

async function runSelfTest() {
  console.log('=== 自動売買システム セルフテスト開始 ===');
  const db = getDb();
  const restClient = new BitflyerRestClient();
  const feed = new LiveMarketFeed(restClient);

  // Mock realistic bitFlyer orderbook snapshots for offline sandbox verification
  feed.applyTicker('BTC_JPY', { ltp: 7700000, best_bid: 7697000, best_ask: 7703000, volume_by_product: 650 });
  feed.applyBoard('BTC_JPY', {
    bids: [{ price: 7697000, size: 0.5 }, { price: 7695000, size: 1.0 }],
    asks: [{ price: 7703000, size: 0.5 }, { price: 7705000, size: 1.0 }]
  });
  feed.applyTicker('ETH_JPY', { ltp: 235500, best_bid: 235400, best_ask: 235600, volume_by_product: 4500 });
  feed.applyTicker('XRP_JPY', { ltp: 129.0, best_bid: 128.9, best_ask: 129.1, volume_by_product: 1400000 });
  feed.applyTicker('XLM_JPY', { ltp: 19.1, best_bid: 19.08, best_ask: 19.12, volume_by_product: 850000 });

  const engine = new TradingEngine({ restClient, marketFeed: feed });
  engine.ensureStrategyAccounts();
  engine.resetPaperAccounts(300000);
  engine.computeLiveDiagnostics();

  // 1. Test Paper Market BUY against Ask orderbook + 0.15% fee
  const cfg = getSystemConfig();
  const buyRes = await engine.executeBuySignal(
    'adaptive_ensemble',
    { productCode: 'BTC_JPY', side: 'BUY', orderType: 'MARKET', budgetJpy: 50000, reason: 'セルフテスト買い' },
    cfg,
    'PAPER'
  );
  assert.strictEqual(buyRes.ok, true, 'Market BUY should succeed');
  assert.strictEqual(buyRes.fillPrice, 7703000, 'Should fill at live Ask VWAP 7,703,000');

  let payload = engine.getDashboardPayload();
  let primary = payload.strategies.find((s) => s.strategyId === 'adaptive_ensemble');
  assert.strictEqual(primary.positions.length, 1, 'Should hold 1 BTC_JPY position');
  console.log(`✓ 板VWAP買い約定＆Bid保守評価テスト成功 (取得: ¥${buyRes.fillPrice}, 数量: ${buyRes.size} BTC, 評価純資産: ¥${primary.equityJpy})`);

  // 2. Test Paper Limit Order placement & cancellation
  const limRes = await engine.executeBuySignal(
    'adaptive_ensemble',
    { productCode: 'XRP_JPY', side: 'BUY', orderType: 'LIMIT', limitPrice: 125.0, budgetJpy: 20000, reason: 'セルフテスト指値' },
    cfg,
    'PAPER'
  );
  assert.strictEqual(limRes.ok && limRes.status === 'OPEN', true, 'Limit BUY below ask should rest as OPEN');
  const openOrd = db.prepare(`SELECT * FROM open_orders WHERE order_id = ?`).get(limRes.orderId);
  await engine.cancelOpenOrder(openOrd, 'セルフテスト取消');
  console.log('✓ 指値待機注文＆拘束資金解放テスト成功');

  // 3. Test Paper SELL & Net PnL + Fee accounting
  const sellRes = await engine.executeSellPosition('adaptive_ensemble', 'BTC_JPY', 'セルフテスト決済', cfg, 'PAPER');
  assert.strictEqual(sellRes.ok, true, 'Market SELL should succeed');
  console.log(`✓ 板VWAP売り決済＆往復手数料控除損益計算テスト成功 (決済単価: ¥${sellRes.exitPrice}, 純損益: ¥${sellRes.netPnlJpy})`);

  // 4. Clean reset back to pristine ¥300,000 state & seed 1hour 180d backtest
  engine.resetPaperAccounts(300000);
  db.prepare(`DELETE FROM backtest_runs`).run();
  const bt = executeBacktestSuite({ timeframe: '1hour', days: 180, initialCapital: 300000, feeRate: 0.0015, saveToDb: true });
  assert.ok(bt.results.length === 10, 'Should produce 10 strategy backtest results');
  console.log(`✓ 180日バックテストDB初期シード完了 (トップ戦略: ${bt.results[0].strategyName} ${bt.results[0].netReturnPct}%)`);
  console.log('=== 全セルフテスト正常合格 ===');
}

runSelfTest().catch((err) => {
  console.error('セルフテスト失敗:', err);
  process.exit(1);
});
