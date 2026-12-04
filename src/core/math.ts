import {
  POOL_STATUS,
  STRATEGY_IDS,
  type BacktestCurvePoint,
  type BacktestPoolRecord,
  type BacktestTradeLog,
  type FormulaCard,
  type OhlcvBar,
  type PoolStatus,
  type StrategyId,
  type TrackMetrics,
} from './types.ts';

export const STRATEGY_LABELS: Record<StrategyId, string> = {
  [STRATEGY_IDS.LIQUIDITY_BREAKOUT]: 'Liquidity Breakout',
  [STRATEGY_IDS.MEAN_REVERSION_PULLBACK]: 'Mean-Reversion Pullback',
  [STRATEGY_IDS.HOLDER_VELOCITY_ACCUMULATION]: 'Holder-Velocity Accumulation',
};

export function roundTo(value: number, decimals = 4): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/**
 * Constant-product AMM (x * y = k) slippage impact:
 * slippage = deltaX / (R_usd / 2 + deltaX)
 * Returns a decimal ratio in [0, 1].
 */
export function computeAmmSlippage(tradeUsd: number, poolLiquidityUsd: number): number {
  if (!Number.isFinite(tradeUsd) || tradeUsd <= 0) return 0;
  if (!Number.isFinite(poolLiquidityUsd) || poolLiquidityUsd <= 0) return 1;
  const sideReserveUsd = poolLiquidityUsd / 2;
  return tradeUsd / (sideReserveUsd + tradeUsd);
}

export function computeAmmSlippageBps(tradeUsd: number, poolLiquidityUsd: number): number {
  return roundTo(computeAmmSlippage(tradeUsd, poolLiquidityUsd) * 10_000, 2);
}

/**
 * Exact inverse of deltaX / (R_usd/2 + deltaX) <= maxSlippageBps/10000:
 * maxClipUsd = (R_usd / 2) * (cap / (1 - cap))
 */
export function computeMaxClipUsd(poolLiquidityUsd: number, maxSlippageBps: number): number {
  if (!Number.isFinite(poolLiquidityUsd) || poolLiquidityUsd <= 0) return 0;
  const cap = clamp(maxSlippageBps, 1, 9500) / 10_000;
  const sideReserveUsd = poolLiquidityUsd / 2;
  return roundTo(sideReserveUsd * (cap / (1 - cap)), 2);
}

export function computeEmaSeries(values: number[], period: number): number[] {
  if (values.length === 0) return [];
  const k = 2 / (period + 1);
  const out: number[] = [values[0]];
  for (let i = 1; i < values.length; i += 1) {
    out.push(values[i] * k + out[i - 1] * (1 - k));
  }
  return out;
}

export function computeAuthorityGate(pool: BacktestPoolRecord, tradeSizeUsd: number): {
  blocked: boolean;
  reasons: string[];
} {
  const reasons: string[] = [];
  if (pool.mintAuthority !== 'no') {
    reasons.push(`Active mint_authority (${pool.mintAuthority})`);
  }
  if (pool.freezeAuthority !== 'no') {
    reasons.push(`Active freeze_authority (${pool.freezeAuthority})`);
  }
  if (pool.top10HolderPct > 45) {
    reasons.push(`Top-10 holder concentration ${roundTo(pool.top10HolderPct, 1)}% > 45%`);
  }
  if (pool.gtScore < 65) {
    reasons.push(`GT score ${roundTo(pool.gtScore, 1)} < 65`);
  }
  if (pool.initialReserveUsd < tradeSizeUsd * 4) {
    reasons.push(
      `Initial liquidity $${Math.round(pool.initialReserveUsd).toLocaleString('en-US')} < 4x clip`,
    );
  }
  return {
    blocked: reasons.length > 0,
    reasons,
  };
}

interface InternalSignalTrade {
  entryIdx: number;
  exitIdx: number;
  entryPrice: number;
  exitPrice: number;
  exitReason: string;
}

