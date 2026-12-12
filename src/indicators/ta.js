/**
 * Zero-lookahead Technical & Quantitative Indicator Library
 */

export function sma(values, period) {
  const n = values.length;
  const out = new Array(n).fill(NaN);
  if (n < period || period <= 0) return out;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

export function ema(values, period) {
  const n = values.length;
  const out = new Array(n).fill(NaN);
  if (n === 0 || period <= 0) return out;
  const k = 2 / (period + 1);
  let prev = values[0];
  out[0] = prev;
  for (let i = 1; i < n; i++) {
    prev = values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

export function rsi(values, period = 14) {
  const n = values.length;
  const out = new Array(n).fill(NaN);
  if (n <= period) return out;

  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    const diff = values[i] - values[i - 1];
    if (diff > 0) avgGain += diff;
    else avgLoss -= diff;
  }
  avgGain /= period;
  avgLoss /= period;
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);

  for (let i = period + 1; i < n; i++) {
    const diff = values[i] - values[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

export function atr(candles, period = 14) {
  const n = candles.length;
  const out = new Array(n).fill(NaN);
  if (n <= period) return out;

  const tr = new Array(n).fill(0);
  tr[0] = candles[0].high - candles[0].low;
  for (let i = 1; i < n; i++) {
    const h = candles[i].high;
    const l = candles[i].low;
    const pc = candles[i - 1].close;
    tr[i] = Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
  }

  let sum = 0;
  for (let i = 0; i < period; i++) sum += tr[i];
  let prev = sum / period;
  out[period - 1] = prev;

  for (let i = period; i < n; i++) {
    prev = (prev * (period - 1) + tr[i]) / period;
    out[i] = prev;
  }
  return out;
}

export function adx(candles, period = 14) {
  const n = candles.length;
  const adxArr = new Array(n).fill(NaN);
  const plusDiArr = new Array(n).fill(NaN);
  const minusDiArr = new Array(n).fill(NaN);
  if (n <= period * 2) return { adx: adxArr, plusDi: plusDiArr, minusDi: minusDiArr };

  let trSmooth = 0;
  let plusDmSmooth = 0;
  let minusDmSmooth = 0;
  const dxList = new Array(n).fill(0);

  for (let i = 1; i < n; i++) {
    const upMove = candles[i].high - candles[i - 1].high;
    const downMove = candles[i - 1].low - candles[i].low;
    const plusDm = upMove > downMove && upMove > 0 ? upMove : 0;
    const minusDm = downMove > upMove && downMove > 0 ? downMove : 0;
    const tr = Math.max(
      candles[i].high - candles[i].low,
      Math.abs(candles[i].high - candles[i - 1].close),
      Math.abs(candles[i].low - candles[i - 1].close)
    );

    if (i <= period) {
      trSmooth += tr;
      plusDmSmooth += plusDm;
      minusDmSmooth += minusDm;
      if (i === period) {
        const pDi = trSmooth > 0 ? (100 * plusDmSmooth) / trSmooth : 0;
        const mDi = trSmooth > 0 ? (100 * minusDmSmooth) / trSmooth : 0;
        plusDiArr[i] = pDi;
        minusDiArr[i] = mDi;
        dxList[i] = pDi + mDi > 0 ? (100 * Math.abs(pDi - mDi)) / (pDi + mDi) : 0;
      }
    } else {
      trSmooth = trSmooth - trSmooth / period + tr;
      plusDmSmooth = plusDmSmooth - plusDmSmooth / period + plusDm;
      minusDmSmooth = minusDmSmooth - minusDmSmooth / period + minusDm;
      const pDi = trSmooth > 0 ? (100 * plusDmSmooth) / trSmooth : 0;
      const mDi = trSmooth > 0 ? (100 * minusDmSmooth) / trSmooth : 0;
      plusDiArr[i] = pDi;
      minusDiArr[i] = mDi;
      dxList[i] = pDi + mDi > 0 ? (100 * Math.abs(pDi - mDi)) / (pDi + mDi) : 0;
    }
  }

  let dxSum = 0;
  for (let i = period; i < period * 2; i++) dxSum += dxList[i];
  let adxPrev = dxSum / period;
  adxArr[period * 2 - 1] = adxPrev;

  for (let i = period * 2; i < n; i++) {
    adxPrev = (adxPrev * (period - 1) + dxList[i]) / period;
    adxArr[i] = adxPrev;
  }

  return { adx: adxArr, plusDi: plusDiArr, minusDi: minusDiArr };
}

export function bollinger(values, period = 20, mult = 2.0) {
  const n = values.length;
  const mid = sma(values, period);
  const upper = new Array(n).fill(NaN);
  const lower = new Array(n).fill(NaN);
  const zScore = new Array(n).fill(NaN);
  const bandwidth = new Array(n).fill(NaN);

  for (let i = period - 1; i < n; i++) {
    const m = mid[i];
    let variance = 0;
    for (let j = i - period + 1; j <= i; j++) {
      const d = values[j] - m;
      variance += d * d;
    }
    const std = Math.sqrt(variance / period);
    upper[i] = m + mult * std;
    lower[i] = m - mult * std;
    zScore[i] = std > 0 ? (values[i] - m) / std : 0;
    bandwidth[i] = m > 0 ? ((upper[i] - lower[i]) / m) * 100 : 0;
  }
  return { mid, upper, lower, zScore, bandwidth };
}

/**
 * Prior N-bar Donchian High/Low (excludes current bar i by default so breakout checks never self-include!)
 */
export function donchianPrior(candles, period = 20) {
  const n = candles.length;
  const high = new Array(n).fill(NaN);
  const low = new Array(n).fill(NaN);
  for (let i = period; i < n; i++) {
    let maxH = -Infinity;
    let minL = Infinity;
    for (let j = i - period; j < i; j++) {
      if (candles[j].high > maxH) maxH = candles[j].high;
      if (candles[j].low < minL) minL = candles[j].low;
    }
    high[i] = maxH;
    low[i] = minL;
  }
  return { high, low };
}

export function roc(values, period = 12) {
  const n = values.length;
  const out = new Array(n).fill(NaN);
  for (let i = period; i < n; i++) {
    const prev = values[i - period];
    out[i] = prev > 0 ? ((values[i] - prev) / prev) * 100 : 0;
  }
  return out;
}

export function realizedVolatilityPct(values, period = 24) {
  const n = values.length;
  const out = new Array(n).fill(NaN);
  if (n <= period) return out;
  const rets = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    rets[i] = values[i - 1] > 0 ? (values[i] - values[i - 1]) / values[i - 1] : 0;
  }
  for (let i = period; i < n; i++) {
    let mean = 0;
    for (let j = i - period + 1; j <= i; j++) mean += rets[j];
    mean /= period;
    let v = 0;
    for (let j = i - period + 1; j <= i; j++) {
      const d = rets[j] - mean;
      v += d * d;
    }
    out[i] = Math.sqrt(v / period) * 100;
  }
  return out;
}

/**
 * Precompute a rich indicator feature table per productCode for fast O(1) per-bar lookup
 */
export function precomputeMarketFeatures(candles) {
  const closes = candles.map((c) => c.close);
  const volumes = candles.map((c) => c.volume);

  const ema12 = ema(closes, 12);
  const ema14 = ema(closes, 14);
  const ema21 = ema(closes, 21);
  const ema24 = ema(closes, 24);
  const ema26 = ema(closes, 26);
  const ema35 = ema(closes, 35);
  const ema50 = ema(closes, 50);
  const ema100 = ema(closes, 100);
  const ema200 = ema(closes, 200);
  const sma24 = sma(closes, 24);
  const sma200 = sma(closes, 200);

  const macdLine = closes.map((_, idx) => ema12[idx] - ema26[idx]);
  const macdSignal = ema(macdLine, 9);
  const macdHist = macdLine.map((v, idx) => v - macdSignal[idx]);

  const rsi14 = rsi(closes, 14);
  const rsi6 = rsi(closes, 6);
  const atr14 = atr(candles, 14);
  const { adx: adx14, plusDi, minusDi } = adx(candles, 14);
  const bb20 = bollinger(closes, 20, 2.0);
  const bb25 = bollinger(closes, 24, 2.3);
  const donch20 = donchianPrior(candles, 20);
  const donch36 = donchianPrior(candles, 36);
  const donch48 = donchianPrior(candles, 48);
  const donchExit12 = donchianPrior(candles, 12);
  const roc6 = roc(closes, 6);
  const roc24 = roc(closes, 24);
  const roc72 = roc(closes, 72);
  const vol24 = realizedVolatilityPct(closes, 24);
  const volSma20 = sma(volumes, 20);

  return {
    candles,
    closes,
    volumes,
    ema12,
    ema14,
    ema21,
    ema24,
    ema26,
    ema35,
    ema50,
    ema100,
    ema200,
    sma24,
    sma200,
    macdLine,
    macdSignal,
    macdHist,
    rsi14,
    rsi6,
    atr14,
    adx14,
    plusDi,
    minusDi,
    bb20,
    bb25,
    donch20,
    donch36,
    donch48,
    donchExit12,
    roc6,
    roc24,
    roc72,
    vol24,
    volSma20
  };
}
