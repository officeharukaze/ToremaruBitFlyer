const state = {
  dashboard: null,
  selectedProduct: 'BTC_JPY',
  chartTimeframe: '1hour',
  candles: [],
  backtestResults: null
};

function fmtJpy(val) {
  const n = Number(val || 0);
  return '¥' + Math.round(n).toLocaleString('ja-JP');
}

function fmtPrice(code, val) {
  const n = Number(val || 0);
  if (code === 'XRP_JPY' || code === 'XLM_JPY') {
    return '¥' + n.toLocaleString('ja-JP', { minimumFractionDigits: 2, maximumFractionDigits: 3 });
  }
  return '¥' + Math.round(n).toLocaleString('ja-JP');
}

function fmtSignedJpy(val) {
  const n = Math.round(Number(val || 0));
  return (n >= 0 ? '+' : '-') + '¥' + Math.abs(n).toLocaleString('ja-JP');
}

function fmtSignedPct(val) {
  const n = Number(val || 0);
  return (n >= 0 ? '+' : '') + n.toFixed(2) + '%';
}

function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), 3400);
}

async function api(url, method = 'GET', body = null) {
  const opts = { method, headers: {} };
  if (body) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(url, opts);
  const data = await res.json();
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

function regimeLabel(r) {
  if (r === 'BULL' || r === 'BULL_TREND') return { text: '上昇トレンド', cls: 'pill-bull' };
  if (r === 'BULL_MILD') return { text: '緩やかな上昇', cls: 'pill-bull' };
  if (r === 'BEAR_DEFENSE' || r === 'BEAR_TREND') return { text: '下落警戒・キャッシュ防衛', cls: 'pill-bear' };
  return { text: 'レンジ・選別待機', cls: 'pill-range' };
}

async function refreshDashboard() {
  try {
    const data = await fetch('/api/dashboard').then((r) => r.json());
    state.dashboard = data;
    renderTopbar(data);
    renderSessionBar(data);
    renderPrimaryKpis(data);
    renderMarketCards(data);
    renderOrderbook(data);
    renderPositionsAndOrders(data);
    renderStrategyLeaderboard(data);
    renderTradesAndLogs(data);
    populateSettingsOnce(data);

    if (!state.backtestResults && data.latestBacktests?.length > 0) {
      renderBacktestTableFromSaved(data.latestBacktests);
    }
  } catch (err) {
    console.error('Dashboard fetch error:', err);
  }
}

async function refreshCandles() {
  try {
    const res = await api(
      `/api/candles?productCode=${state.selectedProduct}&timeframe=${state.chartTimeframe}&limit=130`
    );
    state.candles = res.bars || [];
    drawCandlestickChart();
  } catch (err) {
    console.error('Candle fetch error:', err);
  }
}

function toLocalDatetimeValue(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

let sessionBarInitialized = false;
function renderSessionBar(data) {
  const cfg = data.config || {};
  const cap = cfg.initialCapitalJpy || 300000;
  const startAt = cfg.paperStartAt || null;
  const schedAt = cfg.scheduledStartAt || null;

  if (!sessionBarInitialized) {
    sessionBarInitialized = true;
    document.getElementById('sessionCapitalInput').value = cap;
    document.getElementById('sessionStartInput').value = toLocalDatetimeValue(startAt || Date.now());
  }

  const badge = document.getElementById('currentSessionBadge');
  const caption = document.getElementById('sessionStatusCaption');

  if (schedAt && schedAt > Date.now()) {
    badge.textContent = `⏳ 開始予約待機中 (${new Date(schedAt).toLocaleString('ja-JP')})`;
    badge.className = 'small-pill pill-range';
    caption.textContent = `現在の設定: 初期資金 ${fmtJpy(cap)} ｜ 指定された開始日時 (${new Date(schedAt).toLocaleString('ja-JP')}) になると自動でエントリーを開始します。`;
  } else if (startAt) {
    badge.textContent = `● 稼働中 (開始: ${new Date(startAt).toLocaleString('ja-JP')})`;
    badge.className = 'small-pill pill-bull';
    caption.textContent = `現在の設定: 初期資金 ${fmtJpy(cap)} ｜ 開始日時 ${new Date(startAt).toLocaleString('ja-JP')} からリアルタイム継続運用中（いつでも再設定可能）`;
  } else {
    badge.textContent = `● 稼働中 (初期資金 ${fmtJpy(cap)})`;
    badge.className = 'small-pill pill-bull';
  }
}

window.setCapitalPreset = function (amount) {
  document.getElementById('sessionCapitalInput').value = amount;
  document.getElementById('resetCapitalInput').value = amount;
  document.getElementById('btCapital').value = amount;
};

window.setStartPresetDays = function (daysAgo) {
  const ts = daysAgo === 0 ? Date.now() : Date.now() - daysAgo * 86400 * 1000;
  document.getElementById('sessionStartInput').value = toLocalDatetimeValue(ts);
};

function renderTopbar(data) {
  const modeBadge = document.getElementById('modeBadge');
  if (data.config.mode === 'LIVE') {
    modeBadge.textContent = 'LIVE 本番稼働中';
    modeBadge.className = 'badge badge-live';
  } else {
    modeBadge.textContent = 'PAPER ペーパートレード';
    modeBadge.className = 'badge badge-paper';
  }

  const wsBadge = document.getElementById('wsBadge');
  wsBadge.textContent = data.wsConnected ? '● bitFlyer WS リアルタイム接続中' : '○ RESTフォールバック同期中';

  const reg = regimeLabel(data.regimeReport?.globalRegime);
  const regimeBadge = document.getElementById('regimeBadge');
  regimeBadge.textContent = `地合い: ${reg.text}`;
  regimeBadge.className = `badge ${reg.cls}`;

  const autoBtn = document.getElementById('toggleAutoBtn');
  autoBtn.textContent = `自動売買: ${data.config.tradingEnabled ? 'ON (稼働中)' : 'OFF (一時停止)'}`;
  autoBtn.style.borderColor = data.config.tradingEnabled ? '#22c55e' : '#f59e0b';

  document.getElementById('lastUpdatedText').textContent =
    `最終同期: ${new Date(data.serverTime).toLocaleTimeString('ja-JP')} ｜ 稼働時間: ${Math.floor(data.uptimeSec / 60)}分`;
}

function renderPrimaryKpis(data) {
  const primary = data.strategies.find((s) => s.isPrimary) || data.strategies[0];
  if (!primary) return;
  const pnlCls = primary.totalNetPnlJpy >= 0 ? 'pos-plus' : 'pos-minus';
  const exposurePct = primary.equityJpy > 0 ? ((primary.positionValueJpy / primary.equityJpy) * 100).toFixed(1) : '0.0';

  document.getElementById('primaryKpiGrid').innerHTML = `
    <div class="kpi-card">
      <div class="kpi-label">主力戦略 総資産評価額 (Bid保守評価)</div>
      <div class="kpi-value">${fmtJpy(primary.equityJpy)}</div>
      <div class="kpi-sub">${primary.name}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">手数料控除後・トータル純損益</div>
      <div class="kpi-value ${pnlCls}">${fmtSignedJpy(primary.totalNetPnlJpy)} (${fmtSignedPct(primary.totalReturnPct)})</div>
      <div class="kpi-sub">確定損益: ${fmtSignedJpy(primary.realizedPnlJpy)} / 含み: ${fmtSignedJpy(primary.unrealizedNetPnlJpy)}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">日本円キャッシュ余力 / 投資比率</div>
      <div class="kpi-value">${fmtJpy(primary.availableCashJpy)}</div>
      <div class="kpi-sub">現物投資比率: ${exposurePct}% (上限 ${data.config.risk.maxTotalExposurePct}%)</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">勝率 / 累計支払手数料 / 現在DD</div>
      <div class="kpi-value">${primary.winRatePct}% <span style="font-size:14px;color:#94a3b8">(${primary.winningTrades}/${primary.totalTrades}勝)</span></div>
      <div class="kpi-sub">手数料計: ${fmtJpy(primary.totalFeesJpy)} ｜ 現在DD: -${primary.drawdownPct}%</div>
    </div>
  `;
}

function renderMarketCards(data) {
  const grid = document.getElementById('marketCardsGrid');
  const codes = ['BTC_JPY', 'ETH_JPY', 'XRP_JPY', 'XLM_JPY'];
  grid.innerHTML = codes.map((code) => {
    const m = data.markets[code];
    if (!m) return '';
    const d = m.diagnostics || {};
    const reg = regimeLabel(d.regime);
    const selectedCls = state.selectedProduct === code ? 'selected' : '';
    const rocCls = (d.roc24Pct || 0) >= 0 ? 'pos-plus' : 'pos-minus';
    const boardImb = d.boardImbalancePct || 0;

    return `
      <div class="market-card ${selectedCls}" onclick="selectMarket('${code}')">
        <div class="mc-top">
          <div class="mc-symbol">
            <span class="dot" style="background:${m.color}"></span>
            ${m.symbol}/JPY <span style="color:#94a3b8;font-weight:400;font-size:12px">${m.name}</span>
          </div>
          <span class="small-pill ${reg.cls}">${reg.text}</span>
        </div>
        <div class="mc-price">${fmtPrice(code, m.ltp)} <span class="${rocCls}" style="font-size:13px">${fmtSignedPct(d.roc24Pct || 0)}</span></div>
        <div class="mc-meta">
          <span>Bid: ${fmtPrice(code, m.bestBid)}</span>
          <span>Ask: ${fmtPrice(code, m.bestAsk)}</span>
          <span>Spread: ${(m.spreadPct || 0).toFixed(3)}%</span>
        </div>
        <div class="mc-meta">
          <span>RSI(14): <b>${d.rsi14 ?? '--'}</b></span>
          <span>ADX: <b>${d.adx14 ?? '--'}</b></span>
          <span>板偏り: <b class="${boardImb >= 0 ? 'pos-plus' : 'pos-minus'}">${boardImb >= 0 ? '+' : ''}${boardImb}%</b></span>
        </div>
        <div class="progress-row">
          <span style="width:92px;color:#94a3b8">順張り準備度</span>
          <div class="progress-track">
            <div class="progress-fill" style="width:${d.trendReadiness || 0}%;background:#3b82f6"></div>
          </div>
          <span style="width:34px;text-align:right">${d.trendReadiness || 0}%</span>
        </div>
        <div class="progress-row">
          <span style="width:92px;color:#94a3b8">急落反発準備</span>
          <div class="progress-track">
            <div class="progress-fill" style="width:${d.reboundReadiness || 0}%;background:#14b8a6"></div>
          </div>
          <span style="width:34px;text-align:right">${d.reboundReadiness || 0}%</span>
        </div>
      </div>
    `;
  }).join('');
}

window.selectMarket = function (code) {
  state.selectedProduct = code;
  document.getElementById('manualProduct').value = code;
  if (state.dashboard) {
    renderMarketCards(state.dashboard);
    renderOrderbook(state.dashboard);
  }
  refreshCandles();
};

function renderOrderbook(data) {
  const code = state.selectedProduct;
  const m = data.markets[code];
  if (!m) return;

  document.getElementById('candleChartTitle').textContent =
    `${code} (${m.name}) ローソク足 [${state.chartTimeframe}] ＋ EMA50 / EMA200`;
  document.getElementById('orderbookTitle').textContent = `${code} リアルタイム板気配`;
  document.getElementById('orderbookSpreadBadge').textContent =
    `Spread ${(m.spreadPct || 0).toFixed(3)}%`;

  const asks = (m.asks || []).slice(0, 6).reverse();
  const bids = (m.bids || []).slice(0, 6);

  const askHtml = asks.map((a) =>
    `<div class="ob-row ob-ask"><span>売り ${fmtPrice(code, a.price)}</span><span>${Number(a.size).toFixed(4)}</span></div>`
  ).join('');
  const midHtml = `<div class="ob-mid">現在値 LTP: ${fmtPrice(code, m.ltp)}</div>`;
  const bidHtml = bids.map((b) =>
    `<div class="ob-row ob-bid"><span>買い ${fmtPrice(code, b.price)}</span><span>${Number(b.size).toFixed(4)}</span></div>`
  ).join('');

  document.getElementById('orderbookContainer').innerHTML = askHtml + midHtml + bidHtml;
}

function renderPositionsAndOrders(data) {
  const allPositions = [];
  for (const s of data.strategies) {
    for (const p of s.positions || []) {
      allPositions.push({ strategyName: s.name, isPrimary: s.isPrimary, ...p });
    }
  }

  const posBody = document.getElementById('positionsTableBody');
  if (allPositions.length === 0) {
    posBody.innerHTML = `<tr><td colspan="8" style="text-align:center;color:#94a3b8;padding:18px;">現在保有中のポジションはありません（エントリー条件成立または下落防衛キャッシュ待機中）</td></tr>`;
  } else {
    posBody.innerHTML = allPositions.map((p) => {
      const cls = p.unrealizedNetPnlJpy >= 0 ? 'pos-plus' : 'pos-minus';
      const tpText = p.take_profit > 0 ? fmtPrice(p.product_code, p.take_profit) : 'ATRトレーリング';
      return `
        <tr>
          <td>${p.isPrimary ? '⭐ ' : ''}${p.strategyName}</td>
          <td><b>${p.product_code}</b></td>
          <td>${p.size}</td>
          <td>${fmtPrice(p.product_code, p.avg_entry_price)}</td>
          <td>${fmtPrice(p.product_code, p.currentBid)}</td>
          <td>損切 ${fmtPrice(p.product_code, p.stop_loss)} / 利確 ${tpText}</td>
          <td class="${cls}">${fmtSignedJpy(p.unrealizedNetPnlJpy)} (${fmtSignedPct(p.unrealizedNetPct)})</td>
          <td><button class="btn btn-danger btn-xs" onclick="closePosition('${p.strategy_id}', '${p.product_code}')">成行決済</button></td>
        </tr>
      `;
    }).join('');
  }

  const ordBody = document.getElementById('openOrdersTableBody');
  if (!data.openOrders || data.openOrders.length === 0) {
    ordBody.innerHTML = `<tr><td colspan="7" style="text-align:center;color:#94a3b8;padding:18px;">現在待機中の指値注文はありません</td></tr>`;
  } else {
    ordBody.innerHTML = data.openOrders.map((o) => `
      <tr>
        <td>${o.strategy_id}</td>
        <td><b>${o.product_code}</b></td>
        <td>${o.side} (${o.order_type})</td>
        <td>${fmtPrice(o.product_code, o.price)}</td>
        <td>${o.size}</td>
        <td>${new Date(o.expires_at).toLocaleTimeString('ja-JP')}</td>
        <td><button class="btn btn-outline btn-xs" onclick="cancelOrder('${o.order_id}')">取消</button></td>
      </tr>
    `).join('');
  }
}

window.closePosition = async function (strategyId, productCode) {
  try {
    const res = await api('/api/position/close', 'POST', { strategyId, productCode });
    showToast(`${productCode} を決済しました (純損益: ${fmtSignedJpy(res.netPnlJpy)})`);
    refreshDashboard();
  } catch (err) {
    showToast('決済エラー: ' + err.message);
  }
};

window.cancelOrder = async function (orderId) {
  try {
    await api('/api/order/cancel', 'POST', { orderId });
    showToast('待機注文をキャンセルしました');
    refreshDashboard();
  } catch (err) {
    showToast('キャンセルエラー: ' + err.message);
  }
};

function renderStrategyLeaderboard(data) {
  const tbody = document.getElementById('strategyLeaderboardBody');
  const sorted = [...data.strategies].sort((a, b) => b.equityJpy - a.equityJpy);

  tbody.innerHTML = sorted.map((s, idx) => {
    const cls = s.totalNetPnlJpy >= 0 ? 'pos-plus' : 'pos-minus';
    const statusPill = s.haltedReason
      ? `<span class="small-pill pill-bear" title="${s.haltedReason}">リスク遮断中</span>`
      : s.enabled
      ? `<span class="small-pill pill-bull">稼働中</span>`
      : `<span class="small-pill">停止中</span>`;

    return `
      <tr>
        <td>
          <b>#${idx + 1} ${s.name}</b>
          ${s.isPrimary ? '<span class="small-pill" style="background:#2563eb;color:#fff;margin-left:6px">主力採用中</span>' : ''}
          <div class="muted-small" style="white-space:normal;max-width:340px;">${s.description}</div>
        </td>
        <td>${statusPill}</td>
        <td><b>${fmtJpy(s.equityJpy)}</b></td>
        <td class="${cls}">${fmtSignedJpy(s.totalNetPnlJpy)} (${fmtSignedPct(s.totalReturnPct)})</td>
        <td>${fmtJpy(s.availableCashJpy)}</td>
        <td>${(s.positions || []).length}銘柄</td>
        <td>${s.winRatePct}% (${s.winningTrades}/${s.totalTrades})</td>
        <td>${fmtJpy(s.totalFeesJpy)}</td>
        <td>-${s.drawdownPct}%</td>
        <td>
          ${!s.isPrimary ? `<button class="btn btn-primary btn-xs" onclick="setPrimaryStrategy('${s.strategyId}')">主力に設定</button>` : ''}
          <button class="btn btn-outline btn-xs" onclick="toggleStrategy('${s.strategyId}', ${!s.enabled})">${s.enabled ? '一時停止' : '再開'}</button>
          ${s.haltedReason ? `<button class="btn btn-outline btn-xs" onclick="clearHalt('${s.strategyId}')">遮断解除</button>` : ''}
        </td>
      </tr>
    `;
  }).join('');
}

window.setPrimaryStrategy = async function (strategyId) {
  try {
    await api('/api/config', 'POST', { primaryStrategyId: strategyId });
    showToast('主力戦略を切り替えました');
    refreshDashboard();
  } catch (err) {
    showToast(err.message);
  }
};

window.toggleStrategy = async function (strategyId, enabled) {
  try {
    await api('/api/strategy/toggle', 'POST', { strategyId, enabled });
    showToast(`戦略を${enabled ? '再開' : '停止'}しました`);
    refreshDashboard();
  } catch (err) {
    showToast(err.message);
  }
};

window.clearHalt = async function (strategyId) {
  try {
    await api('/api/strategy/toggle', 'POST', { strategyId, clearHalt: true });
    showToast('サーキットブレーカーを解除しました');
    refreshDashboard();
  } catch (err) {
    showToast(err.message);
  }
};

function renderTradesAndLogs(data) {
  const tbody = document.getElementById('tradesTableBody');
  const trades = data.recentTrades || [];
  if (trades.length === 0) {
    tbody.innerHTML = `<tr><td colspan="11" style="text-align:center;color:#94a3b8;padding:18px;">まだ約定履歴はありません（「仮想買いテスト発注」で即座に動作テスト可能です）</td></tr>`;
  } else {
    tbody.innerHTML = trades.map((t) => {
      const isSell = t.side === 'SELL';
      const pnlCls = t.net_pnl_jpy >= 0 ? 'pos-plus' : 'pos-minus';
      return `
        <tr>
          <td>${new Date(t.executed_at).toLocaleString('ja-JP')}</td>
          <td><span class="small-pill">${t.mode}</span></td>
          <td>${t.strategy_id}</td>
          <td><b>${t.product_code}</b></td>
          <td class="${isSell ? 'pos-minus' : 'pos-plus'}">${t.side} (${t.order_type})</td>
          <td>${fmtPrice(t.product_code, t.price)}</td>
          <td>${t.size}</td>
          <td>${fmtJpy(t.notional_jpy)}</td>
          <td>${fmtJpy(t.fee_jpy)}</td>
          <td class="${isSell ? pnlCls : ''}">${isSell ? `${fmtSignedJpy(t.net_pnl_jpy)} (${fmtSignedPct(t.net_return_pct)})` : 'エントリー'}</td>
          <td style="max-width:280px;overflow:hidden;text-overflow:ellipsis;" title="${t.reason}">${t.reason}</td>
        </tr>
      `;
    }).join('');
  }

  const logsBox = document.getElementById('systemLogsBox');
  logsBox.innerHTML = (data.logs || []).map((l) => {
    const color = l.level === 'ERROR' ? '#f87171' : l.level === 'WARN' ? '#fbbf24' : '#60a5fa';
    return `<div class="log-line"><span style="color:#64748b">${new Date(l.created_at).toLocaleTimeString('ja-JP')}</span> <span style="color:${color}">[${l.category}]</span> ${l.message}</div>`;
  }).join('');
}

let settingsPopulated = false;
function populateSettingsOnce(data) {
  if (settingsPopulated || !data.config) return;
  settingsPopulated = true;
  const c = data.config;
  document.getElementById('cfgTimeframe').value = c.candleTimeframe || '1hour';
  document.getElementById('cfgFeePct').value = ((c.feeRate || 0.0015) * 100).toFixed(2);
  document.getElementById('cfgMaxDailyLoss').value = c.risk.maxDailyLossPct;
  document.getElementById('cfgMaxDd').value = c.risk.maxDrawdownPct;
  document.getElementById('cfgMaxTotalExp').value = c.risk.maxTotalExposurePct;
  document.getElementById('cfgMaxCoinExp').value = c.risk.maxCoinExposurePct;
  document.getElementById('resetCapitalInput').value = c.initialCapitalJpy;
}

/**
 * Draw Candlestick + EMA50 + EMA200 on Canvas
 */
function drawCandlestickChart() {
  const canvas = document.getElementById('candleCanvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const W = canvas.width;
  const H = canvas.height;
  ctx.clearRect(0, 0, W, H);

  const bars = state.candles;
  if (!bars || bars.length < 5) return;

  const padL = 14;
  const padR = 78;
  const padT = 16;
  const padB = 26;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  let minP = Infinity;
  let maxP = -Infinity;
  for (const b of bars) {
    if (b.low < minP) minP = b.low;
    if (b.high > maxP) maxP = b.high;
    if (b.ema50 && b.ema50 < minP) minP = b.ema50;
    if (b.ema50 && b.ema50 > maxP) maxP = b.ema50;
    if (b.ema200 && b.ema200 < minP) minP = b.ema200;
    if (b.ema200 && b.ema200 > maxP) maxP = b.ema200;
  }
  const margin = (maxP - minP) * 0.05 || 1;
  minP -= margin;
  maxP += margin;

  const yOf = (p) => padT + plotH - ((p - minP) / (maxP - minP)) * plotH;
  const stepX = plotW / bars.length;

  // Horizontal grid lines
  ctx.strokeStyle = '#192338';
  ctx.fillStyle = '#94a3b8';
  ctx.font = '11px monospace';
  for (let g = 0; g <= 4; g++) {
    const py = padT + (plotH * g) / 4;
    const priceVal = maxP - ((maxP - minP) * g) / 4;
    ctx.beginPath();
    ctx.moveTo(padL, py);
    ctx.lineTo(W - padR, py);
    ctx.stroke();
    ctx.fillText(
      state.selectedProduct.startsWith('X') ? priceVal.toFixed(2) : Math.round(priceVal).toLocaleString(),
      W - padR + 6,
      py + 4
    );
  }

  // Candlesticks
  const bodyW = Math.max(2, stepX * 0.64);
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const cx = padL + i * stepX + stepX / 2;
    const up = b.close >= b.open;
    ctx.strokeStyle = up ? '#22c55e' : '#ef4444';
    ctx.fillStyle = up ? '#22c55e' : '#ef4444';

    ctx.beginPath();
    ctx.moveTo(cx, yOf(b.high));
    ctx.lineTo(cx, yOf(b.low));
    ctx.stroke();

    const topY = yOf(Math.max(b.open, b.close));
    const botY = yOf(Math.min(b.open, b.close));
    ctx.fillRect(cx - bodyW / 2, topY, bodyW, Math.max(1.5, botY - topY));
  }

  // EMA lines
  function drawLine(key, color) {
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.7;
    ctx.beginPath();
    let started = false;
    for (let i = 0; i < bars.length; i++) {
      const val = bars[i][key];
      if (val == null) continue;
      const cx = padL + i * stepX + stepX / 2;
      const cy = yOf(val);
      if (!started) {
        ctx.moveTo(cx, cy);
        started = true;
      } else {
        ctx.lineTo(cx, cy);
      }
    }
    ctx.stroke();
    ctx.lineWidth = 1;
  }

  drawLine('ema200', '#f59e0b');
  drawLine('ema50', '#38bdf8');
}

/**
 * Render Backtest Results & Multi-Strategy Equity Curves
 */
function renderBacktestTableFromSaved(rows) {
  const formatted = rows.map((r) => ({
    strategyName: r.strategy_name,
    finalEquity: r.final_equity,
    netReturnPct: r.net_return_pct,
    benchmarkReturnPct: r.benchmark_return_pct,
    alphaPct: r.summary?.alphaPct ?? (r.net_return_pct - r.benchmark_return_pct),
    maxDrawdownPct: r.max_drawdown_pct,
    winRatePct: r.win_rate_pct,
    profitFactor: r.profit_factor,
    sharpeRatio: r.sharpe_ratio,
    totalTrades: r.total_trades,
    totalFeesJpy: r.total_fees_jpy,
    equitySeries: r.summary?.equitySeries || []
  }));
  renderBacktestSuiteUI(formatted);
}

function renderBacktestSuiteUI(results) {
  state.backtestResults = results;
  const tbody = document.getElementById('backtestResultsBody');
  tbody.innerHTML = results.map((r, i) => {
    const cls = r.netReturnPct >= 0 ? 'pos-plus' : 'pos-minus';
    const alphaCls = r.alphaPct >= 0 ? 'pos-plus' : 'pos-minus';
    return `
      <tr>
        <td><b>#${i + 1} ${r.strategyName}</b></td>
        <td><b>${fmtJpy(r.finalEquity)}</b></td>
        <td class="${cls}">${fmtSignedPct(r.netReturnPct)}</td>
        <td class="${r.benchmarkReturnPct >= 0 ? 'pos-plus' : 'pos-minus'}">${fmtSignedPct(r.benchmarkReturnPct)}</td>
        <td class="${alphaCls}">${fmtSignedPct(r.alphaPct)}</td>
        <td>-${r.maxDrawdownPct}%</td>
        <td>${r.winRatePct}%</td>
        <td>${r.profitFactor}</td>
        <td>${r.sharpeRatio}</td>
        <td>${r.totalTrades}回 (${fmtJpy(r.totalFeesJpy)})</td>
      </tr>
    `;
  }).join('');

  drawBacktestEquityChart(results);
}

function drawBacktestEquityChart(results) {
  const canvas = document.getElementById('backtestCanvas');
  if (!canvas || !results || results.length === 0) return;
  const ctx = canvas.getContext('2d');
  const W = canvas.width;
  const H = canvas.height;
  ctx.clearRect(0, 0, W, H);

  const colors = ['#f43f5e', '#fb923c', '#10b981', '#22c55e', '#06b6d4', '#38bdf8', '#3b82f6', '#f59e0b', '#a855f7', '#ec4899'];
  const padL = 16;
  const padR = 85;
  const padT = 24;
  const padB = 26;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  let minE = Infinity;
  let maxE = -Infinity;
  for (const r of results) {
    for (const pt of r.equitySeries || []) {
      if (pt.equity < minE) minE = pt.equity;
      if (pt.equity > maxE) maxE = pt.equity;
      if (pt.benchmarkEquity != null) {
        if (pt.benchmarkEquity < minE) minE = pt.benchmarkEquity;
        if (pt.benchmarkEquity > maxE) maxE = pt.benchmarkEquity;
      }
    }
  }
  if (!Number.isFinite(minE)) return;
  const padVal = (maxE - minE) * 0.08 || 10000;
  minE -= padVal;
  maxE += padVal;

  const yOf = (v) => padT + plotH - ((v - minE) / (maxE - minE)) * plotH;

  ctx.strokeStyle = '#192338';
  ctx.fillStyle = '#94a3b8';
  ctx.font = '11px monospace';
  for (let g = 0; g <= 4; g++) {
    const py = padT + (plotH * g) / 4;
    const val = maxE - ((maxE - minE) * g) / 4;
    ctx.beginPath();
    ctx.moveTo(padL, py);
    ctx.lineTo(W - padR, py);
    ctx.stroke();
    ctx.fillText('¥' + Math.round(val).toLocaleString(), W - padR + 6, py + 4);
  }

  // Draw Buy & Hold Benchmark dashed line
  const benchSeries = results[0]?.equitySeries || [];
  if (benchSeries.length > 1) {
    ctx.save();
    ctx.setLineDash([5, 5]);
    ctx.strokeStyle = '#64748b';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    benchSeries.forEach((pt, idx) => {
      const x = padL + (idx / (benchSeries.length - 1)) * plotW;
      const y = yOf(pt.benchmarkEquity);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
    ctx.restore();
  }

  // Draw each strategy curve
  results.forEach((r, sIdx) => {
    const series = r.equitySeries || [];
    if (series.length < 2) return;
    ctx.strokeStyle = colors[sIdx % colors.length];
    ctx.lineWidth = sIdx === 0 ? 2.5 : 1.7;
    ctx.beginPath();
    series.forEach((pt, idx) => {
      const x = padL + (idx / (series.length - 1)) * plotW;
      const y = yOf(pt.equity);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();

    // Legend top strip (top 6 labels to stay crisp)
    if (sIdx < 6) {
      ctx.fillStyle = colors[sIdx % colors.length];
      ctx.font = '10px sans-serif';
      ctx.fillText(`■ ${r.strategyName.slice(0, 10)}`, padL + sIdx * 145, 15);
    }
  });
  ctx.fillStyle = '#94a3b8';
  ctx.fillText('-- ガチホ基準', padL + 6 * 145, 15);
}

// Event Listeners
document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById(`tab-${btn.dataset.tab}`).classList.add('active');
    if (btn.dataset.tab === 'lab' && state.backtestResults) {
      drawBacktestEquityChart(state.backtestResults);
    }
  });
});

document.querySelectorAll('[data-chart-tf]').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('[data-chart-tf]').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    state.chartTimeframe = btn.dataset.chartTf;
    refreshCandles();
  });
});