function generatePoolSignals(
  pool: BacktestPoolRecord,
  strategy: StrategyId,
): InternalSignalTrade[] {
  const bars: OhlcvBar[] = pool.ohlcv;
  if (bars.length < 10) return [];

  const closes = bars.map((b) => b[4]);
  const volumes = bars.map((b) => b[5]);
  const ema7 = computeEmaSeries(closes, 7);
  const holders = bars.map((_, idx) => pool.holdersChart[idx]?.holders ?? 100);

  const trades: InternalSignalTrade[] = [];
  let inTrade = false;
  let entryIdx = -1;
  let entryPrice = 0;

  for (let i = 6; i < bars.length; i += 1) {
    const close = closes[i];
    const reserve = pool.reserveUsdSeries[i] ?? pool.initialReserveUsd;
    const isRugBar = pool.rugBarIndex !== undefined && i >= pool.rugBarIndex;

    if (!inTrade) {
      // Do not enter after pool is already rugged/halted
      if (isRugBar || reserve < 500 || close <= 0) continue;

      let trigger = false;
      if (strategy === STRATEGY_IDS.LIQUIDITY_BREAKOUT) {
        const priorHigh = Math.max(...closes.slice(Math.max(0, i - 5), i));
        const avgVol =
          volumes.slice(Math.max(0, i - 5), i).reduce((acc, v) => acc + v, 0) / 5;
        trigger = close > priorHigh * 1.003 && volumes[i] >= avgVol * 1.15;
      } else if (strategy === STRATEGY_IDS.MEAN_REVERSION_PULLBACK) {
        const anchor14 = closes[Math.max(0, i - 14)];
        const trendPct = anchor14 > 0 ? (close - anchor14) / anchor14 : 0;
        const pullbackFromEma = ema7[i] > 0 ? (ema7[i] - close) / ema7[i] : 0;
        trigger = pullbackFromEma >= 0.024 && trendPct > -0.15;
      } else {
        const hPrev = holders[Math.max(0, i - 3)];
        const holderVel = hPrev > 0 ? (holders[i] - hPrev) / hPrev : 0;
        trigger = holderVel >= 0.045 && close >= closes[i - 1] * 0.995;
      }

      if (trigger && i < bars.length - 1) {
        inTrade = true;
        entryIdx = i;
        entryPrice = close;
      }
      continue;
    }

    const holdBars = i - entryIdx;
    const rawRet = entryPrice > 0 ? (close - entryPrice) / entryPrice : 0;
    let exitReason: string | null = null;

    if (isRugBar) {
      exitReason = pool.rugReason || 'Pool liquidity collapse / rug event';
    } else if (strategy === STRATEGY_IDS.LIQUIDITY_BREAKOUT) {
      const trailingLow = Math.min(...closes.slice(Math.max(entryIdx, i - 2), i));
      if (rawRet >= 0.14) exitReason = 'Take-profit +14% target';
      else if (close < trailingLow * 0.975) exitReason = '2-bar trailing stop break';
      else if (holdBars >= 6) exitReason = 'Max 6-bar holding horizon';
    } else if (strategy === STRATEGY_IDS.MEAN_REVERSION_PULLBACK) {
      if (close >= ema7[i] * 1.012) exitReason = 'Reverted above 7-bar EMA (+1.2%)';
      else if (rawRet <= -0.11) exitReason = 'Hard stop-loss -11%';
      else if (holdBars >= 6) exitReason = 'Max 6-bar holding horizon';
    } else {
      const hCurr = holders[i];
      const hPrev1 = holders[Math.max(0, i - 1)];
      if (rawRet >= 0.18) exitReason = 'Take-profit +18% target';
      else if (hCurr < hPrev1 * 0.985) exitReason = 'Holder contraction signal';
      else if (rawRet <= -0.12) exitReason = 'Hard stop-loss -12%';
      else if (holdBars >= 7) exitReason = 'Max 7-bar holding horizon';
    }

    if (i === bars.length - 1 && !exitReason) {
      exitReason = 'End of evaluation window';
    }

    if (exitReason) {
      trades.push({
        entryIdx,
        exitIdx: i,
        entryPrice,
        exitPrice: close,
        exitReason,
      });
      inTrade = false;
      entryIdx = -1;
      entryPrice = 0;
    }
  }

  return trades;
}

