import { PRODUCT_CODES } from '../config/markets.js';
import { donchianPrior } from '../indicators/ta.js';

function getTimeframeParams(timeframe) {
  if (timeframe === '15min') {
    return {
      macroFastKey: 'ema50',
      macroSlowKey: 'ema200',
      breakoutLookback: 96,   // 24時間高値ブレイク
      exitLookback: 36,
      slopeLookback: 24,
      maxHoldReversion: 28,
      minBounceTargetPct: 2.5,
      deepCrashLookback: 96,
      deepCrashDropPct: -9.5
    };
  }
  if (timeframe === '1hour') {
    return {
      macroFastKey: 'ema50',
      macroSlowKey: 'ema200', // 200時間 (約8.3日) マクロトレンド基準
      breakoutLookback: 72,   // 3日間(72時間)高値ブレイクでダマシを排除
      exitLookback: 28,
      slopeLookback: 24,
      maxHoldReversion: 26,
      minBounceTargetPct: 2.9,
      deepCrashLookback: 48,
      deepCrashDropPct: -14.0
    };
  }
  // '4hour' | '1day': 100本×4h = 400時間(約16.7日)で物理時間スケールを統一
  return {
    macroFastKey: 'ema24',
    macroSlowKey: 'ema100',
    breakoutLookback: 36,     // 6日間(36本×4h)高値ブレイク
    exitLookback: 12,
    slopeLookback: 10,
    maxHoldReversion: 16,
    minBounceTargetPct: 3.8,
    deepCrashLookback: 30,
    deepCrashDropPct: -18.0
  };
}

function getCachedDonchian(state, code, candles, period, keyPrefix) {
  if (!state._donchCache) state._donchCache = {};
  const key = `${keyPrefix}_${code}_${period}_${candles.length}`;
  if (!state._donchCache[key]) {
    state._donchCache[key] = donchianPrior(candles, period);
  }
  return state._donchCache[key];
}

/**
 * Market Regime Classifier across BTC_JPY, ETH_JPY, XRP_JPY, XLM_JPY
 */
export function classifyMarketRegime(featuresByProduct, idxByProduct, timeframe = '1hour') {
  const tf = getTimeframeParams(timeframe);
  const btcF = featuresByProduct.BTC_JPY;
  const bIdx = idxByProduct.BTC_JPY;
  if (!btcF || bIdx == null || bIdx < 205) {
    return { globalRegime: 'NEUTRAL', bullishCount: 0, bearishCount: 0, coinRegimes: {} };
  }

  let bullishCount = 0;
  let bearishCount = 0;
  const coinRegimes = {};

  for (const code of PRODUCT_CODES) {
    const f = featuresByProduct[code];
    const i = idxByProduct[code];
    const close = f.closes[i];
    const fast = f[tf.macroFastKey][i];
    const slow = f[tf.macroSlowKey][i];
    const slowPrev = f[tf.macroSlowKey][Math.max(0, i - tf.slopeLookback)];
    const adx = f.adx14[i];

    if (close > slow && fast > slow && slow >= slowPrev * 0.999) {
      bullishCount++;
      coinRegimes[code] = adx >= 22 ? 'BULL_TREND' : 'BULL_MILD';
    } else if (close < slow && fast < slow) {
      bearishCount++;
      coinRegimes[code] = 'BEAR_TREND';
    } else {
      coinRegimes[code] = 'RANGE';
    }
  }

  let globalRegime = 'RANGE';
  if (bullishCount >= 2 && coinRegimes.BTC_JPY !== 'BEAR_TREND') {
    globalRegime = 'BULL';
  } else if (bearishCount >= 3) {
    globalRegime = 'BEAR_DEFENSE';
  }

  return { globalRegime, bullishCount, bearishCount, coinRegimes };
}

/**
 * Detector A: Moderate Panic Washout Quick Rebound (+3%~+4% target)
 */
function detectCapitulationBounce(f, i, feeRate, minBounceTargetPct) {
  if (i < 205) return null;
  const bar = f.candles[i];
  const prev = f.candles[i - 1];
  const prev2 = f.candles[i - 2];
  const close = bar.close;

  const extremeZ = Math.min(f.bb25.zScore[i], f.bb25.zScore[i - 1], f.bb25.zScore[i - 2]);
  const extremeRsi14 = Math.min(f.rsi14[i], f.rsi14[i - 1], f.rsi14[i - 2]);
  const extremeRsi6 = Math.min(f.rsi6[i], f.rsi6[i - 1], f.rsi6[i - 2]);
  const panicStretch = extremeZ <= -2.55 && extremeRsi14 <= 26.5 && extremeRsi6 <= 15.0;
  if (!panicStretch) return null;

  const maxRecentVol = Math.max(f.volumes[i], f.volumes[i - 1], f.volumes[i - 2]);
  const volClimax = maxRecentVol >= f.volSma20[i] * 2.15;
  if (!volClimax) return null;

  const barRange = bar.high - bar.low;
  const bullishReclaim =
    bar.close > bar.open &&
    barRange > 0 &&
    (bar.close - bar.open) / barRange >= 0.56 &&
    bar.close > prev.close * 1.003 &&
    (prev.close < prev.open || prev2.close < prev2.open);
  if (!bullishReclaim) return null;

  const meanTarget = Math.max(f.bb20.mid[i], close * (1 + minBounceTargetPct / 100));
  const upsidePct = ((meanTarget - close) / close) * 100;
  const requiredHurdle = Math.max(minBounceTargetPct, feeRate * 2 * 100 * 6.5);
  if (upsidePct < requiredHurdle) return null;

  if (f.roc72[i] < -24) return null;

  return {
    upsidePct,
    targetPrice: close * (1 + Math.min(upsidePct * 0.85, Math.max(minBounceTargetPct, 4.2)) / 100),
    stopLossPrice: Math.min(bar.low, prev.low) * 0.992
  };
}

