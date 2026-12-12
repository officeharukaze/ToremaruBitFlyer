import { BitflyerRestClient, LiveMarketFeed } from './exchange/bitflyer_client.js';
import { TradingEngine } from './engine/trading_engine.js';
import { createDashboardServer } from './server/http_server.js';
import { getDb, logSystemEvent } from './db/database.js';
import { executeBacktestSuite } from './scripts/run_backtest.js';
import { SakuraRemoteSync, loadSakuraSyncConfig } from './remote/sakura_sync.js';

const PORT = Number(process.env.PORT || 3456);

async function bootstrap() {
  console.log('==============================================================');
  console.log('  bitFlyer 現物4銘柄 (BTC / ETH / XRP / XLM) 自動売買システム');
  console.log('==============================================================');

  const db = getDb();
  const restClient = new BitflyerRestClient();
  const marketFeed = new LiveMarketFeed(restClient);

  console.log('[1/4] bitFlyer リアルタイム市場フィード (WebSocket + 板情報) 接続中...');
  await marketFeed.start();

  const engine = new TradingEngine({ restClient, marketFeed });
  console.log('[2/4] マルチ戦略エンジン＆履歴ローソク足データ初期化中...');
  await engine.init();

  // Seed initial backtest benchmark in DB if empty so Strategy Lab tab shows results immediately
  const btCount = db.prepare(`SELECT COUNT(*) AS cnt FROM backtest_runs`).get()?.cnt || 0;
  if (btCount === 0) {
    console.log('[3/4] 初回180日バックテスト検証データを生成中...');
    executeBacktestSuite({ timeframe: '1hour', days: 180, initialCapital: 300000, feeRate: 0.0015, saveToDb: true });
  } else {
    console.log('[3/4] 保存済みバックテスト検証データ読込完了');
  }

  engine.start();

  const sakuraSync = new SakuraRemoteSync(engine);
  const sakuraCfg = loadSakuraSyncConfig();
  if (sakuraCfg.enabled) {
    sakuraSync.start(60000);
    console.log(`[Sync] さくらリモートSQLite＆スマホモニター自動同期: 有効 (${sakuraCfg.syncUrl})`);
  }

  await createDashboardServer({ engine, restClient, marketFeed, port: PORT });
  console.log(`[4/4] 運用管理Webダッシュボード起動完了: http://localhost:${PORT}`);
  logSystemEvent('INFO', 'SYSTEM', `システム起動完了 — ダッシュボード http://localhost:${PORT}`);

  const shutdown = () => {
    console.log('\nシステムを安全にシャットダウンしています...');
    sakuraSync.stop();
    engine.stop();
    marketFeed.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

bootstrap().catch((err) => {
  console.error('起動エラー:', err);
  process.exit(1);
});