export function computeTrackMetrics(params: {
  label: string;
  initialCapitalUsd: number;
  equitySeries: number[];
  tradeGrossPnls: number[];
  tradeSlippageCosts: number[];
  tradeFeeCosts: number[];
  tradeNetPnls: number[];
  periodsPerYear: number;
}): TrackMetrics {
  const {
    label,
    initialCapitalUsd,
    equitySeries,
    tradeGrossPnls,
    tradeSlippageCosts,
    tradeFeeCosts,
    tradeNetPnls,
    periodsPerYear,
  } = params;

  const finalEquityUsd =
    equitySeries.length > 0 ? equitySeries[equitySeries.length - 1] : initialCapitalUsd;
  const totalReturnPct =
    initialCapitalUsd > 0 ? ((finalEquityUsd - initialCapitalUsd) / initialCapitalUsd) * 100 : 0;

  // Max drawdown across equity curve
  let peak = initialCapitalUsd;
  let maxDd = 0;
  const periodReturns: number[] = [];
  for (let i = 0; i < equitySeries.length; i += 1) {
    const eq = equitySeries[i];
    if (eq > peak) peak = eq;
    const dd = peak > 0 ? ((peak - eq) / peak) * 100 : 0;
    if (dd > maxDd) maxDd = dd;
    if (i > 0 && equitySeries[i - 1] > 0) {
      periodReturns.push((eq - equitySeries[i - 1]) / equitySeries[i - 1]);
    }
  }

  const numBars = Math.max(1, equitySeries.length - 1);
  const years = Math.max(1 / periodsPerYear, numBars / periodsPerYear);
  const ratio = initialCapitalUsd > 0 ? Math.max(0.0001, finalEquityUsd / initialCapitalUsd) : 1;
  const annualizedReturnPct = (Math.pow(ratio, 1 / years) - 1) * 100;

  let sharpeRatio = 0;
  if (periodReturns.length >= 2) {
    const mean = periodReturns.reduce((a, b) => a + b, 0) / periodReturns.length;
    const variance =
      periodReturns.reduce((acc, r) => acc + (r - mean) ** 2, 0) / (periodReturns.length - 1);
    const std = Math.sqrt(variance);
    if (std > 1e-9) {
      sharpeRatio = (mean / std) * Math.sqrt(periodsPerYear);
    }
  }

  const tradeCount = tradeNetPnls.length;
  const wins = tradeNetPnls.filter((p) => p > 0);
  const losses = tradeNetPnls.filter((p) => p < 0);
  const winRatePct = tradeCount > 0 ? (wins.length / tradeCount) * 100 : 0;
  const grossWin = wins.reduce((a, b) => a + b, 0);
  const grossLoss = Math.abs(losses.reduce((a, b) => a + b, 0));
  const profitFactor =
    grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? 99.9 : 0;

  const totalGrossPnlUsd = tradeGrossPnls.reduce((a, b) => a + b, 0);
  const totalSlippageCostUsd = tradeSlippageCosts.reduce((a, b) => a + b, 0);
  const totalFeeCostUsd = tradeFeeCosts.reduce((a, b) => a + b, 0);
  const totalNetPnlUsd = tradeNetPnls.reduce((a, b) => a + b, 0);
  const expectancyUsd = tradeCount > 0 ? totalNetPnlUsd / tradeCount : 0;

  return {
    label,
    finalEquityUsd: roundTo(finalEquityUsd, 2),
    totalReturnPct: roundTo(totalReturnPct, 2),
    annualizedReturnPct: roundTo(clamp(annualizedReturnPct, -99.9, 9999), 2),
    maxDrawdownPct: roundTo(maxDd, 2),
    sharpeRatio: roundTo(clamp(sharpeRatio, -25, 25), 2),
    winRatePct: roundTo(winRatePct, 1),
    profitFactor: roundTo(Math.min(99.9, profitFactor), 2),
    expectancyUsd: roundTo(expectancyUsd, 2),
    tradeCount,
    totalGrossPnlUsd: roundTo(totalGrossPnlUsd, 2),
    totalSlippageCostUsd: roundTo(totalSlippageCostUsd, 2),
    totalFeeCostUsd: roundTo(totalFeeCostUsd, 2),
    totalNetPnlUsd: roundTo(totalNetPnlUsd, 2),
  };
}

