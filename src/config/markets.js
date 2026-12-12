export const MARKETS = {
  BTC_JPY: {
    productCode: 'BTC_JPY',
    symbol: 'BTC',
    name: 'ビットコイン',
    bitbankPair: 'btc_jpy',
    minSize: 0.001,
    sizeDecimals: 6,
    sizeStep: 0.0001,
    priceDecimals: 0,
    tickSize: 1,
    defaultSpreadPct: 0.072, // 実測スプレッド約0.07%
    color: '#f7931a'
  },
  ETH_JPY: {
    productCode: 'ETH_JPY',
    symbol: 'ETH',
    name: 'イーサリアム',
    bitbankPair: 'eth_jpy',
    minSize: 0.01,
    sizeDecimals: 4,
    sizeStep: 0.001,
    priceDecimals: 0,
    tickSize: 1,
    defaultSpreadPct: 0.086, // 実測スプレッド約0.085%
    color: '#627eea'
  },
  XRP_JPY: {
    productCode: 'XRP_JPY',
    symbol: 'XRP',
    name: 'リップル',
    bitbankPair: 'xrp_jpy',
    minSize: 0.1,
    sizeDecimals: 1,
    sizeStep: 0.1,
    priceDecimals: 3,
    tickSize: 0.001,
    defaultSpreadPct: 0.110, // 実測スプレッド約0.11%
    color: '#00aae4'
  },
  XLM_JPY: {
    productCode: 'XLM_JPY',
    symbol: 'XLM',
    name: 'ステラルーメン',
    bitbankPair: 'xlm_jpy',
    minSize: 0.1,
    sizeDecimals: 1,
    sizeStep: 0.1,
    priceDecimals: 3,
    tickSize: 0.001,
    defaultSpreadPct: 0.205, // 実測スプレッド約0.20%
    color: '#14b8a6'
  }
};

export const PRODUCT_CODES = Object.keys(MARKETS);

export const DEFAULT_SYSTEM_CONFIG = {
  mode: 'PAPER', // 'PAPER' | 'LIVE'
  tradingEnabled: true,
  initialCapitalJpy: 300000, // 30万円（10万〜50万円レンジの標準設定、ダッシュボードから変更可能）
  feeRate: 0.0015, // bitFlyer Lightning 現物 最大手数料率 0.15%（保守的見積もり）
  makerSlippageTicks: 0,
  takerSlippageBps: 2.0, // 成行時の追加板滑りバッファ (0.02%)
  primaryStrategyId: 'adaptive_ensemble',
  evaluationIntervalMs: 15000, // 15秒ごとにリアルタイムシグナル・指値管理・損切り監視
  candleTimeframe: '1hour', // メイン判定足（ノイズと手数料負けを防ぐため1時間足＋リアルタイム板監視）
  risk: {
    maxDailyLossPct: 3.5,       // 日次最大損失 -3.5% で当日自動停止
    maxDrawdownPct: 10.0,       // 最大ドローダウン -10.0% で緊急サーキットブレーカー
    maxTotalExposurePct: 85.0,  // 総資金に対する最大投資比率 85%（常に現金余力を確保）
    maxCoinExposurePct: 38.0,   // 1銘柄あたり最大配分 38%
    minOrderJpy: 5000,          // 最小発注金額（BTC最小0.001BTC≒7,700円も自動考慮）
    cooldownMinutesAfterLoss: 60 // 損切り後の同一銘柄クールダウン（往復ビンタ防止）
  }
};

export function roundPrice(productCode, price) {
  const m = MARKETS[productCode];
  if (!m) return price;
  const factor = Math.pow(10, m.priceDecimals);
  return Math.round(price * factor) / factor;
}

export function floorSize(productCode, size) {
  const m = MARKETS[productCode];
  if (!m) return size;
  const step = m.sizeStep;
  const floored = Math.floor((size + 1e-12) / step) * step;
  const factor = Math.pow(10, m.sizeDecimals);
  return Math.round(floored * factor) / factor;
}
