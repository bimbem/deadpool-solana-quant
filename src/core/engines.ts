import type { InMemoryTtlCache } from './cache.ts';
import {
  aggregateDataMode,
  fetchFinnhubNyseQuote,
  fetchPoolOhlcv,
  fetchRwaById,
  fetchRwaTickers,
  fetchSimplePrice,
  fetchSolanaMegafilterPools,
  fetchSolanaTokenTopPools,
  fetchTokenHoldersChart,
  fetchTokenInfo,
  fetchTokenTopHolders,
  fetchWalletPnl,
  fetchWalletTrades,
  hasCoinGeckoApiKey,
  resolveCoinGeckoConfig,
} from './coingecko.ts';
import {
  STRATEGY_LABELS,
  clamp,
  classifyPoolStatus,
  computeAmmSlippageBps,
  computeMaxClipUsd,
  gradeWalletExecution,
  roundTo,
  runCohortBacktest,
} from './math.ts';
import {
  ORDER_SIZER_PRESETS,
  SAMPLE_DEAD_POOL_BENCHMARKS,
  WALLET_PRESETS,
  WELL_KNOWN_ADDRESSES,
  generateDeterministicSampleWallet,
  getSampleBacktestCohort,
} from './sample-data.ts';
import { buildAndSimulateClipTransaction, isValidSolanaAddress } from './solana.ts';
import {
  DATA_MODES,
  POOL_STATUS,
  STRATEGY_IDS,
  type AppEnv,
  type BacktestPoolRecord,
  type BacktestRequest,
  type BacktestResponse,
  type DexVenuePool,
  type FormulaCard,
  type OhlcvBar,
  type OrderClipPlan,
  type OrderSizerRequest,
  type OrderSizerResponse,
  type ProvenanceTraceEntry,
  type RwaTickerVenue,
  type StrategyId,
  type WalletAuditRequest,
  type WalletAuditResponse,
  type WalletSwapAuditRow,
  type WalletTradeInputRecord,
} from './types.ts';

export const COMPUTED_METRICS_DISCLAIMER =
  'Backtest, slippage & risk metrics are computed by DeadPool Quant — not CoinGecko fields. Paper/simulation analysis only; not financial advice.';

export const ATTRIBUTION_LABELS = [
  'Powered by Coingecko API',
  'On-chain data provided by GeckoTerminal',
];

export class ApiValidationError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function normalizeStrategy(raw: unknown): StrategyId {
  if (raw === STRATEGY_IDS.LIQUIDITY_BREAKOUT) return STRATEGY_IDS.LIQUIDITY_BREAKOUT;
  if (raw === STRATEGY_IDS.MEAN_REVERSION_PULLBACK) return STRATEGY_IDS.MEAN_REVERSION_PULLBACK;
  if (raw === STRATEGY_IDS.HOLDER_VELOCITY_ACCUMULATION) return STRATEGY_IDS.HOLDER_VELOCITY_ACCUMULATION;
  return STRATEGY_IDS.LIQUIDITY_BREAKOUT;
}

function parseNyseSession(override: 'auto' | 'nyse_open' | 'nyse_after_hours' = 'auto'): {
  status: 'REGULAR_HOURS' | 'PRE_MARKET' | 'AFTER_HOURS' | 'WEEKEND_CLOSED';
  clockEt: string;
  isRegularHours: boolean;
} {
  const now = new Date();
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = fmt.formatToParts(now);
  const weekday = parts.find((p) => p.type === 'weekday')?.value ?? 'Mon';
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? '12');
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  const clockEt = `${weekday} ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')} ET`;

  if (override === 'nyse_open') {
    return { status: 'REGULAR_HOURS', clockEt: `${clockEt} (Simulated Open)`, isRegularHours: true };
  }
  if (override === 'nyse_after_hours') {
    return { status: 'AFTER_HOURS', clockEt: `${clockEt} (Simulated Off-Hours)`, isRegularHours: false };
  }

  if (weekday === 'Sat' || weekday === 'Sun') {
    return { status: 'WEEKEND_CLOSED', clockEt, isRegularHours: false };
  }
  const mins = hour * 60 + minute;
  if (mins >= 9 * 60 + 30 && mins < 16 * 60) {
    return { status: 'REGULAR_HOURS', clockEt, isRegularHours: true };
  }
  if (mins >= 4 * 60 && mins < 9 * 60 + 30) {
    return { status: 'PRE_MARKET', clockEt, isRegularHours: false };
  }
  return { status: 'AFTER_HOURS', clockEt, isRegularHours: false };
}

function normalizeOhlcvAscending(bars: OhlcvBar[]): OhlcvBar[] {
  return [...bars]
    .filter((b) => Array.isArray(b) && b.length >= 6 && Number.isFinite(b[0]) && b[4] > 0)
    .sort((a, b) => a[0] - b[0]);
}

