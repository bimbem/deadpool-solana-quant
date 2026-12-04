export interface FetcherLike {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

export interface AppEnv {
  ASSETS?: FetcherLike;
  COINGECKO_API_KEY?: string;
  COINGECKO_BASE_URL?: string;
  FINNHUB_API_KEY?: string;
  SOLANA_RPC_URL?: string;
  JUPITER_QUOTE_URL?: string;
  CACHE_TTL_SECONDS?: string;
  RATE_LIMIT_PER_MIN?: string;
  ENVIRONMENT?: string;
}

export const DATA_MODES = {
  LIVE: 'live-coingecko-pro',
  HYBRID: 'hybrid-live-coingecko',
  SAMPLE: 'sample-snapshot',
} as const;

export type DataMode = (typeof DATA_MODES)[keyof typeof DATA_MODES];

export const STRATEGY_IDS = {
  LIQUIDITY_BREAKOUT: 'liquidity_breakout',
  MEAN_REVERSION_PULLBACK: 'mean_reversion_pullback',
  HOLDER_VELOCITY_ACCUMULATION: 'holder_velocity_accumulation',
} as const;

export type StrategyId = (typeof STRATEGY_IDS)[keyof typeof STRATEGY_IDS];

export const POOL_STATUS = {
  SURVIVOR: 'SURVIVOR',
  DEAD_POOL: 'DEAD_POOL',
  RUGGED: 'RUGGED',
} as const;

export type PoolStatus = (typeof POOL_STATUS)[keyof typeof POOL_STATUS];

export interface ProvenanceTraceEntry {
  endpoint: string;
  status: number;
  cacheHit: boolean;
  ttlSeconds: number;
  latencyMs: number;
  sourceMode: DataMode;
  note: string;
}

/** [timestampSec, open, high, low, close, volumeUsd] */
export type OhlcvBar = [number, number, number, number, number, number];

export interface HolderPoint {
  timestampSec: number;
  holders: number;
}

export interface BacktestPoolRecord {
  poolAddress: string;
  baseTokenAddress: string;
  pair: string;
  dex: string;
  status: PoolStatus;
  provenance: DataMode;
  gtScore: number;
  mintAuthority: string;
  freezeAuthority: string;
  top10HolderPct: number;
  initialReserveUsd: number;
  reserveUsdSeries: number[];
  ohlcv: OhlcvBar[];
  holdersChart: HolderPoint[];
  rugBarIndex?: number;
  rugReason?: string;
}

export interface BacktestRequest {
  strategy?: StrategyId;
  timeframe?: 'day' | 'hour';
  tradeSizeUsd?: number;
  poolFeeBps?: number;
  initialCapitalUsd?: number;
  applyAuthorityGate?: boolean;
  cohortFilter?: 'all' | 'survivors-vs-rugs' | 'high-beta';
}

export interface BacktestTradeLog {
  tradeId: string;
  poolAddress: string;
  pair: string;
  dex: string;
  poolStatus: PoolStatus;
  provenance: DataMode;
  gtScore: number;
  mintAuthority: string;
  freezeAuthority: string;
  top10HolderPct: number;
  entryTimestampSec: number;
  exitTimestampSec: number;
  entryPrice: number;
  exitPrice: number;
  entryReserveUsd: number;
  exitReserveUsd: number;
  tradeSizeUsd: number;
  entrySlippageBps: number;
  exitSlippageBps: number;
  roundTripFeeBps: number;
  grossPnlUsd: number;
  slippageCostUsd: number;
  feeCostUsd: number;
  netPnlUsd: number;
  netReturnPct: number;
  exitReason: string;
  authorityGateBlocked: boolean;
  authorityGateReason: string;
  rugReason?: string;
}

export interface TrackMetrics {
  label: string;
  finalEquityUsd: number;
  totalReturnPct: number;
  annualizedReturnPct: number;
  maxDrawdownPct: number;
  sharpeRatio: number;
  winRatePct: number;
  profitFactor: number;
  expectancyUsd: number;
  tradeCount: number;
  totalGrossPnlUsd: number;
  totalSlippageCostUsd: number;
  totalFeeCostUsd: number;
  totalNetPnlUsd: number;
}

export interface BacktestCurvePoint {
  timestampSec: number;
  isoDate: string;
  naiveEquityUsd: number;
  realityEquityUsd: number;
  gatedEquityUsd: number;
  naiveDrawdownPct: number;
  realityDrawdownPct: number;
  gatedDrawdownPct: number;
}

export interface FormulaCard {
  id: string;
  title: string;
  latexLike: string;
  evaluatedSummary: string;
  explanation: string;
}

export interface BacktestResponse {
  dataMode: DataMode;
  disclaimer: string;
  attribution: string[];
  params: {
    strategy: StrategyId;
    strategyName: string;
    timeframe: 'day' | 'hour';
    tradeSizeUsd: number;
    poolFeeBps: number;
    initialCapitalUsd: number;
    applyAuthorityGate: boolean;
    cohortFilter: string;
  };
  cohortSummary: {
    totalPools: number;
    survivorPools: number;
    deadOrRuggedPools: number;
    blockedRiskyEntries: number;
    survivorshipBiasAlphaInflationPct: number;
    survivorshipBiasDollarIllusionUsd: number;
    survivorshipBiasSharpeDelta: number;
    authorityGateSavingsUsd: number;
  };
  tracks: {
    naiveSurvivorOnly: TrackMetrics;
    deadPoolNetReality: TrackMetrics;
    deadPoolRiskGated: TrackMetrics;
  };
  curves: BacktestCurvePoint[];
  trades: BacktestTradeLog[];
  poolCohort: Array<{
    poolAddress: string;
    pair: string;
    dex: string;
    status: PoolStatus;
    provenance: DataMode;
    gtScore: number;
    mintAuthority: string;
    freezeAuthority: string;
    top10HolderPct: number;
    initialReserveUsd: number;
    finalReserveUsd: number;
    rugReason?: string;
  }>;
  formulas: FormulaCard[];
  provenanceTrace: ProvenanceTraceEntry[];
}

export interface WalletTradeInputRecord {
  txHash: string;
  timestampSec: number;
  kind: 'buy' | 'sell';
  poolAddress: string;
  poolDex: string;
  pair: string;
  baseTokenSymbol: string;
  volumeUsd: number;
  fillPriceUsd: number;
  poolReserveUsd: number;
  candle: OhlcvBar;
}

export interface WalletPreset {
  walletAddress: string;
  label: string;
  archetype: string;
  description: string;
}

export interface WalletAuditRequest {
  walletAddress: string;
  maxAcceptableSlippageBps?: number;
}

export interface WalletSwapAuditRow {
  txHash: string;
  timestampSec: number;
  isoTimestamp: string;
  kind: 'buy' | 'sell';
  poolAddress: string;
  poolDex: string;
  pair: string;
  volumeUsd: number;
  fillPriceUsd: number;
  candleMidPriceUsd: number;
  candleLowUsd: number;
  candleHighUsd: number;
  adverseSlippageBps: number;
  hiddenBleedUsd: number;
  estimatedAmmImpactBps: number;
  excessMevGapBps: number;
  mevFlag: 'SANDWICH_SUSPECT' | 'THIN_POOL_IMPACT' | 'PRICE_IMPROVED' | 'CLEAN';
  poolReserveUsd: number;
}

export interface WalletAuditResponse {
  dataMode: DataMode;
  disclaimer: string;
  attribution: string[];
  walletAddress: string;
  walletLabel: string;
  maxAcceptableSlippageBps: number;
  summary: {
    totalSwaps: number;
    totalVolumeUsd: number;
    totalHiddenBleedUsd: number;
    weightedAvgSlippageBps: number;
    worstSwapBps: number;
    sandwichSuspectCount: number;
    thinPoolImpactCount: number;
    realizedPnlUsd: number;
    unrealizedPnlUsd: number;
    bleedToVolumePct: number;
    bleedImpactOnPnlPct: number;
    executionGrade: 'A+' | 'A' | 'B' | 'C' | 'D' | 'F';
    gradeRationale: string;
  };
  swaps: WalletSwapAuditRow[];
  formulas: FormulaCard[];
  provenanceTrace: ProvenanceTraceEntry[];
}

export interface DexVenuePool {
  venue: 'Raydium CLMM' | 'Raydium CPMM' | 'Orca Whirlpool' | 'Meteora DLMM' | string;
  poolAddress: string;
  reserveUsd: number;
  feeBps: number;
  spotPriceUsd: number;
  maxClipUsdAtCap: number;
}

export interface RwaTickerVenue {
  exchange: string;
  marketType: 'CEX_REF' | 'SOLANA_DEX';
  pair: string;
  priceUsd: number;
  bidAskSpreadBps: number;
  depthUsd: number;
  isAfterHoursWide: boolean;
}

export interface OrderSizerRequest {
  tokenIdOrMint: string;
  orderSizeUsd: number;
  maxSlippageBps: number;
  walletPublicKey?: string;
  sessionOverride?: 'auto' | 'nyse_open' | 'nyse_after_hours';
}

export interface OrderClipPlan {
  clipIndex: number;
  totalClips: number;
  venue: string;
  poolAddress: string;
  clipUsd: number;
  poolReserveUsd: number;
  expectedSlippageBps: number;
  feeBps: number;
  feeUsd: number;
  totalClipDragUsd: number;
  savedUsdVsSingleShot: number;
}

export interface SolanaTxBlueprint {
  version: 'v0' | 'legacy';
  feePayer: string;
  recentBlockhash: string;
  placeholderBlockhash: boolean;
  serializedTxBase64: string;
  byteLength: number;
  withinMtuLimit: boolean;
  mtuLimitBytes: number;
  numRequiredSignatures: number;
  staticAccountKeys: string[];
  instructions: Array<{
    programName: string;
    programId: string;
    summary: string;
    dataHexPrefix: string;
  }>;
  jupiterRouteSource: 'jupiter-live-quote' | 'local-amm-aggregator';
  jupiterPriceImpactBps: number;
}

export interface SolanaSimulationReport {
  simulationSource: 'solana-rpc-live' | 'local-wire-verifier';
  rpcUrl: string;
  success: boolean;
  unitsConsumed: number;
  estimatedFeeLamports: number;
  wireValid: boolean;
  logs: string[];
  error: string | null;
}

export interface OrderSizerResponse {
  dataMode: DataMode;
  disclaimer: string;
  attribution: string[];
  token: {
    symbol: string;
    name: string;
    mintAddress: string;
    rwaId: string | null;
    isRwaTokenizedEquity: boolean;
    referencePriceUsd: number;
    solanaDexPriceUsd: number;
    gtScore: number;
  };
  rwaSpreadAnalysis: {
    applicable: boolean;
    nyseSessionStatus: 'REGULAR_HOURS' | 'PRE_MARKET' | 'AFTER_HOURS' | 'WEEKEND_CLOSED';
    nyseClockEt: string;
    regularHoursSpreadBps: number;
    offHoursSpreadBps: number;
    currentObservedSpreadBps: number;
    offHoursLiquidityFactor: number;
    spreadWarning: string | null;
    tickers: RwaTickerVenue[];
  };
  sizingComparison: {
    orderSizeUsd: number;
    maxSlippageBps: number;
    singleShotVenue: string;
    singleShotSlippageBps: number;
    singleShotFeeUsd: number;
    singleShotSlippageUsd: number;
    singleShotTotalCostUsd: number;
    splitClipCount: number;
    splitWeightedSlippageBps: number;
    splitTotalFeeUsd: number;
    splitTotalSlippageUsd: number;
    splitTotalCostUsd: number;
    estimatedSavingsUsd: number;
    estimatedSavingsBps: number;
  };
  venues: DexVenuePool[];
  clips: OrderClipPlan[];
  transactionBlueprint: SolanaTxBlueprint;
  simulation: SolanaSimulationReport;
  formulas: FormulaCard[];
  provenanceTrace: ProvenanceTraceEntry[];
}