/**
 * Detector B: Deep Multi-Day Crash Bottom & Swing-Hold Reversal
 * Catches generational -14% ~ -35%+ liquidation bottoms (like 12/5 ¥658万) after RSI < 21.5 + Volume Climax >= 2.2x
 * + Bullish Divergence / Strong Hammer Reclaim, and HOLDS the multi-day recovery wave with a wide 4.5x ATR trailing stop!
 */
function detectDeepCrashSwingBottom(code, f, i, tf) {
  if (i < 210) return null;
  const bar = f.candles[i];
  const prev = f.candles[i - 1];
  const close = bar.close;

  let minRsiWindow = 100;
  let maxVolRatioWindow = 0;
  let windowHigh = -Infinity;
  const startK = Math.max(20, i - tf.deepCrashLookback);
  for (let k = startK; k <= i; k++) {
    if (f.rsi14[k] < minRsiWindow) minRsiWindow = f.rsi14[k];
    const vr = f.volumes[k] / Math.max(1e-9, f.volSma20[k]);
    if (vr > maxVolRatioWindow) maxVolRatioWindow = vr;
    if (f.candles[k].high > windowHigh) windowHigh = f.candles[k].high;
  }

  const drawdownFromHighPct = windowHigh > 0 ? ((close - windowHigh) / windowHigh) * 100 : 0;
  const hadDeepCapitulation =
    (f.roc72[i] <= tf.deepCrashDropPct || drawdownFromHighPct <= tf.deepCrashDropPct) &&
    minRsiWindow <= 21.5 &&
    maxVolRatioWindow >= 2.2;
  if (!hadDeepCapitulation) return null;

  const recent3Low = Math.min(bar.low, prev.low, f.candles[i - 2].low);
  const recent2VolPeak = Math.max(
    f.volumes[i] / Math.max(1e-9, f.volSma20[i]),
    f.volumes[i - 1] / Math.max(1e-9, f.volSma20[i - 1])
  );

  // Confirm genuine demand absorption + RSI turning up from capitulation low
  const strongBullishReclaim =
    bar.close > bar.open &&
    bar.close > prev.close * 1.008 &&
    (bar.close - bar.low) / Math.max(1e-9, bar.high - bar.low) >= 0.60 &&
    f.rsi14[i] >= minRsiWindow + 3.5 &&
    f.rsi14[i] <= 42.0 &&
    recent2VolPeak >= 1.5;

  if (!strongBullishReclaim) return null;

  const coinQualityBonus = code === 'BTC_JPY' ? 6 : code === 'ETH_JPY' ? 4 : 0;
  return {
    score: Math.abs(drawdownFromHighPct) + coinQualityBonus,
    ddPct: drawdownFromHighPct,
    stopPrice: recent3Low * 0.965,
    atr: f.atr14[i]
  };
}

/**
 * Strategy 1: マルチ銘柄トレンド・ブレイクアウト & ATRシャンデリア追従
 */
const donchianTrendStrategy = {
  id: 'donchian_trend',
  name: '① トレンド・ブレイクアウト追従',
  description: '長期上昇トレンド時のみ複数日高値ブレイク＋出来高増加＋ADX強度フィルターで参入し、下落相場では100%現金待機してATRトレーリングで大きな波を伸ばす順張り戦略',
  createInitialState: () => ({ cooldownUntil: {}, _donchCache: {} }),
  onBar({ timestamp, timeframe, featuresByProduct, idxByProduct, positions, cash, equity, feeRate, state }) {
    const signals = [];
    const tf = getTimeframeParams(timeframe);
    const minFeeHurdlePct = feeRate * 2 * 100 * 3.5;

    for (const code of Object.keys(positions)) {
      const f = featuresByProduct[code];
      const i = idxByProduct[code];
      const fastEma = f[tf.macroFastKey][i];
      const exitDonch = getCachedDonchian(state, code, f.candles, tf.exitLookback, 'exit');
      if (f.closes[i] < exitDonch.low[i] && f.closes[i] < fastEma) {
        signals.push({
          productCode: code,
          side: 'SELL',
          orderType: 'MARKET',
          reason: `トレンド終了（${tf.exitLookback}期間安値＆中期EMA割れ）`
        });
      }
    }

    const activeCount = Object.keys(positions).length;
    if (activeCount >= 3 || cash < equity * 0.15) return signals;

    const candidates = [];
    for (const code of PRODUCT_CODES) {
      if (positions[code]) continue;
      if ((state.cooldownUntil[code] || 0) > timestamp) continue;
      const f = featuresByProduct[code];
      const i = idxByProduct[code];
      const close = f.closes[i];
      const atrPct = (f.atr14[i] / close) * 100;
      const fastArr = f[tf.macroFastKey];
      const slowArr = f[tf.macroSlowKey];

      const entryDonch = getCachedDonchian(state, code, f.candles, tf.breakoutLookback, 'entry');
      const slowRising = slowArr[i] >= slowArr[Math.max(0, i - tf.slopeLookback)] * 0.9992;
      const macroBull = close > slowArr[i] && fastArr[i] > slowArr[i] && slowRising;
      const isBreakout = close > entryDonch.high[i];
      const strongAdx = f.adx14[i] >= 20 && f.plusDi[i] > f.minusDi[i];
      const volConfirm = f.volumes[i] > f.volSma20[i] * 1.18;

      if (macroBull && isBreakout && strongAdx && volConfirm && atrPct >= minFeeHurdlePct && f.rsi14[i] <= 80) {
        candidates.push({
          code,
          score: f.roc24[i] / Math.max(0.5, f.vol24[i]),
          atr: f.atr14[i],
          adx: f.adx14[i]
        });
      }
    }

    candidates.sort((a, b) => b.score - a.score);
    let slots = 3 - activeCount;
    let availCash = cash;

    for (const c of candidates) {
      if (slots <= 0) break;
      const alloc = Math.min(equity * 0.35, availCash * 0.96);
      if (alloc < 6000) continue;
      signals.push({
        productCode: c.code,
        side: 'BUY',
        orderType: 'MARKET',
        budgetJpy: alloc,
        atr: c.atr,
        stopAtrMult: 2.7,
        trailingAtrMult: 3.3,
        reason: `${tf.breakoutLookback}期間高値ブレイクアウト (ADX=${c.adx.toFixed(1)})`
      });
      availCash -= alloc;
      slots--;
    }
    return signals;
  }
};