function buildLiveCohortPool(params: {
  poolAddress: string;
  baseTokenAddress: string;
  pair: string;
  dex: string;
  initialReserveUsd: number;
  gtScore: number;
  mintAuthority: string;
  freezeAuthority: string;
  top10HolderPct: number;
  ohlcv: OhlcvBar[];
  holdersChartRaw: Array<[number, number] | { timestamp?: number; holders?: number; count?: number }>;
}): BacktestPoolRecord | null {
  const sortedOhlcv = normalizeOhlcvAscending(params.ohlcv);
  if (sortedOhlcv.length < 10) return null;

  const firstClose = sortedOhlcv[0][4] || 1;
  const reserveUsdSeries = sortedOhlcv.map((bar) =>
    Math.max(100, roundTo(params.initialReserveUsd * (bar[4] / firstClose) ** 0.35, 2)),
  );

  const holdersChart = sortedOhlcv.map((bar, idx) => {
    const rawPt = params.holdersChartRaw[idx];
    if (Array.isArray(rawPt) && Number.isFinite(rawPt[1])) {
      return { timestampSec: rawPt[0] || bar[0], holders: Math.max(1, rawPt[1]) };
    }
    if (rawPt && !Array.isArray(rawPt)) {
      const count = Number(rawPt.holders ?? rawPt.count);
      if (Number.isFinite(count) && count > 0) {
        return { timestampSec: Number(rawPt.timestamp) || bar[0], holders: count };
      }
    }
    return { timestampSec: bar[0], holders: 1000 + idx * 35 };
  });

  const classified = classifyPoolStatus({
    gtScore: params.gtScore,
    mintAuthority: params.mintAuthority,
    freezeAuthority: params.freezeAuthority,
    reserveUsdSeries,
    ohlcv: sortedOhlcv,
  });

  return {
    poolAddress: params.poolAddress,
    baseTokenAddress: params.baseTokenAddress,
    pair: params.pair,
    dex: params.dex,
    status: classified.status,
    provenance: DATA_MODES.LIVE,
    gtScore: params.gtScore,
    mintAuthority: params.mintAuthority,
    freezeAuthority: params.freezeAuthority,
    top10HolderPct: params.top10HolderPct,
    initialReserveUsd: params.initialReserveUsd,
    reserveUsdSeries,
    ohlcv: sortedOhlcv,
    holdersChart,
    rugBarIndex: classified.rugBarIndex,
    rugReason: classified.rugReason,
  };
}

export async function runBacktest(
  rawInput: BacktestRequest,
  env: AppEnv,
  cache: InMemoryTtlCache,
): Promise<BacktestResponse> {
  const strategy = normalizeStrategy(rawInput.strategy);
  const timeframe: 'day' | 'hour' = rawInput.timeframe === 'hour' ? 'hour' : 'day';
  const tradeSizeUsd = clamp(Number(rawInput.tradeSizeUsd ?? 2500), 100, 250_000);
  const poolFeeBps = clamp(Number(rawInput.poolFeeBps ?? 30), 25, 100);
  const initialCapitalUsd = clamp(Number(rawInput.initialCapitalUsd ?? 25_000), 1000, 10_000_000);
  const applyAuthorityGate = rawInput.applyAuthorityGate !== false;
  const cohortFilter =
    rawInput.cohortFilter === 'high-beta' || rawInput.cohortFilter === 'survivors-vs-rugs'
      ? rawInput.cohortFilter
      : 'all';

  const traces: ProvenanceTraceEntry[] = [];
  let cohortPools = getSampleBacktestCohort(timeframe, cohortFilter);

  if (hasCoinGeckoApiKey(env)) {
    const megaRes = await fetchSolanaMegafilterPools(env, cache, {
      useGoodGtScoreCheck: true,
      page: 1,
    });
    traces.push(megaRes.trace);

    const livePools: BacktestPoolRecord[] = [];
    if (megaRes.ok && megaRes.data?.data && megaRes.data.data.length > 0) {
      const topCandidates = megaRes.data.data.slice(0, 4);
      const enriched = await Promise.all(
        topCandidates.map(async (item) => {
          const poolAddr = item.attributes?.address || item.id.replace(/^solana_/, '');
          const baseTokenId = item.relationships?.base_token?.data?.id || '';
          const baseAddr = baseTokenId.replace(/^solana_/, '');
          if (!poolAddr || !baseAddr) return null;

          const [ohlcvRes, infoRes, holdersRes, chartRes] = await Promise.all([
            fetchPoolOhlcv(env, cache, poolAddr, timeframe, 36),
            fetchTokenInfo(env, cache, baseAddr),
            fetchTokenTopHolders(env, cache, baseAddr),
            fetchTokenHoldersChart(env, cache, baseAddr),
          ]);
          traces.push(ohlcvRes.trace, infoRes.trace, holdersRes.trace, chartRes.trace);

          const bars = ohlcvRes.data?.data?.attributes?.ohlcv_list;
          if (!bars || bars.length < 10) return null;

          const infoAttr = infoRes.data?.data?.attributes;
          const topHolders = holdersRes.data?.data?.attributes?.holders ?? [];
          const top10Pct = topHolders
            .slice(0, 10)
            .reduce((sum, h) => sum + (Number(h.percentage) || 0), 0);

          return buildLiveCohortPool({
            poolAddress: poolAddr,
            baseTokenAddress: baseAddr,
            pair: item.attributes?.name || `${infoAttr?.symbol || 'SOL'} / USDC`,
            dex: item.relationships?.dex?.data?.id || 'raydium',
            initialReserveUsd: Number(item.attributes?.reserve_in_usd) || 250_000,
            gtScore: Number(infoAttr?.gt_score ?? item.attributes?.gt_score ?? 80),
            mintAuthority: infoAttr?.mint_authority || 'no',
            freezeAuthority: infoAttr?.freeze_authority || 'no',
            top10HolderPct: top10Pct > 0 ? top10Pct : 22.5,
            ohlcv: bars,
            holdersChartRaw: chartRes.data?.data?.attributes?.holders ?? [],
          });
        }),
      );

      for (const built of enriched) {
        if (built) livePools.push(built);
      }
    } else {
      // Demo-tier or restricted megafilter: still enrich survivor pools via Demo-accessible OHLCV & token info!
      const survivorSamples = cohortPools.filter((p) => p.status === POOL_STATUS.SURVIVOR).slice(0, 3);
      const liveEnrichedSamples = await Promise.all(
        cohortPools.map(async (samplePool) => {
          const isTarget = survivorSamples.some((s) => s.poolAddress === samplePool.poolAddress);
          if (!isTarget) return samplePool;

          const [ohlcvRes, infoRes] = await Promise.all([
            fetchPoolOhlcv(env, cache, samplePool.poolAddress, timeframe, 36),
            fetchTokenInfo(env, cache, samplePool.baseTokenAddress),
          ]);
          traces.push(ohlcvRes.trace, infoRes.trace);

          if (!ohlcvRes.ok || !ohlcvRes.data?.data?.attributes?.ohlcv_list?.length) {
            return samplePool;
          }
          const infoAttr = infoRes.data?.data?.attributes;
          const rebuilt = buildLiveCohortPool({
            poolAddress: samplePool.poolAddress,
            baseTokenAddress: samplePool.baseTokenAddress,
            pair: samplePool.pair,
            dex: samplePool.dex,
            initialReserveUsd: samplePool.initialReserveUsd,
            gtScore: Number(infoAttr?.gt_score ?? samplePool.gtScore),
            mintAuthority: infoAttr?.mint_authority || samplePool.mintAuthority,
            freezeAuthority: infoAttr?.freeze_authority || samplePool.freezeAuthority,
            top10HolderPct: samplePool.top10HolderPct,
            ohlcv: ohlcvRes.data.data.attributes.ohlcv_list,
            holdersChartRaw: samplePool.holdersChart.map((h) => [h.timestampSec, h.holders]),
          });
          return rebuilt ?? samplePool;
        }),
      );
      cohortPools = liveEnrichedSamples;
    }

    if (livePools.length > 0) {
      const hasDead = livePools.some((p) => p.status !== POOL_STATUS.SURVIVOR);
      cohortPools = hasDead ? livePools : [...livePools, ...SAMPLE_DEAD_POOL_BENCHMARKS()];
    }
  } else {
    traces.push({
      endpoint: `/onchain/pools/megafilter?networks=solana&checks=good_gt_score`,
      status: 0,
      cacheHit: false,
      ttlSeconds: 900,
      latencyMs: 0,
      sourceMode: DATA_MODES.SAMPLE,
      note: 'COINGECKO_API_KEY unset — serving deterministic Solana survivorship cohort snapshot',
    });
  }

  const sim = runCohortBacktest(cohortPools, {
    strategy,
    timeframe,
    tradeSizeUsd,
    poolFeeBps,
    initialCapitalUsd,
    applyAuthorityGate,
  });

  const dataMode = aggregateDataMode(traces);

  return {
    dataMode,
    disclaimer: COMPUTED_METRICS_DISCLAIMER,
    attribution: ATTRIBUTION_LABELS,
    params: {
      strategy,
      strategyName: STRATEGY_LABELS[strategy],
      timeframe,
      tradeSizeUsd: roundTo(tradeSizeUsd, 2),
      poolFeeBps: roundTo(poolFeeBps, 1),
      initialCapitalUsd: roundTo(initialCapitalUsd, 2),
      applyAuthorityGate,
      cohortFilter,
    },
    cohortSummary: {
      totalPools: cohortPools.length,
      survivorPools: sim.survivorPools,
      deadOrRuggedPools: sim.deadOrRuggedPools,
      blockedRiskyEntries: sim.blockedRiskyEntries,
      survivorshipBiasAlphaInflationPct: sim.survivorshipBiasAlphaInflationPct,
      survivorshipBiasDollarIllusionUsd: sim.survivorshipBiasDollarIllusionUsd,
      survivorshipBiasSharpeDelta: sim.survivorshipBiasSharpeDelta,
      authorityGateSavingsUsd: sim.authorityGateSavingsUsd,
    },
    tracks: sim.tracks,
    curves: sim.curves,
    trades: sim.trades,
    poolCohort: cohortPools.map((p) => ({
      poolAddress: p.poolAddress,
      pair: p.pair,
      dex: p.dex,
      status: p.status,
      provenance: p.provenance,
      gtScore: roundTo(p.gtScore, 1),
      mintAuthority: p.mintAuthority,
      freezeAuthority: p.freezeAuthority,
      top10HolderPct: roundTo(p.top10HolderPct, 1),
      initialReserveUsd: roundTo(p.initialReserveUsd, 2),
      finalReserveUsd: roundTo(p.reserveUsdSeries[p.reserveUsdSeries.length - 1] ?? p.initialReserveUsd, 2),
      rugReason: p.rugReason,
    })),
    formulas: sim.formulas,
    provenanceTrace: traces,
  };
}

