import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { MARKETS, PRODUCT_CODES } from '../config/markets.js';
import { logSystemEvent } from '../db/database.js';

const BITFLYER_REST_BASE = 'https://api.bitflyer.com';
const BITFLYER_WS_URL = 'wss://ws.lightstream.bitflyer.com/json-rpc';
const ENV_FILE_PATH = path.resolve(process.cwd(), '.env.local');

export function loadApiCredentials() {
  let apiKey = process.env.BITFLYER_API_KEY || '';
  let apiSecret = process.env.BITFLYER_API_SECRET || '';

  if ((!apiKey || !apiSecret) && fs.existsSync(ENV_FILE_PATH)) {
    const content = fs.readFileSync(ENV_FILE_PATH, 'utf8');
    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const idx = trimmed.indexOf('=');
      if (idx === -1) continue;
      const k = trimmed.slice(0, idx).trim();
      const v = trimmed.slice(idx + 1).trim();
      if (k === 'BITFLYER_API_KEY') apiKey = v;
      if (k === 'BITFLYER_API_SECRET') apiSecret = v;
    }
  }
  return { apiKey, apiSecret, configured: Boolean(apiKey && apiSecret) };
}

export function saveApiCredentials(apiKey, apiSecret) {
  const existingMap = new Map();
  if (fs.existsSync(ENV_FILE_PATH)) {
    for (const line of fs.readFileSync(ENV_FILE_PATH, 'utf8').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const idx = trimmed.indexOf('=');
      if (idx !== -1) {
        existingMap.set(trimmed.slice(0, idx).trim(), trimmed.slice(idx + 1).trim());
      }
    }
  }
  existingMap.set('BITFLYER_API_KEY', (apiKey || '').trim());
  existingMap.set('BITFLYER_API_SECRET', (apiSecret || '').trim());

  const lines = ['# Local Secrets (.env.local - 外部共有・Gitコミット禁止)'];
  for (const [k, v] of existingMap.entries()) {
    lines.push(`${k}=${v}`);
  }
  fs.writeFileSync(ENV_FILE_PATH, lines.join('\n') + '\n', { mode: 0o600 });
}

export class BitflyerRestClient {
  async publicGet(endpointPath, params = {}) {
    const qs = new URLSearchParams(params).toString();
    const url = `${BITFLYER_REST_BASE}${endpointPath}${qs ? '?' + qs : ''}`;
    const res = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(10000)
    });
    if (!res.ok) {
      throw new Error(`bitFlyer GET ${endpointPath} HTTP ${res.status}`);
    }
    return res.json();
  }

  async privateRequest(method, endpointPath, bodyObj = null) {
    const { apiKey, apiSecret, configured } = loadApiCredentials();
    if (!configured) {
      throw new Error('bitFlyer APIキーが未設定です（ダッシュボードの設定タブから登録してください）');
    }
    const timestamp = Date.now().toString();
    const body = bodyObj ? JSON.stringify(bodyObj) : '';
    const text = timestamp + method + endpointPath + body;
    const sign = crypto.createHmac('sha256', apiSecret).update(text).digest('hex');

    const headers = {
      'ACCESS-KEY': apiKey,
      'ACCESS-TIMESTAMP': timestamp,
      'ACCESS-SIGN': sign,
      'Content-Type': 'application/json'
    };

    const res = await fetch(`${BITFLYER_REST_BASE}${endpointPath}`, {
      method,
      headers,
      body: method === 'POST' ? body : undefined,
      signal: AbortSignal.timeout(12000)
    });

    const rawText = await res.text();
    if (!res.ok) {
      throw new Error(`bitFlyer Private ${method} ${endpointPath} HTTP ${res.status}: ${rawText}`);
    }
    return rawText ? JSON.parse(rawText) : {};
  }

  getTicker(productCode) {
    return this.publicGet('/v1/getticker', { product_code: productCode });
  }

  getBoard(productCode) {
    return this.publicGet('/v1/getboard', { product_code: productCode });
  }

  getExecutions(productCode, count = 200, before = undefined) {
    const params = { product_code: productCode, count: String(count) };
    if (before) params.before = String(before);
    return this.publicGet('/v1/getexecutions', params);
  }

  getPermissions() {
    return this.privateRequest('GET', '/v1/me/getpermissions');
  }

  getBalance() {
    return this.privateRequest('GET', '/v1/me/getbalance');
  }

  getTradingCommission(productCode) {
    return this.privateRequest('GET', `/v1/me/gettradingcommission?product_code=${productCode}`);
  }

  sendChildOrder({ productCode, childOrderType, side, price, size, minuteToExpire = 15, timeInForce = 'GTC' }) {
    const payload = {
      product_code: productCode,
      child_order_type: childOrderType, // 'LIMIT' | 'MARKET'
      side, // 'BUY' | 'SELL'
      size,
      minute_to_expire: minuteToExpire,
      time_in_force: timeInForce
    };
    if (childOrderType === 'LIMIT') {
      payload.price = price;
    }
    return this.privateRequest('POST', '/v1/me/sendchildorder', payload);
  }

  cancelChildOrder(productCode, childOrderAcceptanceId) {
    return this.privateRequest('POST', '/v1/me/cancelchildorder', {
      product_code: productCode,
      child_order_acceptance_id: childOrderAcceptanceId
    });
  }

  cancelAllChildOrders(productCode) {
    return this.privateRequest('POST', '/v1/me/cancelallchildorders', {
      product_code: productCode
    });
  }

  getChildOrders(productCode, childOrderState = 'ACTIVE') {
    return this.privateRequest(
      'GET',
      `/v1/me/getchildorders?product_code=${productCode}&child_order_state=${childOrderState}`
    );
  }
}

