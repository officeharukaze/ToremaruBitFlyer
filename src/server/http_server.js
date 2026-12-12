import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { URL } from 'node:url';
import { MARKETS, PRODUCT_CODES } from '../config/markets.js';
import { getDb, getSystemConfig, saveSystemConfig, logSystemEvent } from '../db/database.js';
import { loadApiCredentials, saveApiCredentials } from '../exchange/bitflyer_client.js';
import { loadCandlesFromDb, syncHistoricalCandles, updateLiveCandleInMemory } from '../exchange/historical_loader.js';
import { ema } from '../indicators/ta.js';
import { executeBacktestSuite } from '../scripts/run_backtest.js';

const PUBLIC_DIR = path.resolve(process.cwd(), 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml'
};

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) {
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

export function createDashboardServer({ engine, restClient, marketFeed, port = 3456 }) {
  const server = http.createServer(async (req, res) => {
    try {
      const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const pathname = parsedUrl.pathname;

      // API routes
      if (pathname === '/api/dashboard' && req.method === 'GET') {
        return sendJson(res, 200, engine.getDashboardPayload());
      }

      if (pathname === '/api/candles' && req.method === 'GET') {
        const productCode = parsedUrl.searchParams.get('productCode') || 'BTC_JPY';
        const timeframe = parsedUrl.searchParams.get('timeframe') || getSystemConfig().candleTimeframe || '1hour';
        const limit = Math.min(350, Math.max(40, Number(parsedUrl.searchParams.get('limit') || 140)));
        if (!MARKETS[productCode]) return sendJson(res, 400, { ok: false, error: '無効な銘柄コード' });

        const raw = loadCandlesFromDb(productCode, timeframe, limit + 210);
        const merged = updateLiveCandleInMemory(raw, marketFeed.getSnapshot(productCode), timeframe);
        const closes = merged.map((c) => c.close);
        const ema50Arr = ema(closes, 50);
        const ema200Arr = ema(closes, 200);

        const sliceStart = Math.max(0, merged.length - limit);
        const bars = [];
        for (let i = sliceStart; i < merged.length; i++) {
          bars.push({
            ...merged[i],
            ema50: Number.isFinite(ema50Arr[i]) ? ema50Arr[i] : null,
            ema200: Number.isFinite(ema200Arr[i]) ? ema200Arr[i] : null
          });
        }
        return sendJson(res, 200, { ok: true, productCode, timeframe, bars });
      }

      if (pathname === '/api/backtest' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const timeframe = ['15min', '1hour', '4hour'].includes(body.timeframe) ? body.timeframe : '1hour';
        const maxDays = timeframe === '15min' ? 90 : timeframe === '1hour' ? 730 : 730;
        const startTs = body.startTs ? Number(body.startTs) : null;
        const endTs = body.endTs ? Number(body.endTs) : null;
        const days = Math.min(maxDays, Math.max(7, Number(body.days || 180)));
        const initialCapital = Math.max(10000, Number(body.initialCapital || 300000));
        const feeRate = Math.max(0, Math.min(0.01, Number(body.feeRate ?? 0.0015)));

        if (startTs) {
          const db = getDb();
          const oldest = db.prepare(
            `SELECT MIN(timestamp) AS min_ts FROM candles WHERE product_code = 'BTC_JPY' AND timeframe = ?`
          ).get(timeframe);
          const barMs = timeframe === '15min' ? 900000 : timeframe === '1hour' ? 3600000 : 14400000;
          if (!oldest?.min_ts || oldest.min_ts > startTs - barMs * 210) {
            const needDays = Math.min(maxDays, Math.ceil((Date.now() - startTs) / 86400000) + 14);
            await syncHistoricalCandles({ timeframe, days: needDays, forceToday: false });
          }
        }

        const suite = executeBacktestSuite({
          timeframe,
          days,
          startTs,
          endTs,
          initialCapital,
          feeRate,
          saveToDb: true
        });
        logSystemEvent('INFO', 'BACKTEST', `Webからバックテスト実行完了 (${timeframe} / 手数料${(feeRate * 100).toFixed(2)}%)`);
        return sendJson(res, 200, { ok: true, ...suite });
      }

      if (pathname === '/api/config' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const current = getSystemConfig();

        if (body.mode === 'LIVE' && current.mode !== 'LIVE') {
          const creds = loadApiCredentials();
          if (!creds.configured) {
            return sendJson(res, 400, {
              ok: false,
              error: '本番(LIVE)モードに切り替える前に、設定タブからbitFlyer APIキーを登録・接続テストしてください'
            });
          }
          if (!body.confirmLive) {
            return sendJson(res, 400, {
              ok: false,
              error: '本番取引への切り替え確認フラグが必要です'
            });
          }
        }

        const patch = {};
        if (body.mode === 'PAPER' || body.mode === 'LIVE') patch.mode = body.mode;
        if (typeof body.tradingEnabled === 'boolean') patch.tradingEnabled = body.tradingEnabled;
        if (body.primaryStrategyId) patch.primaryStrategyId = body.primaryStrategyId;
        if (['15min', '1hour', '4hour'].includes(body.candleTimeframe)) patch.candleTimeframe = body.candleTimeframe;
        if (body.feeRate != null) patch.feeRate = Math.max(0, Math.min(0.01, Number(body.feeRate)));
        if (body.initialCapitalJpy != null) patch.initialCapitalJpy = Math.max(10000, Number(body.initialCapitalJpy));
        if (body.risk && typeof body.risk === 'object') {
          patch.risk = {};
          for (const k of ['maxDailyLossPct', 'maxDrawdownPct', 'maxTotalExposurePct', 'maxCoinExposurePct', 'minOrderJpy', 'cooldownMinutesAfterLoss']) {
            if (body.risk[k] != null && Number.isFinite(Number(body.risk[k]))) {
              patch.risk[k] = Number(body.risk[k]);
            }
          }
        }

        const updated = saveSystemConfig(patch);
        engine.computeLiveDiagnostics();
        logSystemEvent('INFO', 'CONFIG', `システム設定を更新しました (モード:${updated.mode}, 自動売買:${updated.tradingEnabled ? 'ON' : 'OFF'}, 主力:${updated.primaryStrategyId})`);
        return sendJson(res, 200, { ok: true, config: updated });
      }

      if (pathname === '/api/strategy/toggle' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const db = getDb();
        if (body.clearHalt) {
          db.prepare(`UPDATE strategy_accounts SET halted_reason = NULL WHERE strategy_id = ?`).run(body.strategyId);
          logSystemEvent('INFO', 'RISK_GUARD', `戦略 [${body.strategyId}] のサーキットブレーカー停止を解除しました`);
        }
        if (typeof body.enabled === 'boolean') {
          db.prepare(`UPDATE strategy_accounts SET enabled = ? WHERE strategy_id = ?`)
            .run(body.enabled ? 1 : 0, body.strategyId);
        }
        return sendJson(res, 200, { ok: true });
      }

      if (pathname === '/api/manual-order' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const cfg = getSystemConfig();
        const strategyId = body.strategyId || cfg.primaryStrategyId;
        const productCode = body.productCode;
        if (!PRODUCT_CODES.includes(productCode)) {
          return sendJson(res, 400, { ok: false, error: '無効な銘柄コードです' });
        }
        const budgetJpy = Math.max(5000, Number(body.budgetJpy || 30000));
        const orderType = body.orderType === 'LIMIT' ? 'LIMIT' : 'MARKET';
        const limitPrice = orderType === 'LIMIT' ? Number(body.limitPrice) : undefined;

        const result = await engine.executeBuySignal(
          strategyId,
          {
            productCode,
            side: 'BUY',
            orderType,
            limitPrice,
            budgetJpy,
            stopAtrMult: 2.5,
            trailingAtrMult: 3.0,
            reason: `ダッシュボード手動テスト発注 (${orderType})`
          },
          cfg,
          'PAPER' // Manual test orders default strictly to PAPER for safety
        );
        engine.recordEquitySnapshots();
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      if (pathname === '/api/position/close' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = await engine.executeSellPosition(
          body.strategyId,
          body.productCode,
          'ダッシュボード手動決済'
        );
        engine.recordEquitySnapshots();
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      if (pathname === '/api/order/cancel' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const db = getDb();
        const ord = db.prepare(`SELECT * FROM open_orders WHERE order_id = ? AND status = 'OPEN'`).get(body.orderId);
        if (!ord) return sendJson(res, 404, { ok: false, error: '対象の待機注文が見つかりません' });
        await engine.cancelOpenOrder(ord, 'ダッシュボード手動キャンセル');
        return sendJson(res, 200, { ok: true });
      }

      if (pathname === '/api/emergency-stop' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = await engine.emergencyStop({
          liquidateAll: body.liquidateAll !== false
        });
        engine.recordEquitySnapshots();
        return sendJson(res, 200, result);
      }

      if (pathname === '/api/reset-paper' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = engine.resetPaperAccounts(body.initialCapitalJpy);
        return sendJson(res, 200, result);
      }

      if (pathname === '/api/paper-session' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = await engine.configurePaperSession({
          initialCapitalJpy: body.initialCapitalJpy,
          startTimeMs: body.startTimeMs
        });
        return sendJson(res, 200, result);
      }

      if (pathname === '/api/credentials' && req.method === 'POST') {
        const body = await readJsonBody(req);
        saveApiCredentials(body.apiKey || '', body.apiSecret || '');
        logSystemEvent('INFO', 'AUTH', 'bitFlyer API認証情報をローカル(.env.local)に保存しました');
        return sendJson(res, 200, { ok: true, configured: Boolean(body.apiKey && body.apiSecret) });
      }

      if (pathname === '/api/test-live-connection' && req.method === 'GET') {
        try {
          const permissions = await restClient.getPermissions();
          const permSet = new Set(Array.isArray(permissions) ? permissions : []);

          const balances = permSet.has('/v1/me/getbalance')
            ? await restClient.getBalance()
            : [];

          let btcCommissionRate = null;
          if (permSet.has('/v1/me/gettradingcommission')) {
            const btcFee = await restClient.getTradingCommission('BTC_JPY').catch(() => null);
            if (btcFee?.commission_rate != null) btcCommissionRate = btcFee.commission_rate;
          }

          const hasDangerousWithdraw = Array.from(permSet).some(
            (p) => p.includes('withdraw') || p.includes('sendcoin')
          );
          const hasRequiredTradingPerms =
            permSet.has('/v1/me/getbalance') &&
            permSet.has('/v1/me/sendchildorder') &&
            permSet.has('/v1/me/cancelchildorder');

          const relevantBalances = Array.isArray(balances)
            ? balances.filter((b) => ['JPY', 'BTC', 'ETH', 'XRP', 'XLM', 'SHIB', 'GRT'].includes(b.currency_code) && (b.currency_code === 'JPY' || b.amount > 0))
            : [];

          return sendJson(res, 200, {
            ok: true,
            permissions,
            hasRequiredTradingPerms,
            hasDangerousWithdraw,
            hasChildOrdersReadPerm: permSet.has('/v1/me/getchildorders'),
            balances: relevantBalances,
            btcCommissionRate,
            fallbackFeeRate: getSystemConfig().feeRate
          });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err.message });
        }
      }

      if (pathname === '/api/trades.csv' && req.method === 'GET') {
        const db = getDb();
        const rows = db.prepare(`SELECT * FROM trades ORDER BY executed_at DESC`).all();
        const header = 'id,executed_at_iso,mode,strategy_id,product_code,side,order_type,price,size,notional_jpy,fee_jpy,gross_pnl_jpy,net_pnl_jpy,net_return_pct,hold_minutes,reason\n';
        const lines = rows.map((r) => [
          r.id,
          new Date(r.executed_at).toISOString(),
          r.mode,
          r.strategy_id,
          r.product_code,
          r.side,
          r.order_type,
          r.price,
          r.size,
          Math.round(r.notional_jpy),
          Math.round(r.fee_jpy),
          Math.round(r.gross_pnl_jpy),
          Math.round(r.net_pnl_jpy),
          Number(r.net_return_pct).toFixed(2),
          Number(r.hold_minutes).toFixed(1),
          `"${String(r.reason || '').replace(/"/g, '""')}"`
        ].join(','));

        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="bitflyer_trades.csv"'
        });
        res.end('\uFEFF' + header + lines.join('\n'));
        return;
      }

      // Static Dashboard files
      const safeRel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const filePath = path.resolve(PUBLIC_DIR, safeRel);
      if (!filePath.startsWith(PUBLIC_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }

      const ext = path.extname(filePath);
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': 'no-cache'
      });
      fs.createReadStream(filePath).pipe(res);
    } catch (err) {
      logSystemEvent('ERROR', 'HTTP_API', err.message);
      sendJson(res, 500, { ok: false, error: err.message });
    }
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, '127.0.0.1', () => {
      resolve(server);
    });
  });
}