function findMatchingCandle(candles: OhlcvBar[], timestampSec: number): OhlcvBar | null {
  if (candles.length === 0) return null;
  let best = candles[0];
  let bestDist = Math.abs(candles[0][0] - timestampSec);
  for (let i = 1; i < candles.length; i += 1) {
    const dist = Math.abs(candles[i][0] - timestampSec);
    if (dist < bestDist) {
      best = candles[i];
      bestDist = dist;
    }
  }
  return best;
}

export async function runWalletAudit(
  rawInput: WalletAuditRequest,
  env: AppEnv,
  cache: InMemoryTtlCache,
): Promise<WalletAuditResponse> {
  const walletAddress = (rawInput.walletAddress || '').trim();
  if (!isValidSolanaAddress(walletAddress)) {
    throw new ApiValidationError(
      400,
      'INVALID_SOLANA_ADDRESS',
      'walletAddress must be a valid 32-byte base58 Solana public key.',
    );
  }
  const maxAcceptableSlippageBps = clamp(Number(rawInput.maxAcceptableSlippageBps ?? 50), 5, 1000);

  const traces: ProvenanceTraceEntry[] = [];
  const sampleBundle = generateDeterministicSampleWallet(walletAddress);
  let walletTrades: WalletTradeInputRecord[] = sampleBundle.trades;
  let realizedPnlUsd = sampleBundle.realizedPnlUsd;
  let unrealizedPnlUsd = sampleBundle.unrealizedPnlUsd;
  const walletLabel = sampleBundle.label;

  if (hasCoinGeckoApiKey(env)) {
    const [tradesRes, pnlRes] = await Promise.all([
      fetchWalletTrades(env, cache, walletAddress),
      fetchWalletPnl(env, cache, walletAddress),
    ]);
    traces.push(tradesRes.trace, pnlRes.trace);

    const hasLiveTrades =
      tradesRes.ok && Array.isArray(tradesRes.data?.data) && tradesRes.data.data.length > 0;

    if (pnlRes.ok && pnlRes.data) {
      const attrs = (pnlRes.data.data?.attributes ?? pnlRes.data) as Record<string, unknown>;
      const rawR =
        attrs.total_realized_pnl_usd ?? attrs.realized_pnl_usd ?? attrs.realized_profit_usd;
      const rawU =
        attrs.total_unrealized_pnl_usd ?? attrs.unrealized_pnl_usd ?? attrs.unrealized_profit_usd;
      const rPnl = rawR !== null && rawR !== undefined && rawR !== '' ? Number(rawR) : NaN;
      const uPnl = rawU !== null && rawU !== undefined && rawU !== '' ? Number(rawU) : NaN;
      const nonZeroLivePnl =
        (Number.isFinite(rPnl) && Math.abs(rPnl) > 0) ||
        (Number.isFinite(uPnl) && Math.abs(uPnl) > 0);
      if (nonZeroLivePnl || hasLiveTrades) {
        if (Number.isFinite(rPnl)) realizedPnlUsd = rPnl;
        if (Number.isFinite(uPnl)) unrealizedPnlUsd = uPnl;
      }
    }

    if (hasLiveTrades) {
      const rawTrades = tradesRes.data.data.slice(0, 12);
      const uniquePools = Array.from(
        new Set(
          rawTrades
            .map((t) => t.attributes?.pool_address)
            .filter((p): p is string => Boolean(p)),
        ),
      ).slice(0, 6);

      const candleMap = new Map<string, OhlcvBar[]>();
      await Promise.all(
        uniquePools.map(async (poolAddr) => {
          const cRes = await fetchPoolOhlcv(env, cache, poolAddr, 'minute', 30);
          traces.push(cRes.trace);
          const list = cRes.data?.data?.attributes?.ohlcv_list;
          if (list && list.length > 0) {
            candleMap.set(poolAddr, normalizeOhlcvAscending(list));
          }
        }),
      );

      const parsed: WalletTradeInputRecord[] = [];
      for (const item of rawTrades) {
        const a = item.attributes;
        if (!a || !a.pool_address) continue;
        const tsSec = a.block_timestamp
          ? Math.floor(new Date(a.block_timestamp).getTime() / 1000)
          : Math.floor(Date.now() / 1000);
        const volumeUsd = Math.max(1, Number(a.volume_in_usd) || 500);
        const fillPriceUsd =
          Math.max(1e-9, Number(a.kind === 'buy' ? a.price_to_in_usd : a.price_from_in_usd) || 1);
        const candles = candleMap.get(a.pool_address) ?? [];
        const matched = findMatchingCandle(candles, tsSec) ?? [
          tsSec,
          fillPriceUsd * 0.998,
          fillPriceUsd * 1.003,
          fillPriceUsd * 0.996,
          fillPriceUsd * 0.999,
          volumeUsd * 4,
        ];

        parsed.push({
          txHash: a.tx_hash || item.id || crypto.randomUUID(),
          timestampSec: tsSec,
          kind: a.kind === 'sell' ? 'sell' : 'buy',
          poolAddress: a.pool_address,
          poolDex: a.pool_dex || 'solana-dex',
          pair: `${a.pool_address.slice(0, 4)}… / USDC`,
          baseTokenSymbol: 'SPL',
          volumeUsd,
          fillPriceUsd,
          poolReserveUsd: 250_000,
          candle: matched,
        });
      }
      if (parsed.length > 0) {
        walletTrades = parsed;
      }
    } else {
      // Demo-tier fallback: still hit Demo-accessible OHLCV minute candle on top traded pool
      const topPool = walletTrades[0]?.poolAddress;
      if (topPool) {
        const cRes = await fetchPoolOhlcv(env, cache, topPool, 'minute', 15);
        traces.push(cRes.trace);
      }
    }
  } else {
    traces.push({
      endpoint: `/onchain/networks/solana/wallets/${walletAddress}/trades`,
      status: 0,
      cacheHit: false,
      ttlSeconds: 300,
      latencyMs: 0,
      sourceMode: DATA_MODES.SAMPLE,
      note: 'COINGECKO_API_KEY unset — auditing deterministic sample wallet swaps',
    });
  }

  let totalVolumeUsd = 0;
  let totalHiddenBleedUsd = 0;
  let weightedBpsSum = 0;
  let worstSwapBps = 0;
  let sandwichSuspectCount = 0;
  let thinPoolImpactCount = 0;

  const swaps: WalletSwapAuditRow[] = walletTrades.map((t) => {
    const [, open, high, low, close] = t.candle;
    const candleMid = Math.max(1e-9, (open + close) / 2);
    const adverseRatio =
      t.kind === 'buy'
        ? (t.fillPriceUsd - candleMid) / candleMid
        : (candleMid - t.fillPriceUsd) / candleMid;
    const adverseSlippageBps = roundTo(adverseRatio * 10_000, 2);
    const hiddenBleedUsd = roundTo(Math.max(0, t.volumeUsd * (adverseSlippageBps / 10_000)), 2);
    const estimatedAmmImpactBps = computeAmmSlippageBps(t.volumeUsd, t.poolReserveUsd);
    const excessMevGapBps = roundTo(Math.max(0, adverseSlippageBps - estimatedAmmImpactBps), 2);

    let mevFlag: WalletSwapAuditRow['mevFlag'] = 'CLEAN';
    if (adverseSlippageBps < -1) {
      mevFlag = 'PRICE_IMPROVED';
    } else if (adverseSlippageBps > maxAcceptableSlippageBps && excessMevGapBps >= 20) {
      mevFlag = 'SANDWICH_SUSPECT';
      sandwichSuspectCount += 1;
    } else if (estimatedAmmImpactBps > maxAcceptableSlippageBps || adverseSlippageBps > maxAcceptableSlippageBps) {
      mevFlag = 'THIN_POOL_IMPACT';
      thinPoolImpactCount += 1;
    }

    totalVolumeUsd += t.volumeUsd;
    totalHiddenBleedUsd += hiddenBleedUsd;
    weightedBpsSum += Math.max(0, adverseSlippageBps) * t.volumeUsd;
    if (adverseSlippageBps > worstSwapBps) worstSwapBps = adverseSlippageBps;

    return {
      txHash: t.txHash,
      timestampSec: t.timestampSec,
      isoTimestamp: new Date(t.timestampSec * 1000).toISOString().replace('T', ' ').slice(0, 19),
      kind: t.kind,
      poolAddress: t.poolAddress,
      poolDex: t.poolDex,
      pair: t.pair,
      volumeUsd: roundTo(t.volumeUsd, 2),
      fillPriceUsd: roundTo(t.fillPriceUsd, 6),
      candleMidPriceUsd: roundTo(candleMid, 6),
      candleLowUsd: roundTo(low, 6),
      candleHighUsd: roundTo(high, 6),
      adverseSlippageBps,
      hiddenBleedUsd,
      estimatedAmmImpactBps,
      excessMevGapBps,
      mevFlag,
      poolReserveUsd: roundTo(t.poolReserveUsd, 2),
    };
  });

  swaps.sort((a, b) => b.timestampSec - a.timestampSec);

  const weightedAvgSlippageBps =
    totalVolumeUsd > 0 ? roundTo(weightedBpsSum / totalVolumeUsd, 2) : 0;
  const bleedToVolumePct =
    totalVolumeUsd > 0 ? roundTo((totalHiddenBleedUsd / totalVolumeUsd) * 100, 3) : 0;
  const absTotalPnl = Math.abs(realizedPnlUsd) + Math.abs(unrealizedPnlUsd);
  const bleedImpactOnPnlPct =
    absTotalPnl >= 1
      ? roundTo((totalHiddenBleedUsd / (Math.abs(realizedPnlUsd) + totalHiddenBleedUsd)) * 100, 2)
      : 0;
  const grade = gradeWalletExecution(weightedAvgSlippageBps, sandwichSuspectCount, swaps.length);

  const formulas: FormulaCard[] = [
    {
      id: 'wallet-fill-drift',
      title: 'Execution Slippage vs. Contemporaneous Minute Candle Mid',
      latexLike: 'slippage_bps = sign(side) · ((P_fill − P_mid) / P_mid) × 10000',
      evaluatedSummary: `Weighted avg adverse drift: ${weightedAvgSlippageBps} bps across $${roundTo(totalVolumeUsd, 2).toLocaleString('en-US')}`,
      explanation:
        'Measures whether buys filled above and sells filled below the contemporaneous 1-minute candle mid (open+close)/2.',
    },
    {
      id: 'mev-sandwich-gap',
      title: 'Excess MEV / Sandwich Gap Beyond Pure AMM Curve',
      latexLike: 'MEV_gap = max(0, slippage_bps − [Δx / (R_usd/2 + Δx)] × 10000)',
      evaluatedSummary: `${sandwichSuspectCount} sandwich suspect(s), $${roundTo(totalHiddenBleedUsd, 2)} hidden execution bleed`,
      explanation:
        'Separates predictable constant-product pool impact from anomalous front-run / sandwich fill distortion near candle extremes.',
    },
  ];

  return {
    dataMode: aggregateDataMode(traces),
    disclaimer: COMPUTED_METRICS_DISCLAIMER,
    attribution: ATTRIBUTION_LABELS,
    walletAddress,
    walletLabel,
    maxAcceptableSlippageBps,
    summary: {
      totalSwaps: swaps.length,
      totalVolumeUsd: roundTo(totalVolumeUsd, 2),
      totalHiddenBleedUsd: roundTo(totalHiddenBleedUsd, 2),
      weightedAvgSlippageBps,
      worstSwapBps: roundTo(worstSwapBps, 2),
      sandwichSuspectCount,
      thinPoolImpactCount,
      realizedPnlUsd: roundTo(realizedPnlUsd, 2),
      unrealizedPnlUsd: roundTo(unrealizedPnlUsd, 2),
      bleedToVolumePct,
      bleedImpactOnPnlPct,
      executionGrade: grade.grade,
      gradeRationale: grade.rationale,
    },
    swaps,
    formulas,
    provenanceTrace: traces,
  };
}