/**
 * Real-time Market State Manager for BTC_JPY, ETH_JPY, XRP_JPY, XLM_JPY
 * Connects via bitFlyer JSON-RPC WebSocket + REST Board polling fallback
 */
export class LiveMarketFeed extends EventEmitter {
  constructor(restClient) {
    super();
    this.rest = restClient;
    this.ws = null;
    this.connected = false;
    this.stopped = false;
    this.pollTimer = null;
    this.reconnectTimer = null;
    this.lastWsMessageAt = 0;
    this.lastAnomalyLogAt = {};
    this.anomalyStats = { rejectedBoards: 0, rejectedTickers: 0 };

    this.state = {};
    for (const code of PRODUCT_CODES) {
      this.state[code] = {
        productCode: code,
        ltp: 0,
        bestBid: 0,
        bestAsk: 0,
        midPrice: 0,
        spreadPct: MARKETS[code].defaultSpreadPct,
        volume24h: 0,
        bids: [], // Top 25 [{price, size}]
        asks: [], // Top 25 [{price, size}]
        boardImbalance: 0, // -1.0 ~ +1.0 (正=買い板厚い)
        recentTrades: [],  // 直近5分間の約定フロー [{ts, side, price, size}]
        orderFlowImbalance: 0, // -1.0 ~ +1.0 (直近5分の成行買い優勢度)
        vwap5m: 0,
        updatedAt: 0
      };
    }
  }

  async start() {
    this.stopped = false;
    await this.refreshAllViaRest();
    this.connectWebSocket();

    // Periodic REST board & ticker sync every 15s + WebSocket silent-stall watchdog
    this.pollTimer = setInterval(() => {
      this.refreshAllViaRest().catch((err) => {
        logSystemEvent('WARN', 'MARKET_FEED', `REST定期同期エラー: ${err.message}`);
      });
      if (!this.stopped && this.lastWsMessageAt > 0 && Date.now() - this.lastWsMessageAt > 45000) {
        logSystemEvent('WARN', 'MARKET_FEED', 'WebSocket無通信45秒検知 ➔ 自動再接続を実行します');
        this.lastWsMessageAt = Date.now();
        try {
          if (this.ws) this.ws.close();
        } catch {}
      }
    }, 15000);
  }