export interface CohortSimulationOutput {
  tracks: {
    naiveSurvivorOnly: TrackMetrics;
    deadPoolNetReality: TrackMetrics;
    deadPoolRiskGated: TrackMetrics;
  };
  curves: BacktestCurvePoint[];
  trades: BacktestTradeLog[];
  survivorPools: number;
  deadOrRuggedPools: number;
  blockedRiskyEntries: number;
  survivorshipBiasAlphaInflationPct: number;
  survivorshipBiasDollarIllusionUsd: number;
  survivorshipBiasSharpeDelta: number;
  authorityGateSavingsUsd: number;
  formulas: FormulaCard[];
}

export function runCohortBacktest(
  pools: BacktestPoolRecord[],
  options: {
    strategy: StrategyId;
    timeframe: 'day' | 'hour';
    tradeSizeUsd: number;
    poolFeeBps: number;
    initialCapitalUsd: number;
    applyAuthorityGate: boolean;
  },
): CohortSimulationOutput {
  const { strategy, timeframe, tradeSizeUsd, poolFeeBps, initialCapitalUsd, applyAuthorityGate } =
    options;
  const periodsPerYear = timeframe === 'day' ? 365 : 365 * 24;

  const barCount = Math.max(
    ...pools.map((p) => p.ohlcv.length),
    1,
  );

  // Build synchronized reference timestamps from the deepest survivor pool
  const refPool =
    pools.find((p) => p.status === POOL_STATUS.SURVIVOR && p.ohlcv.length === barCount) ||
    pools[0];
  const refTimestamps: number[] = [];
  for (let i = 0; i < barCount; i += 1) {
    const fallbackTs = (refPool?.ohlcv[0]?.[0] ?? 1735689600) + i * (timeframe === 'day' ? 86400 : 3600);
    refTimestamps.push(refPool?.ohlcv[i]?.[0] ?? fallbackTs);
  }

  const trades: BacktestTradeLog[] = [];
  const naiveTradePnls: number[] = [];
  const realityTradeGross: number[] = [];
  const realityTradeSlippage: number[] = [];
  const realityTradeFees: number[] = [];
  const realityTradeNet: number[] = [];

  const gatedTradeGross: number[] = [];
  const gatedTradeSlippage: number[] = [];
  const gatedTradeFees: number[] = [];
  const gatedTradeNet: number[] = [];

  // Per-bar realized + mark-to-market delta tracking for exact reconciliation
  const naiveBarPnlDelta = new Array<number>(barCount).fill(0);
  const realityBarPnlDelta = new Array<number>(barCount).fill(0);
  const gatedBarPnlDelta = new Array<number>(barCount).fill(0);

  let blockedRiskyEntries = 0;
  let tradeSeq = 0;

  for (const pool of pools) {
    const signals = generatePoolSignals(pool, strategy);
    const gate = computeAuthorityGate(pool, tradeSizeUsd);

    for (const sig of signals) {
      tradeSeq += 1;
      const entryBar = pool.ohlcv[sig.entryIdx];
      const exitBar = pool.ohlcv[sig.exitIdx];
      const entryReserve = Math.max(100, pool.reserveUsdSeries[sig.entryIdx] ?? pool.initialReserveUsd);
      const exitReserve = Math.max(10, pool.reserveUsdSeries[sig.exitIdx] ?? entryReserve);

      const rawReturnRatio =
        sig.entryPrice > 0 ? (sig.exitPrice - sig.entryPrice) / sig.entryPrice : -0.99;
      const grossPnlUsd = tradeSizeUsd * rawReturnRatio;

      // AMM constant-product x*y=k slippage on entry and exit
      const entrySlipRatio = computeAmmSlippage(tradeSizeUsd, entryReserve);
      const exitNotionalUsd = Math.max(0, tradeSizeUsd * (1 + rawReturnRatio) * (1 - entrySlipRatio));
      // If freezeAuthority is active and a rug occurs, exit becomes partially/fully trapped
      const exitReserveEffective =
        pool.freezeAuthority !== 'no' && pool.rugBarIndex !== undefined && sig.exitIdx >= pool.rugBarIndex
          ? Math.min(exitReserve, tradeSizeUsd * 0.05)
          : exitReserve;
      const exitSlipRatio = computeAmmSlippage(exitNotionalUsd, exitReserveEffective);

      const entrySlipUsd = tradeSizeUsd * entrySlipRatio;
      const exitSlipUsd = exitNotionalUsd * exitSlipRatio;
      const slippageCostUsd = entrySlipUsd + exitSlipUsd;

      const feeRate = poolFeeBps / 10_000;
      const feeCostUsd = tradeSizeUsd * feeRate + exitNotionalUsd * feeRate;
      const netPnlUsd = Math.max(-tradeSizeUsd, grossPnlUsd - slippageCostUsd - feeCostUsd);
      const netReturnPct = (netPnlUsd / tradeSizeUsd) * 100;

      const isBlockedByGate = applyAuthorityGate && gate.blocked;
      if (isBlockedByGate) {
        blockedRiskyEntries += 1;
      }

      const logRow: BacktestTradeLog = {
        tradeId: `T-${String(tradeSeq).padStart(3, '0')}`,
        poolAddress: pool.poolAddress,
        pair: pool.pair,
        dex: pool.dex,
        poolStatus: pool.status,
        provenance: pool.provenance,
        gtScore: roundTo(pool.gtScore, 1),
        mintAuthority: pool.mintAuthority,
        freezeAuthority: pool.freezeAuthority,
        top10HolderPct: roundTo(pool.top10HolderPct, 1),
        entryTimestampSec: entryBar[0],
        exitTimestampSec: exitBar[0],
        entryPrice: roundTo(sig.entryPrice, 6),
        exitPrice: roundTo(sig.exitPrice, 6),
        entryReserveUsd: roundTo(entryReserve, 2),
        exitReserveUsd: roundTo(exitReserveEffective, 2),
        tradeSizeUsd: roundTo(tradeSizeUsd, 2),
        entrySlippageBps: roundTo(entrySlipRatio * 10_000, 1),
        exitSlippageBps: roundTo(exitSlipRatio * 10_000, 1),
        roundTripFeeBps: poolFeeBps * 2,
        grossPnlUsd: roundTo(grossPnlUsd, 2),
        slippageCostUsd: roundTo(slippageCostUsd, 2),
        feeCostUsd: roundTo(feeCostUsd, 2),
        netPnlUsd: roundTo(netPnlUsd, 2),
        netReturnPct: roundTo(netReturnPct, 2),
        exitReason: sig.exitReason,
        authorityGateBlocked: isBlockedByGate,
        authorityGateReason: gate.blocked ? gate.reasons.join('; ') : 'Passed authority & liquidity gates',
        rugReason: pool.rugReason,
      };
      trades.push(logRow);

      // Distribute mark-to-market PnL across bars [entryIdx+1 .. exitIdx] so curves show real drawdowns before exit!
      const span = Math.max(1, sig.exitIdx - sig.entryIdx);
      let prevNaiveMtm = 0;
      let prevRealityMtm = 0;
      let prevGatedMtm = 0;

      for (let idx = sig.entryIdx + 1; idx <= sig.exitIdx; idx += 1) {
        const isLast = idx === sig.exitIdx;
        const barClose = pool.ohlcv[idx]?.[4] ?? sig.exitPrice;
        const barRet = sig.entryPrice > 0 ? (barClose - sig.entryPrice) / sig.entryPrice : -0.99;

        if (pool.status === POOL_STATUS.SURVIVOR) {
          const targetNaive = isLast ? grossPnlUsd : tradeSizeUsd * barRet;
          naiveBarPnlDelta[idx] += targetNaive - prevNaiveMtm;
          prevNaiveMtm = targetNaive;
        }

        const progress = (idx - sig.entryIdx) / span;
        const estCostSoFar = (slippageCostUsd + feeCostUsd) * progress;
        const targetReality = isLast
          ? netPnlUsd
          : Math.max(-tradeSizeUsd, tradeSizeUsd * barRet - estCostSoFar);
        realityBarPnlDelta[idx] += targetReality - prevRealityMtm;
        prevRealityMtm = targetReality;

        if (!isBlockedByGate) {
          const targetGated = targetReality;
          gatedBarPnlDelta[idx] += targetGated - prevGatedMtm;
          prevGatedMtm = targetGated;
        }
      }

      if (pool.status === POOL_STATUS.SURVIVOR) {
        naiveTradePnls.push(grossPnlUsd);
      }

      realityTradeGross.push(grossPnlUsd);
      realityTradeSlippage.push(slippageCostUsd);
      realityTradeFees.push(feeCostUsd);
      realityTradeNet.push(netPnlUsd);

      if (!isBlockedByGate) {
        gatedTradeGross.push(grossPnlUsd);
        gatedTradeSlippage.push(slippageCostUsd);
        gatedTradeFees.push(feeCostUsd);
        gatedTradeNet.push(netPnlUsd);
      }
    }
  }

  const naiveEquitySeries: number[] = [];
  const realityEquitySeries: number[] = [];
  const gatedEquitySeries: number[] = [];

  let naiveEq = initialCapitalUsd;
  let realityEq = initialCapitalUsd;
  let gatedEq = initialCapitalUsd;

  for (let i = 0; i < barCount; i += 1) {
    naiveEq = Math.max(0, naiveEq + naiveBarPnlDelta[i]);
    realityEq = Math.max(0, realityEq + realityBarPnlDelta[i]);
    gatedEq = Math.max(0, gatedEq + gatedBarPnlDelta[i]);
    naiveEquitySeries.push(naiveEq);
    realityEquitySeries.push(realityEq);
    gatedEquitySeries.push(gatedEq);
  }

  let peakNaive = initialCapitalUsd;
  let peakReality = initialCapitalUsd;
  let peakGated = initialCapitalUsd;
  const curves: BacktestCurvePoint[] = [];

  for (let i = 0; i < barCount; i += 1) {
    if (naiveEquitySeries[i] > peakNaive) peakNaive = naiveEquitySeries[i];
    if (realityEquitySeries[i] > peakReality) peakReality = realityEquitySeries[i];
    if (gatedEquitySeries[i] > peakGated) peakGated = gatedEquitySeries[i];

    curves.push({
      timestampSec: refTimestamps[i],
      isoDate: new Date(refTimestamps[i] * 1000).toISOString().slice(0, 10),
      naiveEquityUsd: roundTo(naiveEquitySeries[i], 2),
      realityEquityUsd: roundTo(realityEquitySeries[i], 2),
      gatedEquityUsd: roundTo(gatedEquitySeries[i], 2),
      naiveDrawdownPct: roundTo(peakNaive > 0 ? ((peakNaive - naiveEquitySeries[i]) / peakNaive) * 100 : 0, 2),
      realityDrawdownPct: roundTo(peakReality > 0 ? ((peakReality - realityEquitySeries[i]) / peakReality) * 100 : 0, 2),
      gatedDrawdownPct: roundTo(peakGated > 0 ? ((peakGated - gatedEquitySeries[i]) / peakGated) * 100 : 0, 2),
    });
  }

  const naiveMetrics = computeTrackMetrics({
    label: 'Naive Survivor-Only (Biased)',
    initialCapitalUsd,
    equitySeries: naiveEquitySeries,
    tradeGrossPnls: naiveTradePnls,
    tradeSlippageCosts: new Array<number>(naiveTradePnls.length).fill(0),
    tradeFeeCosts: new Array<number>(naiveTradePnls.length).fill(0),
    tradeNetPnls: naiveTradePnls,
    periodsPerYear,
  });

  const realityMetrics = computeTrackMetrics({
    label: 'DeadPool Net Reality (Unfiltered)',
    initialCapitalUsd,
    equitySeries: realityEquitySeries,
    tradeGrossPnls: realityTradeGross,
    tradeSlippageCosts: realityTradeSlippage,
    tradeFeeCosts: realityTradeFees,
    tradeNetPnls: realityTradeNet,
    periodsPerYear,
  });

  const gatedMetrics = computeTrackMetrics({
    label: 'DeadPool Risk-Gated (Authority + Liquidity Filter)',
    initialCapitalUsd,
    equitySeries: gatedEquitySeries,
    tradeGrossPnls: gatedTradeGross,
    tradeSlippageCosts: gatedTradeSlippage,
    tradeFeeCosts: gatedTradeFees,
    tradeNetPnls: gatedTradeNet,
    periodsPerYear,
  });

  const survivorPools = pools.filter((p) => p.status === POOL_STATUS.SURVIVOR).length;
  const deadOrRuggedPools = pools.length - survivorPools;

  const survivorshipBiasAlphaInflationPct = roundTo(
    naiveMetrics.totalReturnPct - realityMetrics.totalReturnPct,
    2,
  );
  const survivorshipBiasDollarIllusionUsd = roundTo(
    naiveMetrics.finalEquityUsd - realityMetrics.finalEquityUsd,
    2,
  );
  const survivorshipBiasSharpeDelta = roundTo(
    naiveMetrics.sharpeRatio - realityMetrics.sharpeRatio,
    2,
  );
  const authorityGateSavingsUsd = roundTo(
    gatedMetrics.finalEquityUsd - realityMetrics.finalEquityUsd,
    2,
  );

  const avgRealitySlip =
    trades.length > 0
      ? trades.reduce((acc, t) => acc + t.entrySlippageBps + t.exitSlippageBps, 0) / trades.length
      : 0;

  const formulas: FormulaCard[] = [
    {
      id: 'amm-impact',
      title: 'Constant-Product AMM Slippage (x · y = k)',
      latexLike: 'slippage = Δx / (R_usd / 2 + Δx)',
      evaluatedSummary: `Avg round-trip impact across cohort: ${roundTo(avgRealitySlip, 1)} bps ($${roundTo(realityMetrics.totalSlippageCostUsd, 2)})`,
      explanation:
        'Each swap consumes one side of the 50/50 reserve (R_usd / 2). Rugged pools lose exit reserve depth, spiking exit slippage toward 95%+.',
    },
    {
      id: 'round-trip-fee',
      title: 'Net Trade PnL with Round-Trip DEX Fee',
      latexLike: 'NetPnL = GrossPnL − Slippage_entry − Slippage_exit − (Δx + Δx_exit)·(feeBps / 10000)',
      evaluatedSummary: `Round-trip pool fees: ${poolFeeBps * 2} bps ($${roundTo(realityMetrics.totalFeeCostUsd, 2)} total)`,
      explanation:
        'Applies explicit entry + exit pool swap fees on actual post-impact notional rather than assuming frictionless mid-price fills.',
    },
    {
      id: 'survivorship-alpha',
      title: 'Survivorship Bias Alpha Inflation',
      latexLike: 'Δα_bias = R_naive(survivors) − R_reality(survivors ∪ dead_pools)',
      evaluatedSummary: `+${survivorshipBiasAlphaInflationPct}% illusion ($${survivorshipBiasDollarIllusionUsd.toLocaleString('en-US')})`,
      explanation:
        'Quantifies how backtesting only currently surviving high-GT pools overstates strategy return and Sharpe ratio.',
    },
  ];

  // Sort trades newest exit first for inspection table
  trades.sort((a, b) => b.entryTimestampSec - a.entryTimestampSec);

  return {
    tracks: {
      naiveSurvivorOnly: naiveMetrics,
      deadPoolNetReality: realityMetrics,
      deadPoolRiskGated: gatedMetrics,
    },
    curves,
    trades,
    survivorPools,
    deadOrRuggedPools,
    blockedRiskyEntries,
    survivorshipBiasAlphaInflationPct,
    survivorshipBiasDollarIllusionUsd,
    survivorshipBiasSharpeDelta,
    authorityGateSavingsUsd,
    formulas,
  };
}