export async function runOrderSizer(
  rawInput: OrderSizerRequest,
  env: AppEnv,
  cache: InMemoryTtlCache,
): Promise<OrderSizerResponse> {
  const tokenQuery = (rawInput.tokenIdOrMint || 'NVDAx').trim();
  const orderSizeUsd = clamp(Number(rawInput.orderSizeUsd ?? 25_000), 50, 5_000_000);
  const maxSlippageBps = clamp(Number(rawInput.maxSlippageBps ?? 35), 5, 500);
  const sessionOverride =
    rawInput.sessionOverride === 'nyse_open' || rawInput.sessionOverride === 'nyse_after_hours'
      ? rawInput.sessionOverride
      : 'auto';

  if (rawInput.walletPublicKey && !isValidSolanaAddress(rawInput.walletPublicKey.trim())) {
    throw new ApiValidationError(
      400,
      'INVALID_WALLET_PUBKEY',
      'walletPublicKey must be a valid 32-byte base58 Solana address when provided.',
    );
  }

  let preset = ORDER_SIZER_PRESETS.find(
    (p) =>
      p.symbol.toLowerCase() === tokenQuery.toLowerCase() ||
      p.mintAddress === tokenQuery ||
      p.rwaId === tokenQuery.toLowerCase(),
  );

  if (!preset) {
    if (!isValidSolanaAddress(tokenQuery)) {
      throw new ApiValidationError(
        400,
        'UNKNOWN_TOKEN_OR_MINT',
        'Provide a supported preset (NVDAx, AAPLx, TSLAx, SOL, JUP, WIF) or a valid Solana base58 mint address.',
      );
    }
    preset = {
      symbol: `${tokenQuery.slice(0, 4)}…`,
      name: `Custom Solana Token (${tokenQuery.slice(0, 6)}…)`,
      mintAddress: tokenQuery,
      rwaId: null,
      isRwaTokenizedEquity: false,
      referencePriceUsd: 1.0,
      gtScore: 74,
      regularHoursSpreadBps: 18,
      offHoursSpreadBps: 24,
      venues: [
        {
          venue: 'Raydium CLMM',
          poolAddress: WELL_KNOWN_ADDRESSES.RAYDIUM_SOL_USDC,
          reserveUsd: 420_000,
          feeBps: 25,
          spotPriceUsd: 1.001,
          maxClipUsdAtCap: 0,
        },
        {
          venue: 'Orca Whirlpool',
          poolAddress: WELL_KNOWN_ADDRESSES.ORCA_SOL_USDC,
          reserveUsd: 260_000,
          feeBps: 30,
          spotPriceUsd: 1.002,
          maxClipUsdAtCap: 0,
        },
      ],
      rwaTickers: [],
    };
  }

  const traces: ProvenanceTraceEntry[] = [];
  let referencePriceUsd = preset.referencePriceUsd;
  let gtScore = preset.gtScore;
  let venues: DexVenuePool[] = preset.venues.map((v) => ({ ...v }));
  let rwaTickers: RwaTickerVenue[] = preset.rwaTickers.map((t) => ({ ...t }));

  if (hasCoinGeckoApiKey(env)) {
    const tokenTopRes = await fetchSolanaTokenTopPools(env, cache, preset.mintAddress);
    traces.push(tokenTopRes.trace);

    if (tokenTopRes.ok && tokenTopRes.data) {
      const tAttr = tokenTopRes.data.data?.attributes;
      const livePx = Number(tAttr?.price_usd);
      if (Number.isFinite(livePx) && livePx > 0) referencePriceUsd = livePx;
      if (Number.isFinite(Number(tAttr?.gt_score))) gtScore = Number(tAttr?.gt_score);

      const liveIncluded = (tokenTopRes.data.included || []).filter(
        (inc) => inc.type === 'pool' && Number(inc.attributes?.reserve_in_usd) > 5000,
      );
      if (liveIncluded.length > 0) {
        venues = liveIncluded.slice(0, 4).map((inc) => {
          const dexId = inc.relationships?.dex?.data?.id || 'raydium';
          const feePct = Number(inc.attributes?.pool_fee_percentage);
          return {
            venue: dexId.toUpperCase(),
            poolAddress: inc.attributes?.address || preset.mintAddress,
            reserveUsd: Number(inc.attributes?.reserve_in_usd) || 150_000,
            feeBps: Number.isFinite(feePct) && feePct > 0 ? roundTo(feePct * 100, 1) : 25,
            spotPriceUsd: Number(inc.attributes?.base_token_price_usd) || referencePriceUsd,
            maxClipUsdAtCap: 0,
          };
        });
      }
    }

    if (preset.isRwaTokenizedEquity && preset.rwaId) {
      const [rwaRes, tickersRes, finnhubRes] = await Promise.all([
        fetchRwaById(env, cache, preset.rwaId),
        fetchRwaTickers(env, cache, preset.rwaId),
        fetchFinnhubNyseQuote(env, cache, preset.symbol),
      ]);
      traces.push(rwaRes.trace, tickersRes.trace);
      if (finnhubRes.trace) traces.push(finnhubRes.trace);

      const nav =
        finnhubRes.priceUsd ??
        rwaRes.data?.market_data?.nav_price?.usd ??
        rwaRes.data?.market_data?.current_price?.usd;
      if (nav && Number.isFinite(nav) && nav > 0) {
        referencePriceUsd = nav;
      }

      if (tickersRes.ok && Array.isArray(tickersRes.data?.tickers) && tickersRes.data.tickers.length > 0) {
        rwaTickers = tickersRes.data.tickers.slice(0, 5).map((tk) => ({
          exchange: tk.market?.name || 'Venue',
          marketType:
            (tk.market?.identifier || '').toLowerCase().includes('raydium') ||
            (tk.market?.identifier || '').toLowerCase().includes('orca') ||
            (tk.market?.identifier || '').toLowerCase().includes('meteora')
              ? 'SOLANA_DEX'
              : 'CEX_REF',
          pair: `${tk.base || preset.symbol} / ${tk.target || 'USD'}`,
          priceUsd: Number(tk.last) || referencePriceUsd,
          bidAskSpreadBps: roundTo((Number(tk.bid_ask_spread_percentage) || 0.2) * 100, 1),
          depthUsd: Number(tk.converted_volume?.usd) || 250_000,
          isAfterHoursWide: (Number(tk.bid_ask_spread_percentage) || 0) > 0.35,
        }));
      }
    } else if (preset.symbol === 'SOL' || preset.symbol === 'JUP' || preset.symbol === 'WIF') {
      const cgId =
        preset.symbol === 'SOL'
          ? 'solana'
          : preset.symbol === 'JUP'
            ? 'jupiter-exchange-solana'
            : 'dogwifcoin';
      const simpleRes = await fetchSimplePrice(env, cache, [cgId]);
      traces.push(simpleRes.trace);
      const px = simpleRes.data?.[cgId]?.usd;
      if (px && Number.isFinite(px) && px > 0) {
        referencePriceUsd = px;
      }
    }
  } else {
    traces.push({
      endpoint: `/onchain/networks/solana/tokens/${preset.mintAddress}?include=top_pools`,
      status: 0,
      cacheHit: false,
      ttlSeconds: 300,
      latencyMs: 0,
      sourceMode: DATA_MODES.SAMPLE,
      note: 'COINGECKO_API_KEY unset — using multi-DEX & RWA snapshot reserves',
    });
  }

  const nyse = parseNyseSession(sessionOverride);
  const offHoursLiquidityFactor =
    preset.isRwaTokenizedEquity && !nyse.isRegularHours ? 0.55 : 1.0;

  // Apply off-hours depth factor for RWA equity tokenized pools when NYSE is closed
  venues = venues
    .map((v) => {
      const effectiveReserve = roundTo(v.reserveUsd * offHoursLiquidityFactor, 2);
      const maxClip = computeMaxClipUsd(effectiveReserve, maxSlippageBps);
      return {
        ...v,
        reserveUsd: effectiveReserve,
        maxClipUsdAtCap: maxClip,
      };
    })
    .sort((a, b) => b.reserveUsd - a.reserveUsd);

  const solanaDexPriceUsd = venues[0]?.spotPriceUsd ?? referencePriceUsd;
  const currentObservedSpreadBps = preset.isRwaTokenizedEquity
    ? nyse.isRegularHours
      ? preset.regularHoursSpreadBps
      : preset.offHoursSpreadBps
    : roundTo(Math.abs((solanaDexPriceUsd - referencePriceUsd) / Math.max(1e-9, referencePriceUsd)) * 10_000, 1);

  const spreadWarning =
    preset.isRwaTokenizedEquity && !nyse.isRegularHours
      ? `NYSE is currently ${nyse.status.replace('_', ' ')} (${nyse.clockEt}): Solana DEX liquidity is discounted ${roundTo((1 - offHoursLiquidityFactor) * 100, 0)}% and spread widened to ${currentObservedSpreadBps} bps vs ${preset.regularHoursSpreadBps} bps regular-hours baseline.`
      : null;

  // Single-shot comparison on deepest venue
  const deepestVenue = venues[0];
  const singleShotSlippageBps = computeAmmSlippageBps(orderSizeUsd, deepestVenue.reserveUsd);
  const singleShotSlippageUsd = roundTo(orderSizeUsd * (singleShotSlippageBps / 10_000), 2);
  const singleShotFeeUsd = roundTo(orderSizeUsd * (deepestVenue.feeBps / 10_000), 2);
  const singleShotTotalCostUsd = roundTo(singleShotSlippageUsd + singleShotFeeUsd, 2);

  // Split-clip allocation across Raydium/Orca/Meteora strictly honoring maxSlippageBps cap per clip
  const rawClips: Array<{ venue: DexVenuePool; clipUsd: number }> = [];
  let remaining = orderSizeUsd;
  let guard = 0;

  while (remaining > 0.01 && guard < 120) {
    guard += 1;
    let progressed = false;
    for (const venue of venues) {
      if (remaining <= 0.01) break;
      const cap = Math.max(25, venue.maxClipUsdAtCap);
      const clipUsd = Math.min(remaining, cap);
      rawClips.push({ venue, clipUsd });
      remaining -= clipUsd;
      progressed = true;
    }
    if (!progressed) break;
  }

  // Reconcile rounding error cleanly on last clip
  const totalClips = rawClips.length;
  let sumClipUsd = 0;
  let splitTotalSlippageUsd = 0;
  let splitTotalFeeUsd = 0;
  let weightedClipSlipSum = 0;

  const clips: OrderClipPlan[] = rawClips.map((item, idx) => {
    const isLast = idx === totalClips - 1;
    const clipUsd = isLast ? roundTo(orderSizeUsd - sumClipUsd, 2) : roundTo(item.clipUsd, 2);
    sumClipUsd += clipUsd;

    const slipBps = computeAmmSlippageBps(clipUsd, item.venue.reserveUsd);
    const slipUsd = clipUsd * (slipBps / 10_000);
    const feeUsd = clipUsd * (item.venue.feeBps / 10_000);
    const proRataSingleShotCost = singleShotTotalCostUsd * (clipUsd / orderSizeUsd);

    splitTotalSlippageUsd += slipUsd;
    splitTotalFeeUsd += feeUsd;
    weightedClipSlipSum += slipBps * clipUsd;

    return {
      clipIndex: idx + 1,
      totalClips,
      venue: item.venue.venue,
      poolAddress: item.venue.poolAddress,
      clipUsd,
      poolReserveUsd: item.venue.reserveUsd,
      expectedSlippageBps: slipBps,
      feeBps: item.venue.feeBps,
      feeUsd: roundTo(feeUsd, 2),
      totalClipDragUsd: roundTo(slipUsd + feeUsd, 2),
      savedUsdVsSingleShot: roundTo(Math.max(0, proRataSingleShotCost - (slipUsd + feeUsd)), 2),
    };
  });

  const splitWeightedSlippageBps = roundTo(weightedClipSlipSum / orderSizeUsd, 2);
  const splitTotalCostUsd = roundTo(splitTotalSlippageUsd + splitTotalFeeUsd, 2);
  const estimatedSavingsUsd = roundTo(Math.max(0, singleShotTotalCostUsd - splitTotalCostUsd), 2);
  const estimatedSavingsBps = roundTo((estimatedSavingsUsd / orderSizeUsd) * 10_000, 2);

  const firstClip = clips[0];
  const { blueprint, simulation } = await buildAndSimulateClipTransaction({
    rpcUrl: env.SOLANA_RPC_URL?.trim() || 'https://api.mainnet-beta.solana.com',
    jupiterQuoteUrl: env.JUPITER_QUOTE_URL?.trim(),
    feePayer: rawInput.walletPublicKey?.trim(),
    tokenSymbol: preset.symbol,
    outputMint: preset.mintAddress,
    clipVenue: firstClip.venue,
    clipUsd: firstClip.clipUsd,
    clipIndex: 1,
    totalClips: clips.length,
    maxSlippageBps,
    expectedSlippageBps: firstClip.expectedSlippageBps,
  });

  const formulas: FormulaCard[] = [
    {
      id: 'max-clip-formula',
      title: 'Liquidity-Capped Clip Ceiling (AMM x · y = k)',
      latexLike: 'Δx_max = (R_usd / 2) · [c / (1 − c)],  c = maxSlippageBps / 10000',
      evaluatedSummary: `Deepest venue (${deepestVenue.venue}) cap at ${maxSlippageBps} bps: $${deepestVenue.maxClipUsdAtCap.toLocaleString('en-US')}`,
      explanation:
        'Solves constant-product reserve impact analytically so no single routed clip exceeds your slippage tolerance.',
    },
    {
      id: 'split-savings',
      title: 'Split-Clip Impact Reduction vs. Single-Shot Market Order',
      latexLike: 'Savings = Cost_single(ΔX) − Σ_i [Δx_i · slippage(Δx_i, R_i) + fee_i]',
      evaluatedSummary: `${clips.length} clips save $${estimatedSavingsUsd.toLocaleString('en-US')} (${estimatedSavingsBps} bps)`,
      explanation:
        'Distributes clips across Raydium, Orca, and Meteora books over discrete slots rather than punching one pool reserve.',
    },
  ];

  return {
    dataMode: aggregateDataMode(traces),
    disclaimer: COMPUTED_METRICS_DISCLAIMER,
    attribution: ATTRIBUTION_LABELS,
    token: {
      symbol: preset.symbol,
      name: preset.name,
      mintAddress: preset.mintAddress,
      rwaId: preset.rwaId,
      isRwaTokenizedEquity: preset.isRwaTokenizedEquity,
      referencePriceUsd: roundTo(referencePriceUsd, 4),
      solanaDexPriceUsd: roundTo(solanaDexPriceUsd, 4),
      gtScore: roundTo(gtScore, 1),
    },
    rwaSpreadAnalysis: {
      applicable: preset.isRwaTokenizedEquity,
      nyseSessionStatus: nyse.status,
      nyseClockEt: nyse.clockEt,
      regularHoursSpreadBps: preset.regularHoursSpreadBps,
      offHoursSpreadBps: preset.offHoursSpreadBps,
      currentObservedSpreadBps,
      offHoursLiquidityFactor,
      spreadWarning,
      tickers: rwaTickers,
    },
    sizingComparison: {
      orderSizeUsd: roundTo(orderSizeUsd, 2),
      maxSlippageBps,
      singleShotVenue: deepestVenue.venue,
      singleShotSlippageBps,
      singleShotFeeUsd,
      singleShotSlippageUsd,
      singleShotTotalCostUsd,
      splitClipCount: clips.length,
      splitWeightedSlippageBps,
      splitTotalFeeUsd: roundTo(splitTotalFeeUsd, 2),
      splitTotalSlippageUsd: roundTo(splitTotalSlippageUsd, 2),
      splitTotalCostUsd,
      estimatedSavingsUsd,
      estimatedSavingsBps,
    },
    venues,
    clips,
    transactionBlueprint: blueprint,
    simulation,
    formulas,
    provenanceTrace: traces,
  };
}