  stop() {
    this.stopped = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.ws) {
      try {
        this.ws.close();
      } catch {}
    }
  }

  async refreshProductViaRest(code) {
    try {
      const [ticker, board, execs] = await Promise.all([
        this.rest.getTicker(code),
        this.rest.getBoard(code),
        this.rest.getExecutions(code, 80)
      ]);
      this.applyTicker(code, ticker);
      this.applyBoard(code, board);
      if (Array.isArray(execs) && this.state[code].recentTrades.length === 0) {
        for (const ex of execs.reverse()) {
          this.recordExecution(code, ex, false);
        }
        this.recalcOrderFlow(code);
      }
    } catch {
      // Keep previous state on transient network hiccup
    }
  }

  async refreshAllViaRest() {
    await Promise.all(PRODUCT_CODES.map((code) => this.refreshProductViaRest(code)));
    this.emit('snapshot', this.getAllSnapshots());
  }

  connectWebSocket() {
    if (this.stopped) return;
    try {
      const ws = new WebSocket(BITFLYER_WS_URL);
      this.ws = ws;

      ws.onopen = () => {
        this.connected = true;
        this.lastWsMessageAt = Date.now();
        let id = 1;
        for (const code of PRODUCT_CODES) {
          ws.send(JSON.stringify({
            jsonrpc: '2.0',
            method: 'subscribe',
            params: { channel: `lightning_ticker_${code}` },
            id: id++
          }));
          ws.send(JSON.stringify({
            jsonrpc: '2.0',
            method: 'subscribe',
            params: { channel: `lightning_executions_${code}` },
            id: id++
          }));
          ws.send(JSON.stringify({
            jsonrpc: '2.0',
            method: 'subscribe',
            params: { channel: `lightning_board_snapshot_${code}` },
            id: id++
          }));
        }
        logSystemEvent('INFO', 'MARKET_FEED', 'bitFlyer Realtime WebSocket 接続完了 (4銘柄購読)');
      };

      ws.onmessage = (event) => {
        this.lastWsMessageAt = Date.now();
        try {
          const msg = JSON.parse(event.data);
          if (msg.method !== 'channelMessage' || !msg.params) return;
          const { channel, message } = msg.params;

          for (const code of PRODUCT_CODES) {
            if (channel === `lightning_ticker_${code}`) {
              this.applyTicker(code, message);
              this.emit('ticker', code, this.state[code]);
              return;
            }
            if (channel === `lightning_executions_${code}` && Array.isArray(message)) {
              for (const ex of message) {
                this.recordExecution(code, ex, true);
              }
              this.recalcOrderFlow(code);
              this.emit('executions', code, message, this.state[code]);
              return;
            }
            if (channel === `lightning_board_snapshot_${code}`) {
              this.applyBoard(code, message);
              return;
            }
          }
        } catch {}
      };

      ws.onerror = () => {
        this.connected = false;
      };

      ws.onclose = () => {
        this.connected = false;
        if (!this.stopped) {
          this.reconnectTimer = setTimeout(() => this.connectWebSocket(), 4000);
        }
      };
    } catch (err) {
      this.connected = false;
      if (!this.stopped) {
        this.reconnectTimer = setTimeout(() => this.connectWebSocket(), 5000);
      }
    }
  }

  recordFeedAnomaly(code, kind, message, detail = null) {
    if (kind === 'BOARD') this.anomalyStats.rejectedBoards++;
    else this.anomalyStats.rejectedTickers++;

    const key = `${code}_${kind}`;
    const now = Date.now();
    if (!this.lastAnomalyLogAt[key] || now - this.lastAnomalyLogAt[key] > 60000) {
      this.lastAnomalyLogAt[key] = now;
      logSystemEvent('WARN', 'MARKET_FEED_GUARD', `[${code}] ${message}`, detail);
    }
  }

  isQuoteHealthy(code) {
    const s = this.state[code];
    if (!s || !(s.ltp > 0)) return false;
    if (!(s.bestBid > 0) || !(s.bestAsk > 0)) return false;
    if (s.bestBid > s.bestAsk) return false;
    if (s.spreadPct > 3.5) return false;
    const bidDev = Math.abs(s.bestBid - s.ltp) / s.ltp;
    const askDev = Math.abs(s.bestAsk - s.ltp) / s.ltp;
    return bidDev <= 0.04 && askDev <= 0.04;
  }

  applyTicker(code, t) {
    const s = this.state[code];
    if (!t) return;
    const nextLtp = Number(t.ltp) > 0 ? Number(t.ltp) : s.ltp;
    if (nextLtp > 0) s.ltp = nextLtp;

    const nextBid = Number(t.best_bid) > 0 ? Number(t.best_bid) : 0;
    const nextAsk = Number(t.best_ask) > 0 ? Number(t.best_ask) : 0;

    if (nextBid > 0 && nextAsk > 0 && nextBid > nextAsk) {
      this.recordFeedAnomaly(code, 'TICKER', `逆転Ticker気配を破棄しました (Bid ¥${nextBid} > Ask ¥${nextAsk})`);
      return;
    }

    if (s.ltp > 0 && (nextBid > 0 || nextAsk > 0)) {
      const bidDev = nextBid > 0 ? Math.abs(nextBid - s.ltp) / s.ltp : 0;
      const askDev = nextAsk > 0 ? Math.abs(nextAsk - s.ltp) / s.ltp : 0;
      const spreadRatio = nextBid > 0 && nextAsk > 0 ? (nextAsk - nextBid) / s.ltp : Math.max(bidDev, askDev);
      if ((bidDev > 0.08 || askDev > 0.08) && spreadRatio > 0.04) {
        this.recordFeedAnomaly(
          code,
          'TICKER',
          `LTP(¥${s.ltp})から異常乖離したTicker気配を破棄しました (Bid ¥${nextBid} / Ask ¥${nextAsk})`,
          { ltp: s.ltp, nextBid, nextAsk }
        );
        return;
      }
    }

    if (nextBid > 0) s.bestBid = nextBid;
    if (nextAsk > 0) s.bestAsk = nextAsk;
    if (s.bestBid > 0 && s.bestAsk > 0 && s.bestBid <= s.bestAsk) {
      s.midPrice = (s.bestBid + s.bestAsk) / 2;
      s.spreadPct = ((s.bestAsk - s.bestBid) / s.midPrice) * 100;
    } else if (s.ltp > 0) {
      s.midPrice = s.ltp;
    }
    if (t.volume_by_product != null) {
      s.volume24h = Number(t.volume_by_product);
    }
    s.updatedAt = Date.now();
  }

  applyBoard(code, board) {
    const s = this.state[code];
    if (!board) return;

    // IMPORTANT: Filter valid positive levels and SORT ALL levels BEFORE slicing top 25!
    const allBids = Array.isArray(board.bids)
      ? board.bids
          .map((b) => ({ price: Number(b.price), size: Number(b.size) }))
          .filter((b) => b.price > 0 && b.size > 0)
          .sort((a, b) => b.price - a.price)
      : [];

    const allAsks = Array.isArray(board.asks)
      ? board.asks
          .map((a) => ({ price: Number(a.price), size: Number(a.size) }))
          .filter((a) => a.price > 0 && a.size > 0)
          .sort((a, b) => a.price - b.price)
      : [];

    const bids = allBids.slice(0, 25);
    const asks = allAsks.slice(0, 25);
    const topBid = bids.length > 0 ? bids[0].price : s.bestBid;
    const topAsk = asks.length > 0 ? asks[0].price : s.bestAsk;

    if (topBid > 0 && topAsk > 0 && topBid >= topAsk) {
      this.recordFeedAnomaly(
        code,
        'BOARD',
        `逆転板スナップショットを破棄しました (Bid ¥${topBid} >= Ask ¥${topAsk})`,
        { topBid, topAsk }
      );
      return;
    }

    const refPrice = s.ltp > 0 ? s.ltp : (Number(board.mid_price) > 0 ? Number(board.mid_price) : 0);
    if (refPrice > 0) {
      const bidDev = bids.length > 0 ? Math.abs(bids[0].price - refPrice) / refPrice : 0;
      const askDev = asks.length > 0 ? Math.abs(asks[0].price - refPrice) / refPrice : 0;
      const spreadRatio =
        topBid > 0 && topAsk > 0 ? (topAsk - topBid) / refPrice : Math.max(bidDev, askDev);

      if ((bidDev > 0.08 || askDev > 0.08) && spreadRatio > 0.04) {
        this.recordFeedAnomaly(
          code,
          'BOARD',
          `LTP(¥${refPrice})から異常乖離した板データをリアルタイム遮断しました (Bid ¥${topBid} / Ask ¥${topAsk})`,
          { refPrice, topBid, topAsk, bidDev, askDev }
        );
        return;
      }
    }

    if (bids.length > 0) {
      s.bids = bids;
      s.bestBid = bids[0].price;
    }
    if (asks.length > 0) {
      s.asks = asks;
      s.bestAsk = asks[0].price;
    }
    if (s.bestBid > 0 && s.bestAsk > 0 && s.bestBid < s.bestAsk) {
      s.midPrice = (s.bestBid + s.bestAsk) / 2;
      s.spreadPct = ((s.bestAsk - s.bestBid) / s.midPrice) * 100;

      // Calculate orderbook depth imbalance within ±0.6% of midPrice
      const band = s.midPrice * 0.006;
      const bidDepthJpy = s.bids
        .filter((b) => b.price >= s.midPrice - band)
        .reduce((acc, b) => acc + b.price * b.size, 0);
      const askDepthJpy = s.asks
        .filter((a) => a.price <= s.midPrice + band)
        .reduce((acc, a) => acc + a.price * a.size, 0);
      const total = bidDepthJpy + askDepthJpy;
      s.boardImbalance = total > 0 ? (bidDepthJpy - askDepthJpy) / total : 0;
    }
    s.updatedAt = Date.now();
  }

  recordExecution(code, ex, isLive = true) {
    const s = this.state[code];
    const price = Number(ex.price);
    const size = Number(ex.size);
    if (!(price > 0 && size > 0)) return;
    const ts = ex.exec_date
      ? new Date(ex.exec_date.endsWith('Z') ? ex.exec_date : ex.exec_date + 'Z').getTime()
      : Date.now();

    if (isLive) {
      s.ltp = price;
    }
    s.recentTrades.push({
      ts: Number.isFinite(ts) ? ts : Date.now(),
      side: ex.side || 'BUY',
      price,
      size
    });

    // Keep last 10 minutes / max 500 trades
    const cutoff = Date.now() - 10 * 60 * 1000;
    if (s.recentTrades.length > 500) {
      s.recentTrades = s.recentTrades.filter((t) => t.ts >= cutoff).slice(-400);
    }
  }

  recalcOrderFlow(code) {
    const s = this.state[code];
    const cutoff = Date.now() - 5 * 60 * 1000;
    let buyJpy = 0;
    let sellJpy = 0;
    let totalVol = 0;
    let totalNotional = 0;

    for (const t of s.recentTrades) {
      if (t.ts < cutoff) continue;
      const notional = t.price * t.size;
      totalVol += t.size;
      totalNotional += notional;
      if (t.side === 'BUY') buyJpy += notional;
      else if (t.side === 'SELL') sellJpy += notional;
    }
    const tot = buyJpy + sellJpy;
    s.orderFlowImbalance = tot > 0 ? (buyJpy - sellJpy) / tot : 0;
    s.vwap5m = totalVol > 0 ? totalNotional / totalVol : s.ltp;
  }

  /**
   * Simulate realistic VWAP execution price against live orderbook depth
   */
  estimateMarketFillPrice(code, side, requestedSize) {
    const s = this.state[code];
    const rawBook = side === 'BUY' ? s.asks : s.bids;
    const book = Array.isArray(rawBook) && s.ltp > 0
      ? rawBook.filter((lvl) => lvl.price > 0 && lvl.size > 0 && Math.abs(lvl.price - s.ltp) / s.ltp <= 0.08)
      : (rawBook || []);

    if (!book || book.length === 0) {
      const quoteOk = this.isQuoteHealthy(code);
      const fallback = side === 'BUY'
        ? ((quoteOk && s.bestAsk) || s.ltp * (1 + MARKETS[code].defaultSpreadPct / 200))
        : ((quoteOk && s.bestBid) || s.ltp * (1 - MARKETS[code].defaultSpreadPct / 200));
      return fallback;
    }
    let remaining = requestedSize;
    let cost = 0;
    let filled = 0;
    for (const level of book) {
      const take = Math.min(remaining, level.size);
      cost += take * level.price;
      filled += take;
      remaining -= take;
      if (remaining <= 1e-10) break;
    }
    if (remaining > 1e-10) {
      // Beyond top 25 levels: penalize 0.08% beyond worst visible level
      const worstPrice = book[book.length - 1].price;
      const penaltyPrice = side === 'BUY' ? worstPrice * 1.0008 : worstPrice * 0.9992;
      cost += remaining * penaltyPrice;
      filled += remaining;
    }
    return filled > 0 ? cost / filled : s.ltp;
  }

  getSnapshot(code) {
    return this.state[code];
  }

  getAllSnapshots() {
    return this.state;
  }
}