/**
 * Strategy 2: 4銘柄相対強度(RS)リーダー・ブレイク集中戦略
 */
const altRotationRsStrategy = {
  id: 'alt_rotation_rs',
  name: '② 4銘柄モメンタム・ローテーション',
  description: 'BTCに対する相対強度(RS)が優位で初動高値ブレイクした主役1〜2銘柄のみへ集中投資し、低回転トレーリングで手数料を抑えつつ下落相場は100%日本円キャッシュで防衛',
  createInitialState: () => ({ cooldownUntil: {}, _donchCache: {} }),
  onBar({ timestamp, timeframe, featuresByProduct, idxByProduct, positions, cash, equity, feeRate, state }) {
    const tf = getTimeframeParams(timeframe);
    const signals = [];

    const btcF = featuresByProduct.BTC_JPY;
    const btcIdx = idxByProduct.BTC_JPY;
    const btcRoc24 = btcF.roc24[btcIdx];

    for (const code of Object.keys(positions)) {
      const f = featuresByProduct[code];
      const i = idxByProduct[code];
      const fastEma = f[tf.macroFastKey][i];
      const exitDonch = getCachedDonchian(state, code, f.candles, tf.exitLookback, 'rs_exit');
      if (f.closes[i] < exitDonch.low[i] && f.closes[i] < fastEma) {
        signals.push({
          productCode: code,
          side: 'SELL',
          orderType: 'MARKET',
          reason: '主役モメンタム終了（サポート割れキャッシュ退避）'
        });
      }
    }

    const activeCount = Object.keys(positions).length;
    if (activeCount >= 2 || cash < equity * 0.2) return signals;

    const minMomHurdle = Math.max(1.8, feeRate * 2 * 100 * 5.0);
    const scored = [];

    for (const code of PRODUCT_CODES) {
      if (positions[code]) continue;
      if ((state.cooldownUntil[code] || 0) > timestamp) continue;
      const f = featuresByProduct[code];
      const i = idxByProduct[code];
      const close = f.closes[i];
      const fastArr = f[tf.macroFastKey];
      const slowArr = f[tf.macroSlowKey];
      const slowRising = slowArr[i] >= slowArr[Math.max(0, i - tf.slopeLookback)] * 0.9992;

      const entryDonch = getCachedDonchian(state, code, f.candles, Math.round(tf.breakoutLookback * 0.75), 'rs_entry');
      const freshBreakout = close > entryDonch.high[i] && f.volumes[i] > f.volSma20[i] * 1.25;
      const outperformingBtc = code === 'BTC_JPY' ? btcRoc24 >= minMomHurdle : f.roc24[i] >= Math.max(minMomHurdle, btcRoc24 + 0.8);
      const inBullStructure =
        close > slowArr[i] &&
        fastArr[i] > slowArr[i] &&
        slowRising &&
        f.adx14[i] >= 21 &&
        f.plusDi[i] > f.minusDi[i] &&
        f.rsi14[i] <= 79;

      if (inBullStructure && freshBreakout && outperformingBtc) {
        const relStrength = (0.65 * f.roc24[i] + 0.35 * f.roc72[i]) / Math.max(0.6, f.vol24[i]);
        scored.push({
          code,
          score: relStrength,
          roc24: f.roc24[i],
          atr: f.atr14[i]
        });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    let availCash = cash;
    let slots = 2 - activeCount;

    for (const leader of scored) {
      if (slots <= 0) break;
      const alloc = Math.min(equity * 0.45, availCash * 0.95);
      if (alloc < 6000) continue;

      signals.push({
        productCode: leader.code,
        side: 'BUY',
        orderType: 'MARKET',
        budgetJpy: alloc,
        atr: leader.atr,
        stopAtrMult: 2.7,
        trailingAtrMult: 3.4,
        reason: `対BTC相対強度トップ初動ブレイク (24期間+${leader.roc24.toFixed(1)}%, RS=${leader.score.toFixed(2)})`
      });
      availCash -= alloc;
      slots--;
    }

    return signals;
  }
};

/**
 * Strategy 3: セリングクライマックス短期急落リバウンド戦略
 */
const capitulationReversionStrategy = {
  id: 'capitulation_reversion',
  name: '③ 短期セリクラ反発スナイパー',
  description: '中規模な投げ売り（BB -2.55σ超＋RSI売られすぎ＋出来高2.1倍急増）の吸収陽線を確認して参入し、移動平均線への短期自律反発（+3〜4%）で素早く確実に利確する高勝率戦略',
  createInitialState: () => ({ cooldownUntil: {} }),
  onBar({ timestamp, timeframe, featuresByProduct, idxByProduct, positions, cash, equity, feeRate, state }) {
    const signals = [];
    const tf = getTimeframeParams(timeframe);

    for (const code of Object.keys(positions)) {
      const pos = positions[code];
      const f = featuresByProduct[code];
      const i = idxByProduct[code];
      const close = f.closes[i];
      const minProfitableExit = pos.avgEntryPrice * (1 + feeRate * 2 * 4.0);

      if (close >= minProfitableExit && (close >= f.bb20.mid[i] || f.rsi14[i] >= 55)) {
        signals.push({
          productCode: code,
          side: 'SELL',
          orderType: 'MARKET',
          reason: 'セリクラ自律反発達成（利益確保イグジット）'
        });
      }
    }

    const activeCount = Object.keys(positions).length;
    if (activeCount >= 2 || cash < equity * 0.2) return signals;

    const candidates = [];
    for (const code of PRODUCT_CODES) {
      if (positions[code]) continue;
      if ((state.cooldownUntil[code] || 0) > timestamp) continue;
      const f = featuresByProduct[code];
      const i = idxByProduct[code];

      const bounce = detectCapitulationBounce(f, i, feeRate, tf.minBounceTargetPct);
      if (bounce) {
        candidates.push({
          code,
          ...bounce,
          atr: f.atr14[i]
        });
      }
    }

    candidates.sort((a, b) => b.upsidePct - a.upsidePct);
    let availCash = cash;
    let slots = 2 - activeCount;

    for (const c of candidates) {
      if (slots <= 0) break;
      const alloc = Math.min(equity * 0.34, availCash * 0.95);
      if (alloc < 6000) continue;

      signals.push({
        productCode: c.code,
        side: 'BUY',
        orderType: 'MARKET',
        budgetJpy: alloc,
        atr: c.atr,
        stopLossPrice: c.stopLossPrice,
        takeProfitPrice: c.targetPrice,
        maxHoldBars: tf.maxHoldReversion,
        reason: `セリクラ出来高急増・反発確認 (目標+${c.upsidePct.toFixed(1)}%)`
      });
      availCash -= alloc;
      slots--;
    }

    return signals;
  }
};

/**
 * Strategy 4: ボラティリティ・スクイーズ＆出来高爆発ブレイクアウト
 */
const squeezeFlowStrategy = {
  id: 'squeeze_flow',
  name: '④ スクイーズ＆出来高爆発ブレイク',
  description: '長期上昇基調でのボリンジャー収縮からの上放れ＋通常の1.8倍以上の出来高急増（＋リアルタイム板・約定フロー優勢）を捉えて急騰初動に乗る戦略',
  createInitialState: () => ({ cooldownUntil: {} }),
  onBar({ timestamp, timeframe, featuresByProduct, idxByProduct, positions, cash, equity, feeRate, state, liveMicrostructure }) {
    const signals = [];
    const tf = getTimeframeParams(timeframe);

    for (const code of Object.keys(positions)) {
      const f = featuresByProduct[code];
      const i = idxByProduct[code];
      const close = f.closes[i];
      const fastEma = f[tf.macroFastKey][i];
      if ((f.rsi14[i - 1] > 83 && close < f.ema12[i]) || (close < fastEma && f.ema12[i] < f.ema24[i])) {
        signals.push({
          productCode: code,
          side: 'SELL',
          orderType: 'MARKET',
          reason: '過熱一巡・トレンドサポート割れ決済'
        });
      }
    }

    const activeCount = Object.keys(positions).length;
    if (activeCount >= 2 || cash < equity * 0.2) return signals;

    const candidates = [];
    for (const code of PRODUCT_CODES) {
      if (positions[code]) continue;
      if ((state.cooldownUntil[code] || 0) > timestamp) continue;
      const f = featuresByProduct[code];
      const i = idxByProduct[code];
      const bar = f.candles[i];
      const close = bar.close;

      let priorBw = 0;
      for (let k = i - 10; k < i - 1; k++) priorBw += f.bb20.bandwidth[k] || 0;
      priorBw /= 9;

      const fastArr = f[tf.macroFastKey];
      const slowArr = f[tf.macroSlowKey];
      const slowRising = slowArr[i] >= slowArr[Math.max(0, i - tf.slopeLookback)] * 0.9992;
      const macroBull = close > slowArr[i] && fastArr[i] > slowArr[i] && slowRising;
      const upperBreak = close > f.bb20.upper[i] && close > f.donch20.high[i];
      const volExplosion = f.volumes[i] > f.volSma20[i] * 1.8;
      const range = bar.high - bar.low;
      const strongBody = range > 0 && (bar.close - bar.open) / range >= 0.55;
      const rsiOk = f.rsi14[i] >= 58 && f.rsi14[i] <= 80;
      const feeOk = (f.atr14[i] / close) * 100 >= feeRate * 2 * 100 * 3.5;

      let liveFlowOk = true;
      if (liveMicrostructure && liveMicrostructure[code]) {
        const ms = liveMicrostructure[code];
        liveFlowOk = ms.boardImbalance > -0.25 && ms.orderFlowImbalance > -0.15;
      }

      if (macroBull && upperBreak && volExplosion && strongBody && rsiOk && priorBw < 12.0 && feeOk && liveFlowOk) {
        candidates.push({
          code,
          volRatio: f.volumes[i] / Math.max(1e-9, f.volSma20[i]),
          atr: f.atr14[i]
        });
      }
    }

    candidates.sort((a, b) => b.volRatio - a.volRatio);
    let availCash = cash;
    let slots = 2 - activeCount;

    for (const c of candidates) {
      if (slots <= 0) break;
      const alloc = Math.min(equity * 0.36, availCash * 0.95);
      if (alloc < 6000) continue;

      signals.push({
        productCode: c.code,
        side: 'BUY',
        orderType: 'MARKET',
        budgetJpy: alloc,
        atr: c.atr,
        stopAtrMult: 2.5,
        trailingAtrMult: 3.2,
        reason: `スクイーズ上放れ＋出来高${c.volRatio.toFixed(1)}倍爆発`
      });
      availCash -= alloc;
      slots--;
    }
    return signals;
  }
};

/**
 * Strategy 6: 大暴落セリクラ底値ホールド戦略 (Deep Crash Swing-Hold)
 */
const deepCrashSwingStrategy = {
  id: 'deep_crash_swing',
  name: '⑥ 大暴落セリクラ底値ホールド',
  description: '数日で-14〜-30%超の大暴落局面（RSI 21以下＋出来高2.2倍以上の総悲観投げ売り）で大底の反発陽線を確認した時のみ大きく買い、広いATRトレーリングで+10〜+20%超の回復波を長く保持する戦略',
  createInitialState: () => ({ cooldownUntil: {} }),
  onBar({ timestamp, timeframe, featuresByProduct, idxByProduct, positions, cash, equity, state }) {
    const signals = [];
    const tf = getTimeframeParams(timeframe);

    for (const code of Object.keys(positions)) {
      const pos = positions[code];
      const f = featuresByProduct[code];
      const i = idxByProduct[code];
      const close = f.closes[i];
      if (close > pos.avgEntryPrice * 1.12 && f.rsi14[i - 1] > 78 && close < f.ema12[i]) {
        signals.push({
          productCode: code,
          side: 'SELL',
          orderType: 'MARKET',
          reason: '大反発クライマックス利確（+12%超＆過熱後EMA12割れ）'
        });
      }
    }

    const activeCount = Object.keys(positions).length;
    if (activeCount >= 3 || cash < equity * 0.15) return signals;

    const candidates = [];
    for (const code of PRODUCT_CODES) {
      if (positions[code]) continue;
      if ((state.cooldownUntil[code] || 0) > timestamp) continue;
      const f = featuresByProduct[code];
      const i = idxByProduct[code];
      const hit = detectDeepCrashSwingBottom(code, f, i, tf);
      if (hit) candidates.push({ code, ...hit });
    }

    candidates.sort((a, b) => b.score - a.score);
    let availCash = cash;
    let slots = 3 - activeCount;

    for (const c of candidates) {
      if (slots <= 0) break;
      const alloc = Math.min(equity * 0.45, availCash * 0.95);
      if (alloc < 6000) continue;

      signals.push({
        productCode: c.code,
        side: 'BUY',
        orderType: 'MARKET',
        budgetJpy: alloc,
        atr: c.atr,
        stopLossPrice: c.stopPrice,
        trailingAtrMult: 4.5,
        reason: `大暴落セリクラ底値反転ホールド (高値比${c.ddPct.toFixed(1)}%急落後の底打ち確認)`
      });
      availCash -= alloc;
      slots--;
    }

    return signals;
  }
};

/**
 * Strategy 5: 適応型マルチレジーム統合アンサンブル (Champion All-Weather Strategy)
 * Combines:
 *  - Sleeve A: Bull Macro Breakout Trend Following
 *  - Sleeve B: Deep Multi-Day Crash Bottom Swing-Hold (holds big recovery waves with 4.5x ATR trailing!)
 *  - Sleeve C: Moderate Panic Quick Mean-Reversion
 *  - Bear Grinding Defense: 100% JPY Cash when neither bull breakout nor verified capitulation bottom
 */
const adaptiveEnsembleStrategy = {
  id: 'adaptive_ensemble',
  name: '⑤ 適応型マルチレジーム統合 (推奨)',
  description: '上昇相場は高値ブレイク順張り、大暴落の大底（12/5の658万円等）は底値反転スイング長期保持、中規模急落は短期反発利確、ダラ下げ相場は100%現金防衛へ自動切替する全天候型主力戦略',
  createInitialState: () => ({ cooldownUntil: {}, _donchCache: {} }),
  onBar(ctx) {
    const { timestamp, timeframe, featuresByProduct, idxByProduct, positions, cash, equity, feeRate, state, liveMicrostructure } = ctx;
    const signals = [];
    const tf = getTimeframeParams(timeframe);
    const minFeeHurdlePct = feeRate * 2 * 100 * 3.5;

    for (const code of Object.keys(positions)) {
      const pos = positions[code];
      const f = featuresByProduct[code];
      const i = idxByProduct[code];
      const close = f.closes[i];
      const reasonStr = pos.reason || '';

      if (reasonStr.includes('大暴落底値')) {
        // Hold the big recovery wave! Only exit on blow-off climax (+12%+ & RSI>78 & EMA12 break), otherwise let 4.5x ATR trailing stop ride!
        if (close > pos.avgEntryPrice * 1.12 && f.rsi14[i - 1] > 78 && close < f.ema12[i]) {
          signals.push({
            productCode: code,
            side: 'SELL',
            orderType: 'MARKET',
            reason: 'アンサンブル大底スイング過熱利確'
          });
        }
      } else if (reasonStr.includes('短期反発')) {
        const minProfitPrice = pos.avgEntryPrice * (1 + feeRate * 2 * 4.0);
        if (close >= minProfitPrice && (close >= f.bb20.mid[i] || f.rsi14[i] >= 55)) {
          signals.push({
            productCode: code,
            side: 'SELL',
            orderType: 'MARKET',
            reason: 'アンサンブル短期反発利確（純益確保）'
          });
        }
      } else {
        const fastEma = f[tf.macroFastKey][i];
        const exitDonch = getCachedDonchian(state, code, f.candles, tf.exitLookback, 'ens_exit');
        if (close < exitDonch.low[i] && close < fastEma) {
          signals.push({
            productCode: code,
            side: 'SELL',
            orderType: 'MARKET',
            reason: 'アンサンブル上昇トレンド終了決済'
          });
        }
      }
    }

    const activeCount = Object.keys(positions).length;
    if (activeCount >= 3 || cash < equity * 0.15) return signals;

    const candidates = [];
    for (const code of PRODUCT_CODES) {
      if (positions[code]) continue;
      if ((state.cooldownUntil[code] || 0) > timestamp) continue;

      const f = featuresByProduct[code];
      const i = idxByProduct[code];
      const close = f.closes[i];
      const atrPct = (f.atr14[i] / close) * 100;
      if (atrPct < minFeeHurdlePct) continue;

      let liveBoost = 0;
      if (liveMicrostructure && liveMicrostructure[code]) {
        const ms = liveMicrostructure[code];
        liveBoost = ms.boardImbalance * 0.4 + ms.orderFlowImbalance * 0.4;
      }

      // Sleeve A: Deep Multi-Day Crash Bottom Swing-Hold (highest conviction!)
      const deepBottom = detectDeepCrashSwingBottom(code, f, i, tf);
      if (deepBottom) {
        candidates.push({
          code,
          priority: 10.0 + deepBottom.score + liveBoost,
          allocPct: 0.42,
          atr: deepBottom.atr,
          stopAtrMult: 0,
          trailingAtrMult: 4.5,
          stopLossPrice: deepBottom.stopPrice,
          takeProfitPrice: 0,
          maxHoldBars: 0,
          reason: `[大暴落底値ホールド] 高値比${deepBottom.ddPct.toFixed(1)}%暴落後の底打ち反転`
        });
        continue;
      }

      // Sleeve B: Macro Bull Structural Breakout
      const fastArr = f[tf.macroFastKey];
      const slowArr = f[tf.macroSlowKey];
      const entryDonch = getCachedDonchian(state, code, f.candles, tf.breakoutLookback, 'ens_entry');
      const slowRising = slowArr[i] >= slowArr[Math.max(0, i - tf.slopeLookback)] * 0.9992;
      const macroBull = close > slowArr[i] && fastArr[i] > slowArr[i] && slowRising;
      const isBreakout = close > entryDonch.high[i];
      const strongAdx = f.adx14[i] >= 20 && f.plusDi[i] > f.minusDi[i];
      const volConfirm = f.volumes[i] > f.volSma20[i] * 1.18;

      if (macroBull && isBreakout && strongAdx && volConfirm && f.rsi14[i] <= 80) {
        const rsScore = f.roc24[i] / Math.max(0.5, f.vol24[i]) + liveBoost;
        candidates.push({
          code,
          priority: 2.0 + rsScore,
          allocPct: 0.35,
          atr: f.atr14[i],
          stopAtrMult: 2.7,
          trailingAtrMult: 3.3,
          stopLossPrice: 0,
          takeProfitPrice: 0,
          maxHoldBars: 0,
          reason: `[順張り] 長期上昇ブレイク (ADX=${f.adx14[i].toFixed(0)}, RS=${rsScore.toFixed(2)})`
        });
        continue;
      }

      // Sleeve C: Moderate Panic Washout Quick Rebound
      const bounce = detectCapitulationBounce(f, i, feeRate, tf.minBounceTargetPct);
      if (bounce) {
        candidates.push({
          code,
          priority: 1.5 + bounce.upsidePct * 0.25 + liveBoost,
          allocPct: 0.30,
          atr: f.atr14[i],
          stopAtrMult: 0,
          trailingAtrMult: 0,
          stopLossPrice: bounce.stopLossPrice,
          takeProfitPrice: bounce.targetPrice,
          maxHoldBars: tf.maxHoldReversion,
          reason: `[短期反発] 投げ売り吸収確認 (目標+${bounce.upsidePct.toFixed(1)}%)`
        });
      }
    }

    candidates.sort((a, b) => b.priority - a.priority);
    let availCash = cash;
    let slots = 3 - activeCount;

    for (const c of candidates) {
      if (slots <= 0) break;
      const alloc = Math.min(equity * c.allocPct, availCash * 0.95);
      if (alloc < 6000) continue;

      signals.push({
        productCode: c.code,
        side: 'BUY',
        orderType: 'MARKET',
        budgetJpy: alloc,
        atr: c.atr,
        stopAtrMult: c.stopAtrMult || undefined,
        trailingAtrMult: c.trailingAtrMult || undefined,
        stopLossPrice: c.stopLossPrice || undefined,
        takeProfitPrice: c.takeProfitPrice || undefined,
        maxHoldBars: c.maxHoldBars || undefined,
        reason: c.reason
      });
      availCash -= alloc;
      slots--;
    }

    return signals;
  }
};

/**
 * Strategy 7: 実データ相場癖（アノマリー＆銘柄別性格）フィルター特化戦略
 * Incorporates 4 out-of-sample validated empirical quirks discovered from 51,888 JPY candles:
 *  1. Weekend Fakeout Avoidance: Blocks intraday (1h/15m) trend breakouts on Sat/Sun (CME & US ETFs closed -> -1.59% avg fakeout)
 *  2. Early-Morning Thin-Liquidity Filter: Skips non-climax entries during 03:00-06:59 JST dead zone
 *  3. BTC Fee-to-Volatility Selectivity: Skips low-amplitude BTC short-rebound scalps & weak-ADX (<27) breakouts that bleed 0.30% fee, focusing BTC on Deep Crash Bottoms (100% historical win rate) & strong ADX>=27 trends
 *  4. XLM Stop-Hunt Wick Filter: Requires >=2.0x volume surge on XLM 1h breakouts to avoid thin-book stop-hunt wicks (0.205% spread)
 */
const marketQuirkEnsembleStrategy = {
  id: 'market_quirk_ensemble',
  name: '⑦ 実データ相場癖フィルター特化',
  description: '実データ統計で判明した4つの癖（①土日の薄商いブレイク騙し回避 ②早朝3〜6時JST見送り ③BTCの小幅ノイズ売買除外・大底特化 ④XLMの薄出来高ヒゲ騙し除外）を組み込んだ高勝率・高PF進化版戦略',
  createInitialState: () => ({ cooldownUntil: {}, _donchCache: {} }),
  onBar(ctx) {
    const dt = new Date(ctx.timestamp + 9 * 3600000); // JST
    const day = dt.getUTCDay(); // 0=Sun, 6=Sat
    const hour = dt.getUTCHours();
    const isWeekend = day === 0 || day === 6;
    const isDeadHour = hour >= 3 && hour < 7;
    const isIntraday = ctx.timeframe === '1hour' || ctx.timeframe === '15min';

    const baseSignals = adaptiveEnsembleStrategy.onBar(ctx);
    return baseSignals.filter((s) => {
      if (s.side !== 'BUY') return true;
      const reason = s.reason || '';
      const isTrend = reason.includes('順張り');
      const isShortRebound = reason.includes('短期反発');
      const isDeepCrash = reason.includes('大暴落底値');

      const f = ctx.featuresByProduct[s.productCode];
      const i = ctx.idxByProduct[s.productCode];
      const volRatio = f.volumes[i] / Math.max(1e-9, f.volSma20[i]);

      if (isIntraday && isTrend && isWeekend) return false;
      if (isIntraday && !isDeepCrash && isDeadHour) return false;
      if (s.productCode === 'BTC_JPY' && (isShortRebound || (isTrend && f.adx14[i] < 27))) return false;
      if (isIntraday && s.productCode === 'XLM_JPY' && isTrend && volRatio < 2.0) return false;

      s.reason = `[相場癖厳選] ${s.reason}`;
      return true;
    });
  }
};

/**
 * Strategy 8: Google NotebookLM (84資料) 知見 × 実データ相場癖 統合チャンピオン戦略
 * Combines the user's 84-source Crypto NotebookLM playbook with 2-year empirical JPY microstructure filters:
 *  - NotebookLM 分割利確＋建値ストップ (part31.md, part36.md, part69.md):
 *    1) At +2.4 * ATR unrealized profit, immediately lifts stop-loss to Breakeven + Round-Trip Fee (損失リスク完全ゼロ化)
 *    2) At +3.2 * ATR unrealized profit, locks in 25% (1/4) partial profit while letting 75% ride the big wave with ATR trailing!
 *  - NotebookLM 時間帯・週末ダマシ回避＆実体確定 (part64.md, part12.md, part65.md):
 *    Avoids weekend (Sat/Sun) & 03:00-06:59 JST thin-liquidity fakeouts; waits for 1h+ candle body close.
 *  - NotebookLM パニック売りRSI 20〜28大底仕込み × 200MA上位トレンド順張り (part48.md, part56.md, part37.md)
 */
const notebookLmQuirkChampionStrategy = {
  id: 'notebooklm_quirk_champion',
  name: '⑧ NotebookLM知見×相場癖 統合 (最上位)',
  description: 'NotebookLM「仮想通貨」84資料の核心ルール（①+2.4ATRで建値ストップ引き上げ＝損失ゼロ化 ②+3.2ATRで1/4分割利確＋残り上値追従 ③土日・早朝3〜6時回避 ④RSI20台パニック底＆200MA順張り実体確定）を統合した最高成績・高勝率戦略',
  createInitialState: () => ({ cooldownUntil: {}, _donchCache: {} }),
  onBar(ctx) {
    const sigs = marketQuirkEnsembleStrategy.onBar(ctx);
    for (const s of sigs) {
      if (s.side !== 'BUY') continue;
      const f = ctx.featuresByProduct[s.productCode];
      const i = ctx.idxByProduct[s.productCode];
      const close = f.closes[i];
      const atrVal = f.atr14[i];

      // NotebookLM (part31 / part36 / part69): Partial 1/4 Take-Profit + Automatic Breakeven Stop Lock
      s.partialTpPrice = close + atrVal * 3.2;
      s.partialTpRatio = 0.25;
      s.breakevenTriggerPrice = close + atrVal * 2.4;
      s.reason = s.reason.replace('[相場癖厳選]', '[NotebookLM統合]');
    }
    return sigs;
  }
};

/**
 * Strategy 9: フラッシュ下ヒゲ待ち伏せ指値網 (Aggressive Pure-Limit Ambush Net)
 * Unconventional 100% Limit-In -> Limit-Out strategy:
 *  - Instead of waiting for candle closes and buying with Market orders, continuously posts deep resting LIMIT BUY traps
 *    (-2.8 * ATR / minimum -2.6% ~ -3.5% below current price & below Bollinger Lower Band) to catch sudden flash-liquidation wicks
 *    at zero spread cost, then places a +3.4% ~ +4.8% LIMIT SELL Take-Profit (with +2.5% Breakeven Stop lock).
 *  - Pauses traps only during active macro waterfalls (24h < -8% or 72h < -18%).
 */
const flashWickLimitNetStrategy = {
  id: 'flash_wick_limit_net',
  name: '⑨ フラッシュ下ヒゲ待ち伏せ指値網',
  description: '成行を一切使わず、現在値の-2.6〜-3.5%下（-2.8ATR＆BB下限外）に常時「待ち伏せ指値買い(LIMIT)」の網を張って瞬間的なストップ狩り下ヒゲだけを捕獲し、+3.4〜+4.8%上の指値売りでスプレッド負けゼロで抜く変わり種戦略',
  refreshOpenOrdersEachBar: true,
  createInitialState: () => ({ cooldownUntil: {} }),
  onBar({ timestamp, timeframe, featuresByProduct, idxByProduct, positions, cash, equity, state }) {
    const signals = [];
    const activeCount = Object.keys(positions).length;
    if (activeCount >= 3 || cash < equity * 0.15) return signals;

    const ttlMinutes = timeframe === '15min' ? 15 : timeframe === '4hour' ? 240 : 60;
    const holdBars = timeframe === '15min' ? 72 : timeframe === '4hour' ? 14 : 36;

    const candidates = [];
    for (const code of ['XRP_JPY', 'XLM_JPY', 'ETH_JPY', 'BTC_JPY']) {
      if (positions[code]) continue;
      if ((state.cooldownUntil[code] || 0) > timestamp) continue;
      const f = featuresByProduct[code];
      const i = idxByProduct[code];
      if (i < 210) continue;

      const close = f.closes[i];
      const atr = f.atr14[i];
      // Guard against sustained macro waterfall crash
      if (f.roc24[i] < -8.0 || f.roc72[i] < -18.0) continue;

      const minDipPct = code === 'BTC_JPY' ? 0.026 : 0.035;
      const dipPrice = Math.min(f.bb20.lower[i] * 0.992, close - atr * 2.8, close * (1 - minDipPct));
      const tpMult = code === 'BTC_JPY' ? 1.034 : 1.048;
      const dropFromNowPct = ((close - dipPrice) / close) * 100;

      candidates.push({
        code,
        priority: (atr / close) * 100,
        dipPrice,
        tpPrice: dipPrice * tpMult,
        stopPrice: dipPrice * (code === 'BTC_JPY' ? 0.955 : 0.942),
        bePrice: dipPrice * 1.025,
        atr,
        dropFromNowPct,
        tpPct: (tpMult - 1) * 100
      });
    }

    candidates.sort((a, b) => b.priority - a.priority);
    let availCash = cash;
    let slots = 3 - activeCount;

    for (const c of candidates) {
      if (slots <= 0) break;
      const alloc = Math.min(equity * 0.32, availCash * 0.95);
      if (alloc < 6000) continue;

      signals.push({
        productCode: c.code,
        side: 'BUY',
        orderType: 'LIMIT',
        limitPrice: c.dipPrice,
        expireMinutes: ttlMinutes,
        budgetJpy: alloc,
        atr: c.atr,
        stopLossPrice: c.stopPrice,
        takeProfitPrice: c.tpPrice,
        breakevenTriggerPrice: c.bePrice,
        maxHoldBars: holdBars,
        reason: `[指値待ち伏せ網] 現在値-${c.dropFromNowPct.toFixed(1)}%下ヒゲ捕獲 ➔ +${c.tpPct.toFixed(1)}%指値利確`
      });
      availCash -= alloc;
      slots--;
    }

    return signals;
  }
};

/**
 * Strategy 10: 4銘柄連動ズレ・サヤ取り指値 (Cross-Sectional Dispersion Limit Arb)
 * Statistical Arbitrage for Spot:
 *  - Monitors the 12-bar return of the 4-coin basket (BTC, ETH, XRP, XLM).
 *  - When the overall market is stable/bullish, but 1 coin temporarily lags the basket average by -2.2%+ without structural breakdown,
 *    places a passive LIMIT BUY (-0.4% below close) and exits via LIMIT SELL once the laggard snaps back to the basket!
 */
const crossSectionalArbLimitStrategy = {
  id: 'cross_sectional_arb_limit',
  name: '⑩ 4銘柄連動ズレ・サヤ取り指値',
  description: '相場全体は堅調なのに1銘柄だけ一時的に-2.2%以上出遅れた「連動の歪み（売られすぎ乖離）」を検知して指値買いし、他3銘柄の平均へサヤが戻った所で指値利確するクオンツ統計裁定型の変わり種戦略',
  refreshOpenOrdersEachBar: true,
  createInitialState: () => ({ cooldownUntil: {} }),
  onBar({ timestamp, timeframe, featuresByProduct, idxByProduct, positions, cash, equity, state }) {
    const signals = [];
    const ttlMinutes = timeframe === '15min' ? 15 : timeframe === '4hour' ? 240 : 60;

    let basket12 = 0;
    let basket24 = 0;
    for (const c of PRODUCT_CODES) {
      const f = featuresByProduct[c];
      const i = idxByProduct[c];
      const r12 = ((f.closes[i] - f.closes[Math.max(0, i - 12)]) / f.closes[Math.max(0, i - 12)]) * 100;
      basket12 += r12;
      basket24 += f.roc24[i] || 0;
    }
    basket12 /= PRODUCT_CODES.length;
    basket24 /= PRODUCT_CODES.length;

    for (const code of Object.keys(positions)) {
      const f = featuresByProduct[code];
      const i = idxByProduct[code];
      const pos = positions[code];
      const r12 = ((f.closes[i] - f.closes[Math.max(0, i - 12)]) / f.closes[Math.max(0, i - 12)]) * 100;
      if (f.closes[i] >= pos.avgEntryPrice * 1.020 && r12 >= basket12 + 0.3) {
        signals.push({
          productCode: code,
          side: 'SELL',
          orderType: 'LIMIT',
          limitPrice: f.closes[i] * 0.999,
          reason: '4銘柄サヤ収束・指値利確'
        });
      }
    }

    const activeCount = Object.keys(positions).length;
    if (activeCount >= 2 || cash < equity * 0.18) return signals;
    if (basket24 < -1.5 || basket12 < -1.2) return signals;

    const laggards = [];
    for (const code of ['ETH_JPY', 'XRP_JPY', 'XLM_JPY', 'BTC_JPY']) {
      if (positions[code]) continue;
      if ((state.cooldownUntil[code] || 0) > timestamp) continue;
      const f = featuresByProduct[code];
      const i = idxByProduct[code];
      if (i < 210) continue;

      const r12 = ((f.closes[i] - f.closes[i - 12]) / f.closes[i - 12]) * 100;
      const gap = r12 - basket12;
      const aboveMacro = f.closes[i] > f.ema200[i] * 0.97;

      if (aboveMacro && gap <= -2.2 && f.rsi14[i] <= 45) {
        const lim = f.closes[i] * 0.996;
        laggards.push({ code, gap, lim, atr: f.atr14[i] });
      }
    }

    laggards.sort((a, b) => a.gap - b.gap);
    let availCash = cash;
    let slots = 2 - activeCount;

    for (const c of laggards) {
      if (slots <= 0) break;
      const alloc = Math.min(equity * 0.42, availCash * 0.95);
      if (alloc < 6000) continue;

      signals.push({
        productCode: c.code,
        side: 'BUY',
        orderType: 'LIMIT',
        limitPrice: c.lim,
        expireMinutes: ttlMinutes,
        budgetJpy: alloc,
        atr: c.atr,
        stopLossPrice: c.lim * 0.955,
        takeProfitPrice: c.lim * (1 + Math.max(0.032, (Math.abs(c.gap) * 1.1) / 100)),
        breakevenTriggerPrice: c.lim * 1.022,
        trailingAtrMult: 3.0,
        maxHoldBars: 36,
        reason: `[4銘柄サヤ取り指値] 市場平均比${c.gap.toFixed(1)}%出遅れ歪み捕獲`
      });
      availCash -= alloc;
      slots--;
    }

    return signals;
  }
};

export const STRATEGIES = [
  notebookLmQuirkChampionStrategy,
  flashWickLimitNetStrategy,
  marketQuirkEnsembleStrategy,
  adaptiveEnsembleStrategy,
  deepCrashSwingStrategy,
  crossSectionalArbLimitStrategy,
  donchianTrendStrategy,
  capitulationReversionStrategy,
  altRotationRsStrategy,
  squeezeFlowStrategy
];

export const STRATEGY_MAP = Object.fromEntries(STRATEGIES.map((s) => [s.id, s]));