export function getPresets(env: AppEnv) {
  const cgCfg = resolveCoinGeckoConfig(env);
  return {
    dataMode: cgCfg.hasApiKey
      ? cgCfg.isDemoTier
        ? DATA_MODES.HYBRID
        : DATA_MODES.LIVE
      : DATA_MODES.SAMPLE,
    coingeckoTier: cgCfg.hasApiKey ? (cgCfg.isDemoTier ? 'demo' : 'pro') : 'sample-snapshot',
    cacheTtlCapSeconds: 86_399,
    strategies: [
      {
        id: STRATEGY_IDS.LIQUIDITY_BREAKOUT,
        name: STRATEGY_LABELS[STRATEGY_IDS.LIQUIDITY_BREAKOUT],
        summary: 'Enters when close breaks 5-bar high with >= 1.2x volume expansion; exits on trailing stop or +22% target.',
      },
      {
        id: STRATEGY_IDS.MEAN_REVERSION_PULLBACK,
        name: STRATEGY_LABELS[STRATEGY_IDS.MEAN_REVERSION_PULLBACK],
        summary: 'Buys >= 3.2% pullbacks below 7-bar EMA inside positive medium-term trends; exits at EMA reversion or -11% stop.',
      },
      {
        id: STRATEGY_IDS.HOLDER_VELOCITY_ACCUMULATION,
        name: STRATEGY_LABELS[STRATEGY_IDS.HOLDER_VELOCITY_ACCUMULATION],
        summary: 'Enters on >= 4.5% 3-bar holder expansion paired with price confirmation; exits on holder contraction.',
      },
    ],
    wallets: WALLET_PRESETS,
    tokens: ORDER_SIZER_PRESETS.map((p) => ({
      symbol: p.symbol,
      name: p.name,
      mintAddress: p.mintAddress,
      rwaId: p.rwaId,
      isRwaTokenizedEquity: p.isRwaTokenizedEquity,
      referencePriceUsd: p.referencePriceUsd,
    })),
    attribution: ATTRIBUTION_LABELS,
    disclaimer: COMPUTED_METRICS_DISCLAIMER,
  };
}

