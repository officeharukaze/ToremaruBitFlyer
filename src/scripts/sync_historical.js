import { syncHistoricalCandles, loadCandlesFromDb } from '../exchange/historical_loader.js';
import { PRODUCT_CODES } from '../config/markets.js';

async function main() {
  console.log('=== bitFlyer対象4銘柄 (BTC/ETH/XRP/XLM) JPY履歴データ同期開始 ===');
  await syncHistoricalCandles({ timeframe: '4hour', days: 365 });
  await syncHistoricalCandles({ timeframe: '1hour', days: 180 });
  await syncHistoricalCandles({ timeframe: '15min', days: 45 });

  for (const code of PRODUCT_CODES) {
    const c4h = loadCandlesFromDb(code, '4hour', 5000);
    const c1h = loadCandlesFromDb(code, '1hour', 5000);
    const c15m = loadCandlesFromDb(code, '15min', 5000);
    console.log(
      `${code}: 4h=${c4h.length}本, 1h=${c1h.length}本, 15m=${c15m.length}本 (最新終値: ¥${c1h[c1h.length - 1]?.close})`
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
