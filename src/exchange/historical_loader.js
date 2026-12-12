import { MARKETS, PRODUCT_CODES } from '../config/markets.js';
import { getDb, logSystemEvent } from '../db/database.js';

function formatYMD(dateObj) {
  const y = dateObj.getUTCFullYear();
  const m = String(dateObj.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dateObj.getUTCDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

/**
 * Fetch and cache JPY historical OHLCV candles for BTC_JPY, ETH_JPY, XRP_JPY, XLM_JPY.
 * Supports timeframes: '15min', '1hour', '4hour', '1day'
 */
export async function syncHistoricalCandles({
  timeframe = '1hour',
  days = 120,
  productCodes = PRODUCT_CODES,
  forceToday = true
} = {}) {
  const db = getDb();
  const insertStmt = db.prepare(`
    INSERT INTO candles (product_code, timeframe, timestamp, open, high, low, close, volume, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(product_code, timeframe, timestamp) DO UPDATE SET
      open = excluded.open,
      high = excluded.high,
      low = excluded.low,
      close = excluded.close,
      volume = excluded.volume
  `);

  const now = new Date();
  let totalInserted = 0;

  if (timeframe === '4hour' || timeframe === '1day') {
    const years = new Set([now.getUTCFullYear(), now.getUTCFullYear() - 1]);
    for (const code of productCodes) {
      const pair = MARKETS[code].bitbankPair;
      for (const year of years) {
        try {
          const url = `https://public.bitbank.cc/${pair}/candlestick/${timeframe}/${year}`;
          const res = await fetch(url, { signal: AbortSignal.timeout(12000) });
          const json = await res.json();
          const ohlcv = json?.data?.candlestick?.[0]?.ohlcv;
          if (!Array.isArray(ohlcv)) continue;

          db.exec('BEGIN');
          try {
            for (const row of ohlcv) {
              const [o, h, l, c, v, ts] = row;
              insertStmt.run(code, timeframe, Number(ts), Number(o), Number(h), Number(l), Number(c), Number(v), 'jpy_spot');
              totalInserted++;
            }
            db.exec('COMMIT');
          } catch (e) {
            db.exec('ROLLBACK');
            throw e;
          }
        } catch (err) {
          // Year may not exist or network hiccup
        }
      }
    }
    return totalInserted;
  }

  // Daily-partitioned timeframes: '15min' | '1hour'
  const existingDaysStmt = db.prepare(`
    SELECT MIN(timestamp) AS min_ts, MAX(timestamp) AS max_ts, COUNT(*) AS cnt
    FROM candles
    WHERE product_code = ? AND timeframe = ?
  `);

  for (const code of productCodes) {
    const pair = MARKETS[code].bitbankPair;
    const existing = existingDaysStmt.get(code, timeframe);
    const todayYmd = formatYMD(now);
    const yesterdayYmd = formatYMD(new Date(now.getTime() - 86400 * 1000));

    // Check which dates already have complete data in DB
    const existingDatesRows = db.prepare(`
      SELECT DISTINCT strftime('%Y%m%d', timestamp / 1000, 'unixepoch') AS ymd, COUNT(*) AS c
      FROM candles
      WHERE product_code = ? AND timeframe = ?
      GROUP BY ymd
    `).all(code, timeframe);

    const completeDates = new Set();
    const minBarsForComplete = timeframe === '1hour' ? 23 : 90;
    for (const r of existingDatesRows) {
      if (r.c >= minBarsForComplete && r.ymd !== todayYmd && r.ymd !== yesterdayYmd) {
        completeDates.add(r.ymd);
      }
    }

    const datesToFetch = [];
    for (let i = days; i >= 0; i--) {
      const dt = new Date(now.getTime() - i * 86400 * 1000);
      const ymd = formatYMD(dt);
      if (!completeDates.has(ymd) || (forceToday && (ymd === todayYmd || ymd === yesterdayYmd))) {
        datesToFetch.push(ymd);
      }
    }

    // Fetch in batches of 8 concurrent requests
    const batchSize = 8;
    for (let i = 0; i < datesToFetch.length; i += batchSize) {
      const batch = datesToFetch.slice(i, i + batchSize);
      const results = await Promise.all(
        batch.map(async (ymd) => {
          try {
            const url = `https://public.bitbank.cc/${pair}/candlestick/${timeframe}/${ymd}`;
            const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
            const json = await res.json();
            return json?.data?.candlestick?.[0]?.ohlcv || [];
          } catch {
            return [];
          }
        })
      );

      db.exec('BEGIN');
      try {
        for (const ohlcv of results) {
          for (const row of ohlcv) {
            const [o, h, l, c, v, ts] = row;
            insertStmt.run(code, timeframe, Number(ts), Number(o), Number(h), Number(l), Number(c), Number(v), 'jpy_spot');
            totalInserted++;
          }
        }
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    }
  }

  logSystemEvent('INFO', 'DATA_SYNC', `履歴ローソク足同期完了 (${timeframe}, ${days}日分, 更新件数: ${totalInserted})`);
  return totalInserted;
}

/**
 * Update the current live candle bar using bitFlyer's exact live LTP
 */
export function updateLiveCandleInMemory(candles, liveSnapshot, timeframe = '1hour') {
  if (!liveSnapshot || !(liveSnapshot.ltp > 0)) return candles;
  const intervalMs =
    timeframe === '15min' ? 15 * 60 * 1000 :
    timeframe === '1hour' ? 60 * 60 * 1000 :
    timeframe === '4hour' ? 4 * 60 * 60 * 1000 :
    24 * 60 * 60 * 1000;

  const bucketTs = Math.floor(Date.now() / intervalMs) * intervalMs;
  const price = liveSnapshot.ltp;
  const out = candles.slice();

  if (out.length === 0) {
    out.push({
      timestamp: bucketTs,
      open: price,
      high: price,
      low: price,
      close: price,
      volume: 0
    });
    return out;
  }

  const last = { ...out[out.length - 1] };
  if (last.timestamp === bucketTs) {
    last.high = Math.max(last.high, price);
    last.low = Math.min(last.low, price);
    last.close = price;
    out[out.length - 1] = last;
  } else if (bucketTs > last.timestamp) {
    out.push({
      timestamp: bucketTs,
      open: last.close,
      high: Math.max(last.close, price),
      low: Math.min(last.close, price),
      close: price,
      volume: 0
    });
  }
  return out;
}

export function loadCandlesFromDb(productCode, timeframe = '1hour', limit = 3000) {
  const db = getDb();
  const rows = db.prepare(`
    SELECT timestamp, open, high, low, close, volume
    FROM candles
    WHERE product_code = ? AND timeframe = ?
    ORDER BY timestamp DESC
    LIMIT ?
  `).all(productCode, timeframe, limit);
  return rows.reverse();
}