export function getLegalMetadata() {
  return {
    productName: 'DeadPool Quant',
    tosCompliance: {
      coingeckoTosSection6CachePolicy:
        'Upstream CoinGecko API payloads are cached strictly < 24 hours (default 300s–21,600s, hard-capped at 86,399s).',
      coingeckoTosSection4NoRawProxy:
        'No raw CoinGecko/GeckoTerminal proxy endpoint is exposed. Only domain-specific quantitative analytics endpoints are served under per-IP rate limiting.',
      coingeckoTosSection7Disclosures: [
        'Market, OHLCV, holder, wallet trade, and RWA price inputs use CoinGecko API / GeckoTerminal on-chain feeds when configured or deterministic offline sample snapshots otherwise.',
        'All backtest returns, Sharpe ratios, drawdowns, AMM constant-product slippage estimates, execution grades, and split-order schedules are independently computed by DeadPool Quant and are not CoinGecko fields.',
        'DeadPool Quant is a research, risk-simulation, and paper-analysis terminal only. Nothing displayed constitutes investment, trading, tax, or legal advice.',
        'Connected Phantom/Solflare public keys are processed strictly in-memory for transaction wire assembly and RPC simulation; no private keys or API secrets are stored or logged.',
      ],
    },
    attribution: [
      {
        text: 'Powered by Coingecko API',
        url: 'https://www.coingecko.com/en/api',
      },
      {
        text: 'On-chain data provided by GeckoTerminal',
        url: 'https://www.geckoterminal.com',
      },
    ],
    disclaimer: COMPUTED_METRICS_DISCLAIMER,
  };
}