document.getElementById('manualOrderType').addEventListener('change', (e) => {
  const limitInput = document.getElementById('manualLimitPrice');
  if (e.target.value === 'LIMIT') {
    limitInput.style.display = 'block';
    const snap = state.dashboard?.markets?.[document.getElementById('manualProduct').value];
    if (snap?.bestBid) limitInput.value = snap.bestBid;
  } else {
    limitInput.style.display = 'none';
  }
});

document.getElementById('manualBuyBtn').addEventListener('click', async () => {
  try {
    const productCode = document.getElementById('manualProduct').value;
    const orderType = document.getElementById('manualOrderType').value;
    const budgetJpy = Number(document.getElementById('manualBudget').value);
    const limitPrice = Number(document.getElementById('manualLimitPrice').value);

    const res = await api('/api/manual-order', 'POST', {
      productCode,
      orderType,
      budgetJpy,
      limitPrice
    });
    showToast(
      res.status === 'OPEN'
        ? `指値買い注文を登録しました (${productCode} @ ${res.price})`
        : `仮想買い約定完了: ${productCode} ${res.size} @ ¥${res.fillPrice}`
    );
    refreshDashboard();
  } catch (err) {
    showToast('発注エラー: ' + err.message);
  }
});

document.getElementById('toggleAutoBtn').addEventListener('click', async () => {
  if (!state.dashboard) return;
  const next = !state.dashboard.config.tradingEnabled;
  try {
    await api('/api/config', 'POST', { tradingEnabled: next });
    showToast(`自動売買を ${next ? 'ON' : 'OFF'} に変更しました`);
    refreshDashboard();
  } catch (err) {
    showToast(err.message);
  }
});

