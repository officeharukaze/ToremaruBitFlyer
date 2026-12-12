import { MARKETS, PRODUCT_CODES, floorSize, roundPrice } from '../config/markets.js';
import { precomputeMarketFeatures } from '../indicators/ta.js';

/**
 * Run a realistic, zero-lookahead multi-coin Spot portfolio backtest on bitFlyer markets.
 * Supports either `days` lookback OR explicit `startTs` / `endTs` timestamps.
 */
export function runPortfolioBacktest({
  strategy,
  candlesByProduct,
  timeframe = '1hour',
  days = 180,
  startTs = null,
  endTs = null,
  initialCapital = 300000,
  feeRate = 0.0015,
  takerSlippageBps = 2.0,
  returnFinalState = false
}) {
  const effectiveEndTs = endTs && Number.isFinite(endTs) ? endTs : Date.now();
  const cutoffTs = startTs && Number.isFinite(startTs)
    ? startTs
    : effectiveEndTs - days * 86400 * 1000;

  const featuresByProduct = {};
  const tsIndexMapByProduct = {};
  const allEvalTimestampsSet = new Set();

  for (const code of PRODUCT_CODES) {
    const raw = candlesByProduct[code] || [];
    featuresByProduct[code] = precomputeMarketFeatures(raw);
    const idxMap = new Map();
    for (let i = 0; i < raw.length; i++) {
      const t = raw[i].timestamp;
      idxMap.set(t, i);
      if (t >= cutoffTs && t <= effectiveEndTs && i >= 205) {
        allEvalTimestampsSet.add(t);
      }
    }
    tsIndexMapByProduct[code] = idxMap;
  }

  const timeline = Array.from(allEvalTimestampsSet).sort((a, b) => a - b);
  if (timeline.length < 3) {
    throw new Error(`指定された開始日時〜終了日時のローソク足データが不足しています (${timeframe})`);
  }

  const actualDays = Math.max(1, Math.round((timeline[timeline.length - 1] - timeline[0]) / 86400000));

  // Compute Equal-Weight Buy & Hold 4-coin Benchmark (including entry/exit fee)
  const benchmarkStartPrices = {};
  const benchmarkEndPrices = {};
  for (const code of PRODUCT_CODES) {
    const map = tsIndexMapByProduct[code];
    const candles = featuresByProduct[code].candles;
    let firstIdx = map.get(timeline[0]);
    if (firstIdx == null) firstIdx = candles.findIndex((c) => c.timestamp >= timeline[0]);
    let lastIdx = map.get(timeline[timeline.length - 1]);
    if (lastIdx == null) lastIdx = candles.length - 1;
    benchmarkStartPrices[code] = candles[Math.max(0, firstIdx)]?.close || 1;
    benchmarkEndPrices[code] = candles[Math.max(0, lastIdx)]?.close || benchmarkStartPrices[code];
  }

  let cash = initialCapital;
  const positions = {};
  const pendingSignals = [];
  const trades = [];      // Closed round-trip summary trades
  const ledgerEvents = []; // Individual BUY and SELL execution events for SQLite replay seeding
  const perCoinStats = {};
  for (const code of PRODUCT_CODES) {
    perCoinStats[code] = { trades: 0, wins: 0, netPnlJpy: 0, feesJpy: 0 };
  }

  let peakEquity = initialCapital;
  let maxDrawdownPct = 0;
  let totalFeesJpy = 0;
  const equitySeries = [];
  const barReturns = [];
  let prevEquity = initialCapital;

  const strategyState = strategy.createInitialState ? strategy.createInitialState() : {};

  for (let step = 0; step < timeline.length; step++) {
    const ts = timeline[step];

    // 1. Execute queued signals from previous bar close on CURRENT bar open/range
    if (pendingSignals.length > 0) {
      pendingSignals.sort((a, b) => (a.side === 'SELL' ? -1 : 1) - (b.side === 'SELL' ? -1 : 1));

      for (const sig of pendingSignals) {
        const code = sig.productCode;
        const idx = tsIndexMapByProduct[code].get(ts);
        if (idx == null) continue;
        const bar = featuresByProduct[code].candles[idx];
        const mkt = MARKETS[code];
        const halfSpread = (mkt.defaultSpreadPct / 100) * 0.5;
        const slip = takerSlippageBps / 10000;

        if (sig.side === 'SELL') {
          const pos = positions[code];
          if (!pos) continue;
          let fillPrice = null;
          if (sig.orderType === 'LIMIT' && sig.limitPrice > 0) {
            if (bar.high > sig.limitPrice) {
              fillPrice = roundPrice(code, Math.max(sig.limitPrice, bar.open));
            }
          } else {
            fillPrice = roundPrice(code, bar.open * (1 - halfSpread - slip));
          }
          if (fillPrice && fillPrice > 0) {
            closePosition(code, pos, fillPrice, sig.orderType || 'MARKET', sig.reason || 'シグナル決済', ts);
          }
        } else if (sig.side === 'BUY') {
          if (positions[code]) continue;
          let fillPrice = null;
          if (sig.orderType === 'LIMIT' && sig.limitPrice > 0) {
            if (bar.low < sig.limitPrice) {
              fillPrice = roundPrice(code, Math.min(sig.limitPrice, bar.open));
            }
          } else {
            fillPrice = roundPrice(code, bar.open * (1 + halfSpread + slip));
          }

          if (fillPrice && fillPrice > 0) {
            const targetBudget = Math.min(sig.budgetJpy, cash * 0.998);
            const rawSize = targetBudget / (fillPrice * (1 + feeRate));
            const size = floorSize(code, rawSize);
            const notional = size * fillPrice;
            const fee = notional * feeRate;

            if (size >= mkt.minSize && notional >= 4500 && notional + fee <= cash) {
              cash -= notional + fee;
              totalFeesJpy += fee;
              perCoinStats[code].feesJpy += fee;

              const atrVal = sig.atr || fillPrice * 0.025;
              const stopDist = sig.stopLossPrice
                ? Math.max(fillPrice - sig.stopLossPrice, fillPrice * 0.008)
                : atrVal * (sig.stopAtrMult || 2.2);

              positions[code] = {
                productCode: code,
                size,
                avgEntryPrice: fillPrice,
                investedJpy: notional,
                entryFeeJpy: fee,
                highestPrice: Math.max(fillPrice, bar.high),
                stopLoss: roundPrice(code, fillPrice - stopDist),
                takeProfit: sig.takeProfitPrice ? roundPrice(code, sig.takeProfitPrice) : 0,
                partialTpPrice: sig.partialTpPrice ? roundPrice(code, sig.partialTpPrice) : 0,
                partialTpRatio: sig.partialTpRatio || 0,
                partialDone: false,
                breakevenTriggerPrice: sig.breakevenTriggerPrice ? roundPrice(code, sig.breakevenTriggerPrice) : 0,
                trailingAtrMult: sig.trailingAtrMult || 0,
                maxHoldBars: sig.maxHoldBars || 0,
                openedAt: ts,
                barsHeld: 0,
                reason: sig.reason || 'エントリー'
              };

              if (returnFinalState) {
                ledgerEvents.push({
                  side: 'BUY',
                  productCode: code,
                  orderType: sig.orderType || 'MARKET',
                  price: fillPrice,
                  size,
                  notionalJpy: notional,
                  feeJpy: fee,
                  grossPnlJpy: 0,
                  netPnlJpy: -fee,
                  netReturnPct: 0,
                  holdMinutes: 0,
                  reason: sig.reason || 'エントリー',
                  executedAt: ts
                });
              }
            }
          }
        }
      }
      pendingSignals.length = 0;
    }

    // 2. Intra-bar protective Stop-Loss, Take-Profit, and Trailing Stop evaluation
    for (const code of Object.keys(positions)) {
      const pos = positions[code];
      const idx = tsIndexMapByProduct[code].get(ts);
      if (idx == null) continue;
      const feat = featuresByProduct[code];
      const bar = feat.candles[idx];
      const mkt = MARKETS[code];
      const halfSpread = (mkt.defaultSpreadPct / 100) * 0.5;
      const slip = takerSlippageBps / 10000;

      pos.barsHeld += 1;

      if (pos.stopLoss > 0 && bar.low <= pos.stopLoss) {
        const rawStopFill = Math.min(bar.open, pos.stopLoss) * (1 - halfSpread - slip);
        closePosition(code, pos, roundPrice(code, rawStopFill), 'STOP_MARKET', 'ストップロス / トレーリング決済', ts);
        continue;
      }

      if (pos.takeProfit > 0 && bar.high >= pos.takeProfit) {
        const tpFill = Math.max(bar.open, pos.takeProfit);
        closePosition(code, pos, roundPrice(code, tpFill), 'LIMIT', '利確ターゲット到達', ts);
        continue;
      }

      // Partial Take-Profit + Automatic Breakeven Stop (NotebookLM 分割利確＋建値ストップ)
      if (!pos.partialDone && pos.partialTpPrice > 0 && pos.partialTpRatio > 0 && bar.high >= pos.partialTpPrice) {
        const partFill = roundPrice(code, Math.max(bar.open, pos.partialTpPrice));
        const partSize = floorSize(code, pos.size * pos.partialTpRatio);
        const remSize = floorSize(code, pos.size - partSize);
        if (partSize >= mkt.minSize && remSize >= mkt.minSize) {
          const ratio = partSize / pos.size;
          const partNotional = partSize * partFill;
          const partExitFee = partNotional * feeRate;
          const partInvested = pos.investedJpy * ratio;
          const partEntryFee = pos.entryFeeJpy * ratio;
          const grossPnl = partNotional - partInvested;
          const netPnl = grossPnl - partEntryFee - partExitFee;
          const netRetPct = partInvested > 0 ? (netPnl / partInvested) * 100 : 0;

          cash += partNotional - partExitFee;
          totalFeesJpy += partExitFee;
          perCoinStats[code].trades += 1;
          if (netPnl > 0) perCoinStats[code].wins += 1;
          perCoinStats[code].netPnlJpy += netPnl;
          perCoinStats[code].feesJpy += partExitFee;

          trades.push({
            productCode: code,
            side: 'SELL',
            orderType: 'LIMIT_PARTIAL',
            entryPrice: pos.avgEntryPrice,
            exitPrice: partFill,
            size: partSize,
            grossPnlJpy: Math.round(grossPnl),
            feesJpy: Math.round(partEntryFee + partExitFee),
            netPnlJpy: Math.round(netPnl),
            netReturnPct: Number(netRetPct.toFixed(2)),
            holdHours: Number(((ts - pos.openedAt) / 3600000).toFixed(1)),
            entryReason: pos.reason,
            exitReason: '分割利確（半分利確＋建値ストップ移行）',
            openedAt: pos.openedAt,
            closedAt: ts
          });

          if (returnFinalState) {
            ledgerEvents.push({
              side: 'SELL',
              productCode: code,
              orderType: 'LIMIT_PARTIAL',
              price: partFill,
              size: partSize,
              notionalJpy: partNotional,
              feeJpy: partExitFee,
              grossPnlJpy: grossPnl,
              netPnlJpy: netPnl,
              netReturnPct: netRetPct,
              holdMinutes: (ts - pos.openedAt) / 60000,
              reason: '分割利確（半分利確＋建値ストップ移行）',
              executedAt: ts
            });
          }

          pos.size = remSize;
          pos.investedJpy -= partInvested;
          pos.entryFeeJpy -= partEntryFee;
          pos.partialDone = true;
        } else {
          pos.partialDone = true;
        }
        // Raise remaining stop-loss to Breakeven + Fee buffer!
        const beStop = roundPrice(code, pos.avgEntryPrice * (1 + feeRate * 2.5));
        if (beStop > pos.stopLoss) pos.stopLoss = beStop;
      }

      if (pos.breakevenTriggerPrice > 0 && bar.high >= pos.breakevenTriggerPrice) {
        const beStop = roundPrice(code, pos.avgEntryPrice * (1 + feeRate * 2.5));
        if (beStop > pos.stopLoss) pos.stopLoss = beStop;
      }

      if (bar.high > pos.highestPrice) {
        pos.highestPrice = bar.high;
      }
      if (pos.trailingAtrMult > 0 && Number.isFinite(feat.atr14[idx])) {
        const candidateStop = roundPrice(code, pos.highestPrice - feat.atr14[idx] * pos.trailingAtrMult);
        if (candidateStop > pos.stopLoss) {
          pos.stopLoss = candidateStop;
        }
      }

      if (pos.maxHoldBars > 0 && pos.barsHeld >= pos.maxHoldBars) {
        const timeExitFill = roundPrice(code, bar.close * (1 - halfSpread - slip));
        closePosition(code, pos, timeExitFill, 'MARKET', '時間制限イグジット', ts);
      }
    }

    // 3. Calculate Mark-to-Market Portfolio Equity
    let posValJpy = 0;
    const currentPrices = {};
    for (const code of PRODUCT_CODES) {
      const idx = tsIndexMapByProduct[code].get(ts);
      const candles = featuresByProduct[code].candles;
      const closePrice = idx != null ? candles[idx].close : (candles[candles.length - 1]?.close || 0);
      currentPrices[code] = closePrice;
      if (positions[code]) {
        const mkt = MARKETS[code];
        const bidEst = closePrice * (1 - (mkt.defaultSpreadPct / 100) * 0.5);
        posValJpy += positions[code].size * bidEst * (1 - feeRate);
      }
    }

    const equity = cash + posValJpy;
    if (equity > peakEquity) peakEquity = equity;
    const ddPct = peakEquity > 0 ? ((peakEquity - equity) / peakEquity) * 100 : 0;
    if (ddPct > maxDrawdownPct) maxDrawdownPct = ddPct;

    barReturns.push(prevEquity > 0 ? (equity - prevEquity) / prevEquity : 0);
    prevEquity = equity;

    const sampleStride = Math.max(1, Math.floor(timeline.length / 220));
    if (step % sampleStride === 0 || step === timeline.length - 1) {
      let benchEq = 0;
      for (const code of PRODUCT_CODES) {
        const alloc = initialCapital / PRODUCT_CODES.length;
        benchEq += alloc * (currentPrices[code] / benchmarkStartPrices[code]) * (1 - feeRate * 2);
      }
      equitySeries.push({
        timestamp: ts,
        equity: Math.round(equity),
        cash: Math.round(cash),
        positionValue: Math.round(posValJpy),
        drawdownPct: Number(ddPct.toFixed(2)),
        benchmarkEquity: Math.round(benchEq)
      });
    }

    // 4. Strategy signal evaluation at bar close
    if (step < timeline.length - 1) {
      const idxByProduct = {};
      let allPresent = true;
      for (const code of PRODUCT_CODES) {
        const idx = tsIndexMapByProduct[code].get(ts);
        if (idx == null) {
          allPresent = false;
          break;
        }
        idxByProduct[code] = idx;
      }
      if (allPresent) {
        const signals = strategy.onBar({
          timestamp: ts,
          timeframe,
          featuresByProduct,
          idxByProduct,
          positions,
          cash,
          equity,
          feeRate,
          state: strategyState
        }) || [];
        for (const s of signals) {
          pendingSignals.push(s);
        }
      }
    }
  }

  function closePosition(code, pos, exitPrice, orderType, reason, ts) {
    const notional = pos.size * exitPrice;
    const exitFee = notional * feeRate;
    const grossPnl = notional - pos.investedJpy;
    const netPnl = grossPnl - pos.entryFeeJpy - exitFee;
    const netRetPct = pos.investedJpy > 0 ? (netPnl / pos.investedJpy) * 100 : 0;

    cash += notional - exitFee;
    totalFeesJpy += exitFee;
    perCoinStats[code].trades += 1;
    if (netPnl > 0) perCoinStats[code].wins += 1;
    perCoinStats[code].netPnlJpy += netPnl;
    perCoinStats[code].feesJpy += exitFee;

    trades.push({
      productCode: code,
      side: 'SELL',
      orderType,
      entryPrice: pos.avgEntryPrice,
      exitPrice,
      size: pos.size,
      grossPnlJpy: Math.round(grossPnl),
      feesJpy: Math.round(pos.entryFeeJpy + exitFee),
      netPnlJpy: Math.round(netPnl),
      netReturnPct: Number(netRetPct.toFixed(2)),
      holdHours: Number(((ts - pos.openedAt) / 3600000).toFixed(1)),
      entryReason: pos.reason,
      exitReason: reason,
      openedAt: pos.openedAt,
      closedAt: ts
    });

    if (returnFinalState) {
      ledgerEvents.push({
        side: 'SELL',
        productCode: code,
        orderType,
        price: exitPrice,
        size: pos.size,
        notionalJpy: notional,
        feeJpy: exitFee,
        grossPnlJpy: grossPnl,
        netPnlJpy: netPnl,
        netReturnPct: netRetPct,
        holdMinutes: (ts - pos.openedAt) / 60000,
        reason,
        executedAt: ts
      });
    }

    delete positions[code];
    if (strategyState.cooldownUntil && netPnl < 0) {
      const barMs =
        timeframe === '15min' ? 15 * 60000 :
        timeframe === '1hour' ? 3600000 :
        4 * 3600000;
      strategyState.cooldownUntil[code] = ts + barMs * 4;
    }
  }

  const finalSnap = equitySeries[equitySeries.length - 1];
  const finalEquity = finalSnap ? finalSnap.equity : cash;
  const netReturnPct = ((finalEquity - initialCapital) / initialCapital) * 100;

  let benchFinal = 0;
  for (const code of PRODUCT_CODES) {
    const alloc = initialCapital / PRODUCT_CODES.length;
    benchFinal += alloc * (benchmarkEndPrices[code] / benchmarkStartPrices[code]) * (1 - feeRate * 2);
  }
  const benchmarkReturnPct = ((benchFinal - initialCapital) / initialCapital) * 100;

  const wins = trades.filter((t) => t.netPnlJpy > 0);
  const losses = trades.filter((t) => t.netPnlJpy <= 0);
  const grossProfit = wins.reduce((a, t) => a + t.netPnlJpy, 0);
  const grossLossAbs = Math.abs(losses.reduce((a, t) => a + t.netPnlJpy, 0));
  const profitFactor = grossLossAbs > 0 ? grossProfit / grossLossAbs : (grossProfit > 0 ? 99.9 : 0);
  const winRatePct = trades.length > 0 ? (wins.length / trades.length) * 100 : 0;

  const barsPerYear =
    timeframe === '15min' ? 365 * 96 :
    timeframe === '1hour' ? 365 * 24 :
    timeframe === '4hour' ? 365 * 6 :
    365;
  const meanRet = barReturns.reduce((a, b) => a + b, 0) / Math.max(1, barReturns.length);
  const variance =
    barReturns.reduce((a, b) => a + (b - meanRet) * (b - meanRet), 0) / Math.max(1, barReturns.length);
  const stdRet = Math.sqrt(variance);
  const sharpeRatio = stdRet > 1e-12 ? (meanRet / stdRet) * Math.sqrt(barsPerYear) : 0;

  const out = {
    strategyId: strategy.id,
    strategyName: strategy.name,
    timeframe,
    days: actualDays,
    startTs: timeline[0],
    endTs: timeline[timeline.length - 1],
    initialCapital,
    finalEquity: Math.round(finalEquity),
    netPnlJpy: Math.round(finalEquity - initialCapital),
    netReturnPct: Number(netReturnPct.toFixed(2)),
    benchmarkReturnPct: Number(benchmarkReturnPct.toFixed(2)),
    alphaPct: Number((netReturnPct - benchmarkReturnPct).toFixed(2)),
    maxDrawdownPct: Number(maxDrawdownPct.toFixed(2)),
    winRatePct: Number(winRatePct.toFixed(1)),
    profitFactor: Number(Math.min(99.9, profitFactor).toFixed(2)),
    sharpeRatio: Number(sharpeRatio.toFixed(2)),
    totalTrades: trades.length,
    winningTrades: wins.length,
    realizedPnlJpy: trades.reduce((a, t) => a + t.netPnlJpy, 0),
    totalFeesJpy: Math.round(totalFeesJpy),
    perCoinStats,
    recentTrades: trades.slice(-40).reverse(),
    equitySeries
  };

  if (returnFinalState) {
    out.finalState = {
      cashJpy: cash,
      peakEquity,
      positions,
      ledgerEvents,
      lastEvaluatedTs: timeline[timeline.length - 1]
    };
  }

  return out;
}