export function gradeWalletExecution(
  weightedAvgSlippageBps: number,
  sandwichSuspectCount: number,
  totalSwaps: number,
): { grade: 'A+' | 'A' | 'B' | 'C' | 'D' | 'F'; rationale: string } {
  const sandwichRate = totalSwaps > 0 ? sandwichSuspectCount / totalSwaps : 0;
  if (weightedAvgSlippageBps <= 12 && sandwichRate === 0) {
    return {
      grade: 'A+',
      rationale: 'Institutional-grade execution: <= 12 bps weighted fill drift with zero MEV sandwich flags.',
    };
  }
  if (weightedAvgSlippageBps <= 25 && sandwichRate <= 0.1) {
    return {
      grade: 'A',
      rationale: 'Tight execution discipline: <= 25 bps weighted slippage across deep Solana liquidity.',
    };
  }
  if (weightedAvgSlippageBps <= 55 && sandwichRate <= 0.25) {
    return {
      grade: 'B',
      rationale: 'Acceptable execution: moderate spread impact on volatile momentum entries.',
    };
  }
  if (weightedAvgSlippageBps <= 110) {
    return {
      grade: 'C',
      rationale: 'Elevated execution drag: clips frequently exceed optimal pool reserve thresholds.',
    };
  }
  if (weightedAvgSlippageBps <= 200) {
    return {
      grade: 'D',
      rationale: 'Severe slippage & MEV bleed: oversized market orders on thin pools invite sandwich extraction.',
    };
  }
  return {
    grade: 'F',
    rationale: 'Critical execution leakage: > 200 bps weighted bleed relative to contemporaneous candle mid.',
  };
}