document.getElementById('emergencyStopBtn').addEventListener('click', async () => {
  if (!confirm('【緊急停止】自動売買をOFFにし、全ての待機注文キャンセル＆保有ポジションを成行決済します。よろしいですか？')) {
    return;
  }
  try {
    const res = await api('/api/emergency-stop', 'POST', { liquidateAll: true });
    showToast(`緊急停止完了: 注文取消 ${res.cancelledOrders}件 / ポジション決済 ${res.closedPositions}件`);
    refreshDashboard();
  } catch (err) {
    showToast('緊急停止エラー: ' + err.message);
  }
});

document.getElementById('btTimeframe').addEventListener('change', (e) => {
  const tf = e.target.value;
  const daysInput = document.getElementById('btDays');
  if (tf === '15min') daysInput.value = 45;
  else if (tf === '1hour') daysInput.value = 180;
  else daysInput.value = 680;
});

document.getElementById('runBacktestBtn').addEventListener('click', async () => {
  const btn = document.getElementById('runBacktestBtn');
  btn.disabled = true;
  btn.textContent = '検証計算中...';
  try {
    const timeframe = document.getElementById('btTimeframe').value;
    const days = Number(document.getElementById('btDays').value);
    const initialCapital = Number(document.getElementById('btCapital').value);
    const feeRate = Number(document.getElementById('btFeePct').value) / 100;
    const startVal = document.getElementById('btStartInput').value;
    const endVal = document.getElementById('btEndInput').value;
    const startTs = startVal ? new Date(startVal).getTime() : null;
    const endTs = endVal ? new Date(endVal).getTime() : null;

    const res = await api('/api/backtest', 'POST', { timeframe, days, startTs, endTs, initialCapital, feeRate });
    renderBacktestSuiteUI(res.results);
    showToast(`バックテスト完了 (${timeframe} / ${res.results[0]?.days || days}日間)`);
  } catch (err) {
    showToast('バックテストエラー: ' + err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'バックテスト実行';
  }
});

document.getElementById('applySessionBtn').addEventListener('click', async () => {
  const btn = document.getElementById('applySessionBtn');
  const cap = Number(document.getElementById('sessionCapitalInput').value);
  const dtVal = document.getElementById('sessionStartInput').value;
  const startTimeMs = dtVal ? new Date(dtVal).getTime() : Date.now();

  if (!(cap >= 10000)) {
    showToast('初期資金は10,000円以上を指定してください');
    return;
  }

  const label = dtVal ? new Date(startTimeMs).toLocaleString('ja-JP') : '現在時刻';
  if (!confirm(`全戦略のペーパートレード口座を\n・初期資金: ¥${cap.toLocaleString()}\n・開始日時: ${label}\nで設定・再構築しますか？`)) {
    return;
  }

  btn.disabled = true;
  btn.textContent = 'データ再現・適用中...';
  try {
    const res = await api('/api/paper-session', 'POST', { initialCapitalJpy: cap, startTimeMs });
    document.getElementById('resetCapitalInput').value = cap;
    if (res.sessionMode === 'HISTORICAL_REPLAY_LIVE') {
      showToast(`過去日時 (${label}) から現在までの売買を再現し、リアルタイム運用へ引き継ぎました！`);
    } else if (res.sessionMode === 'SCHEDULED') {
      showToast(`開始日時 (${label}) での予約稼働を設定しました`);
    } else {
      showToast(`初期資金 ¥${cap.toLocaleString()}・現在時刻スタートで開始しました`);
    }
    refreshDashboard();
  } catch (err) {
    showToast('設定エラー: ' + err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '初期資金・開始日時を適用';
  }
});

document.getElementById('configForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/config', 'POST', {
      candleTimeframe: document.getElementById('cfgTimeframe').value,
      feeRate: Number(document.getElementById('cfgFeePct').value) / 100,
      risk: {
        maxDailyLossPct: Number(document.getElementById('cfgMaxDailyLoss').value),
        maxDrawdownPct: Number(document.getElementById('cfgMaxDd').value),
        maxTotalExposurePct: Number(document.getElementById('cfgMaxTotalExp').value),
        maxCoinExposurePct: Number(document.getElementById('cfgMaxCoinExp').value)
      }
    });
    showToast('リスク管理設定を保存しました');
    refreshDashboard();
  } catch (err) {
    showToast(err.message);
  }
});

document.getElementById('resetPaperBtn').addEventListener('click', async () => {
  const cap = Number(document.getElementById('resetCapitalInput').value);
  if (!confirm(`全戦略のペーパートレード口座を初期資金 ¥${cap.toLocaleString()} にリセットしますか？`)) return;
  try {
    await api('/api/reset-paper', 'POST', { initialCapitalJpy: cap });
    showToast('ペーパートレード口座をリセットしました');
    refreshDashboard();
  } catch (err) {
    showToast(err.message);
  }
});

document.getElementById('apiCredsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const apiKey = document.getElementById('bfApiKey').value;
    const apiSecret = document.getElementById('bfApiSecret').value;
    await api('/api/credentials', 'POST', { apiKey, apiSecret });
    document.getElementById('bfApiKey').value = '';
    document.getElementById('bfApiSecret').value = '';
    showToast('APIキーをローカル(.env.local)に保存しました');
    refreshDashboard();
  } catch (err) {
    showToast(err.message);
  }
});

document.getElementById('testApiBtn').addEventListener('click', async () => {
  const box = document.getElementById('apiTestResult');
  box.textContent = 'bitFlyer Private API 接続確認中...';
  try {
    const res = await api('/api/test-live-connection');
    const balLines = (res.balances || [])
      .map((b) => `  ${b.currency_code}: 残高 ${b.amount} (利用可能 ${b.available})`)
      .join('\n');
    const feeText = res.btcCommissionRate != null
      ? `${(res.btcCommissionRate * 100).toFixed(3)}% (API実測値)`
      : `${((res.fallbackFeeRate || 0.0015) * 100).toFixed(2)}% (システム設定値を使用・手数料取得API権限は省略OK)`;
    const secText = res.hasDangerousWithdraw
      ? '⚠️ 警告: 出金/送付権限が含まれています！bitFlyer設定画面で外すことを強く推奨します'
      : '🔒 セキュリティ診断: 出金・外部送付権限なし（100%安全な権限構成です）';
    const tradePermText = res.hasRequiredTradingPerms
      ? '✅ 必須売買権限（残高取得・新規注文・注文キャンセル）すべて確認OK'
      : '⚠️ 一部の売買権限が不足しています（残高取得・新規注文・注文キャンセルを確認してください）';

    box.textContent =
      `✅ bitFlyer API 接続成功！\n` +
      `${secText}\n` +
      `${tradePermText}\n` +
      `適用手数料率: ${feeText}\n` +
      `実口座残高 (既存保有コインは自動売却対象外で保護されます):\n${balLines}`;
  } catch (err) {
    box.textContent = `❌ 接続失敗: ${err.message}`;
  }
});

document.getElementById('switchPaperBtn').addEventListener('click', async () => {
  try {
    await api('/api/config', 'POST', { mode: 'PAPER' });
    showToast('PAPER（ペーパートレード）モードに切り替えました');
    refreshDashboard();
  } catch (err) {
    showToast(err.message);
  }
});

document.getElementById('switchLiveBtn').addEventListener('click', async () => {
  if (!confirm('【重要確認】LIVE（本番実発注）モードへ切り替えます。実際のbitFlyer口座資金で売買が行われます。本当によろしいですか？')) {
    return;
  }
  try {
    await api('/api/config', 'POST', { mode: 'LIVE', confirmLive: true });
    showToast('LIVE（本番運用）モードへ切り替えました');
    refreshDashboard();
  } catch (err) {
    showToast('切替ブロック: ' + err.message);
  }
});

// Initial load & live polling every 4s
refreshDashboard().then(() => refreshCandles());
setInterval(refreshDashboard, 4000);
setInterval(refreshCandles, 20000);