export function classifyPoolStatus(pool: {
  gtScore: number;
  mintAuthority: string;
  freezeAuthority: string;
  reserveUsdSeries: number[];
  ohlcv: OhlcvBar[];
}): { status: PoolStatus; rugBarIndex?: number; rugReason?: string } {
  if (pool.ohlcv.length >= 4) {
    let peakClose = pool.ohlcv[0][4];
    for (let i = 1; i < pool.ohlcv.length; i += 1) {
      const c = pool.ohlcv[i][4];
      const r = pool.reserveUsdSeries[i] ?? pool.reserveUsdSeries[0] ?? 1;
      const r0 = pool.reserveUsdSeries[0] ?? 1;
      if (c > peakClose) peakClose = c;
      if (peakClose > 0 && c / peakClose <= 0.15) {
        return {
          status: POOL_STATUS.RUGGED,
          rugBarIndex: i,
          rugReason: 'Drawdown > 85% from peak price during cohort window',
        };
      }
      if (r0 > 0 && r / r0 <= 0.18) {
        return {
          status: POOL_STATUS.DEAD_POOL,
          rugBarIndex: i,
          rugReason: 'Pool reserve drained > 82% from initial depth',
        };
      }
    }
  }
  if (pool.mintAuthority !== 'no' || pool.freezeAuthority !== 'no' || pool.gtScore < 55) {
    return {
      status: POOL_STATUS.DEAD_POOL,
      rugReason: 'Authority or GT-score risk threshold breach',
    };
  }
  return { status: POOL_STATUS.SURVIVOR };
}
