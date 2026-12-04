import { base58Encode } from './solana.ts';
import {
  DATA_MODES,
  POOL_STATUS,
  type BacktestPoolRecord,
  type DexVenuePool,
  type HolderPoint,
  type OhlcvBar,
  type PoolStatus,
  type RwaTickerVenue,
  type WalletPreset,
  type WalletTradeInputRecord,
} from './types.ts';

function deterministicPubkey(tag: string): string {
  const raw = new Uint8Array(32);
  let h = 2166136261;
  for (let i = 0; i < 32; i += 1) {
    const ch = tag.charCodeAt(i % tag.length);
    h ^= ch + i * 31;
    h = Math.imul(h, 16777619);
    raw[i] = (h >>> ((i % 4) * 8)) & 0xff;
  }
  // Ensure non-zero leading byte for clean 43-44 char base58
  raw[0] = (raw[0] % 200) + 20;
  return base58Encode(raw);
}

export const WELL_KNOWN_ADDRESSES = {
  WSOL: 'So11111111111111111111111111111111111111112',
  USDC: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  JUP: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN',
  BONK: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263',
  WIF: 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm',
  PYTH: 'HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3',
  RAYDIUM_SOL_USDC: '58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2',
  ORCA_SOL_USDC: 'HJPjoWUrhoZzkNfRpHuieeFk9WcZWjwy6PBjZ81ngndJ',
  METEORA_JUP_SOL: deterministicPubkey('meteora-jup-sol-pool-v1'),
  RAYDIUM_BONK_SOL: deterministicPubkey('raydium-bonk-sol-pool-v1'),
  METEORA_WIF_USDC: deterministicPubkey('meteora-wif-usdc-pool-v1'),
  ORCA_PYTH_USDC: deterministicPubkey('orca-pyth-usdc-pool-v1'),
  NEBULA_MINT: deterministicPubkey('deadpool-nebula-mint-v1'),
  NEBULA_POOL: deterministicPubkey('deadpool-nebula-pool-v1'),
  VORTEX_MINT: deterministicPubkey('deadpool-vortex-mint-v1'),
  VORTEX_POOL: deterministicPubkey('deadpool-vortex-pool-v1'),
  KAIJU_MINT: deterministicPubkey('deadpool-kaiju-mint-v1'),
  KAIJU_POOL: deterministicPubkey('deadpool-kaiju-pool-v1'),
  NVDAX_MINT: deterministicPubkey('rwa-nvdax-solana-mint-v1'),
  AAPLX_MINT: deterministicPubkey('rwa-aaplx-solana-mint-v1'),
  TSLAX_MINT: deterministicPubkey('rwa-tslax-solana-mint-v1'),
} as const;

interface PoolScriptSpec {
  poolAddress: string;
  baseTokenAddress: string;
  pair: string;
  dex: string;
  status: PoolStatus;
  gtScore: number;
  mintAuthority: string;
  freezeAuthority: string;
  top10HolderPct: number;
  initialPrice: number;
  initialReserveUsd: number;
  initialHolders: number;
  /** Piecewise phase returns + pullback oscillations designed to exercise all 3 strategies */
  pattern: 'survivor-steady' | 'survivor-momentum' | 'survivor-pullback' | 'rug-lp-pull' | 'rug-mint-inflation' | 'rug-freeze-dump';
  rugBarIndex?: number;
  rugReason?: string;
}

function buildCohortSeries(
  spec: PoolScriptSpec,
  timeframe: 'day' | 'hour',
  barCount = 36,
): BacktestPoolRecord {
  const stepSec = timeframe === 'day' ? 86_400 : 3600;
  // Deterministic anchor timestamp in late 2026
  const startSec = 1793577600;

  const ohlcv: OhlcvBar[] = [];
  const reserveUsdSeries: number[] = [];
  const holdersChart: HolderPoint[] = [];

  let price = spec.initialPrice;
  let reserve = spec.initialReserveUsd;
  let holders = spec.initialHolders;

  for (let i = 0; i < barCount; i += 1) {
    const ts = startSec + i * stepSec;
    const prevClose = price;
    let ret = 0.008;
    let volMult = 1.0;
    let reserveFactor = 1.006;
    let holderGrowth = 0.015;

    if (spec.pattern === 'survivor-steady') {
      // Rhythmic pullbacks followed by multi-bar volume breakouts + steady holder growth
      const mod = i % 9;
      if (mod === 2 || mod === 3) {
        ret = -0.029;
        volMult = 0.85;
        holderGrowth = 0.012;
      } else if (mod === 5 || mod === 6 || mod === 7) {
        ret = 0.038;
        volMult = 1.85;
        holderGrowth = 0.056;
      } else {
        ret = 0.011;
        volMult = 1.05;
        holderGrowth = 0.022;
      }
      reserveFactor = 1 + ret * 0.35;
    } else if (spec.pattern === 'survivor-momentum') {
      const mod = i % 10;
      if (mod === 3 || mod === 4) {
        ret = -0.036;
        volMult = 0.9;
        holderGrowth = 0.01;
      } else if (mod === 6 || mod === 7 || mod === 8) {
        ret = 0.049;
        volMult = 2.05;
        holderGrowth = 0.068;
      } else {
        ret = 0.012;
        volMult = 1.1;
        holderGrowth = 0.025;
      }
      reserveFactor = 1 + ret * 0.4;
    } else if (spec.pattern === 'survivor-pullback') {
      const mod = i % 8;
      if (mod === 1 || mod === 2) {
        ret = -0.039;
        volMult = 0.95;
        holderGrowth = 0.008;
      } else if (mod === 4 || mod === 5 || mod === 6) {
        ret = 0.044;
        volMult = 1.85;
        holderGrowth = 0.052;
      } else {
        ret = 0.009;
        volMult = 1.0;
        holderGrowth = 0.018;
      }
      reserveFactor = 1 + ret * 0.3;
    } else if (spec.pattern === 'rug-lp-pull') {
      const rugAt = spec.rugBarIndex ?? 22;
      if (i < rugAt - 4) {
        const mod = i % 7;
        if (mod === 1 || mod === 2) {
          ret = -0.042;
          volMult = 0.9;
          holderGrowth = 0.02;
        } else if (mod === 4 || mod === 5) {
          ret = 0.075;
          volMult = 2.2;
          holderGrowth = 0.08;
        } else {
          ret = 0.024;
          volMult = 1.2;
          holderGrowth = 0.04;
        }
        reserveFactor = 1 + ret * 0.35;
      } else if (i < rugAt) {
        ret = i === rugAt - 4 ? -0.045 : 0.065;
        volMult = 2.4;
        holderGrowth = 0.065;
        reserveFactor = 0.96;
      } else if (i === rugAt) {
        ret = -0.89;
        volMult = 4.5;
        holderGrowth = -0.35;
        reserveFactor = 0.045;
      } else {
        ret = -0.18;
        volMult = 0.15;
        holderGrowth = -0.08;
        reserveFactor = 0.85;
      }
    } else if (spec.pattern === 'rug-mint-inflation') {
      const rugAt = spec.rugBarIndex ?? 19;
      if (i < rugAt) {
        const mod = i % 6;
        if (mod === 1 || mod === 2) {
          ret = -0.041;
          volMult = 0.9;
          holderGrowth = 0.025;
        } else if (mod === 4) {
          ret = 0.082;
          volMult = 2.1;
          holderGrowth = 0.075;
        } else {
          ret = 0.022;
          volMult = 1.15;
          holderGrowth = 0.03;
        }
        reserveFactor = 1 + ret * 0.25;
      } else if (i === rugAt) {
        ret = -0.84;
        volMult = 3.9;
        holderGrowth = -0.22;
        reserveFactor = 0.12;
      } else {
        ret = -0.22;
        volMult = 0.2;
        holderGrowth = -0.05;
        reserveFactor = 0.82;
      }
    } else {
      // rug-freeze-dump
      const rugAt = spec.rugBarIndex ?? 25;
      if (i < rugAt) {
        const mod = i % 8;
        if (mod === 2 || mod === 3) {
          ret = -0.044;
          volMult = 0.92;
          holderGrowth = 0.015;
        } else if (mod === 5 || mod === 6) {
          ret = 0.068;
          volMult = 1.95;
          holderGrowth = 0.062;
        } else {
          ret = 0.019;
          volMult = 1.1;
          holderGrowth = 0.028;
        }
        reserveFactor = 1 + ret * 0.22;
      } else if (i === rugAt) {
        ret = -0.92;
        volMult = 3.6;
        holderGrowth = -0.4;
        reserveFactor = 0.06;
      } else {
        ret = -0.15;
        volMult = 0.1;
        holderGrowth = -0.04;
        reserveFactor = 0.88;
      }
    }

    if (timeframe === 'hour') {
      // Keep hourly simulation distinct while preserving breakout/rug geometry
      ret *= 0.88;
    }

    price = Math.max(1e-7, prevClose * (1 + ret));
    reserve = Math.max(120, reserve * reserveFactor);
    holders = Math.max(18, Math.round(holders * (1 + holderGrowth)));

    const high = Math.max(prevClose, price) * (1 + 0.014);
    const low = Math.min(prevClose, price) * (1 - 0.014);
    const baseVolume = spec.initialReserveUsd * 0.42 * volMult;

    ohlcv.push([
      ts,
      Number(prevClose.toFixed(6)),
      Number(high.toFixed(6)),
      Number(low.toFixed(6)),
      Number(price.toFixed(6)),
      Number(baseVolume.toFixed(2)),
    ]);
    reserveUsdSeries.push(Number(reserve.toFixed(2)));
    holdersChart.push({ timestampSec: ts, holders });
  }

  return {
    poolAddress: spec.poolAddress,
    baseTokenAddress: spec.baseTokenAddress,
    pair: spec.pair,
    dex: spec.dex,
    status: spec.status,
    provenance: DATA_MODES.SAMPLE,
    gtScore: spec.gtScore,
    mintAuthority: spec.mintAuthority,
    freezeAuthority: spec.freezeAuthority,
    top10HolderPct: spec.top10HolderPct,
    initialReserveUsd: spec.initialReserveUsd,
    reserveUsdSeries,
    ohlcv,
    holdersChart,
    rugBarIndex: spec.rugBarIndex,
    rugReason: spec.rugReason,
  };
}

const COHORT_SPECS: PoolScriptSpec[] = [
  {
    poolAddress: WELL_KNOWN_ADDRESSES.RAYDIUM_SOL_USDC,
    baseTokenAddress: WELL_KNOWN_ADDRESSES.WSOL,
    pair: 'SOL / USDC',
    dex: 'Raydium CLMM',
    status: POOL_STATUS.SURVIVOR,
    gtScore: 96.4,
    mintAuthority: 'no',
    freezeAuthority: 'no',
    top10HolderPct: 16.2,
    initialPrice: 178.4,
    initialReserveUsd: 18_400_000,
    initialHolders: 1_240_000,
    pattern: 'survivor-steady',
  },
  {
    poolAddress: WELL_KNOWN_ADDRESSES.METEORA_JUP_SOL,
    baseTokenAddress: WELL_KNOWN_ADDRESSES.JUP,
    pair: 'JUP / SOL',
    dex: 'Meteora DLMM',
    status: POOL_STATUS.SURVIVOR,
    gtScore: 92.1,
    mintAuthority: 'no',
    freezeAuthority: 'no',
    top10HolderPct: 24.5,
    initialPrice: 1.12,
    initialReserveUsd: 4_850_000,
    initialHolders: 585_000,
    pattern: 'survivor-momentum',
  },
  {
    poolAddress: WELL_KNOWN_ADDRESSES.RAYDIUM_BONK_SOL,
    baseTokenAddress: WELL_KNOWN_ADDRESSES.BONK,
    pair: 'BONK / SOL',
    dex: 'Raydium CPMM',
    status: POOL_STATUS.SURVIVOR,
    gtScore: 89.7,
    mintAuthority: 'no',
    freezeAuthority: 'no',
    top10HolderPct: 21.8,
    initialPrice: 0.000028,
    initialReserveUsd: 3_150_000,
    initialHolders: 790_000,
    pattern: 'survivor-pullback',
  },
  {
    poolAddress: WELL_KNOWN_ADDRESSES.METEORA_WIF_USDC,
    baseTokenAddress: WELL_KNOWN_ADDRESSES.WIF,
    pair: 'WIF / USDC',
    dex: 'Meteora DLMM',
    status: POOL_STATUS.SURVIVOR,
    gtScore: 87.3,
    mintAuthority: 'no',
    freezeAuthority: 'no',
    top10HolderPct: 27.4,
    initialPrice: 2.34,
    initialReserveUsd: 2_650_000,
    initialHolders: 215_000,
    pattern: 'survivor-momentum',
  },
  {
    poolAddress: WELL_KNOWN_ADDRESSES.ORCA_PYTH_USDC,
    baseTokenAddress: WELL_KNOWN_ADDRESSES.PYTH,
    pair: 'PYTH / USDC',
    dex: 'Orca Whirlpool',
    status: POOL_STATUS.SURVIVOR,
    gtScore: 90.8,
    mintAuthority: 'no',
    freezeAuthority: 'no',
    top10HolderPct: 29.1,
    initialPrice: 0.42,
    initialReserveUsd: 1_920_000,
    initialHolders: 162_000,
    pattern: 'survivor-pullback',
  },
  {
    poolAddress: WELL_KNOWN_ADDRESSES.NEBULA_POOL,
    baseTokenAddress: WELL_KNOWN_ADDRESSES.NEBULA_MINT,
    pair: 'NEBULA / SOL',
    dex: 'Raydium CPMM',
    status: POOL_STATUS.RUGGED,
    gtScore: 48.2,
    mintAuthority: 'no',
    freezeAuthority: 'no',
    top10HolderPct: 62.4,
    initialPrice: 0.041,
    initialReserveUsd: 78_000,
    initialHolders: 1_850,
    pattern: 'rug-lp-pull',
    rugBarIndex: 22,
    rugReason: 'Deployer removed 95.5% LP reserve & dumped top-10 concentration (62.4%)',
  },
  {
    poolAddress: WELL_KNOWN_ADDRESSES.VORTEX_POOL,
    baseTokenAddress: WELL_KNOWN_ADDRESSES.VORTEX_MINT,
    pair: 'VORTEX / USDC',
    dex: 'Meteora DAMM',
    status: POOL_STATUS.DEAD_POOL,
    gtScore: 41.5,
    mintAuthority: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM',
    freezeAuthority: 'no',
    top10HolderPct: 51.0,
    initialPrice: 0.118,
    initialReserveUsd: 64_000,
    initialHolders: 1_240,
    pattern: 'rug-mint-inflation',
    rugBarIndex: 19,
    rugReason: 'Active mint_authority minted 400M tokens into pool reserve, collapsing -84%',
  },
  {
    poolAddress: WELL_KNOWN_ADDRESSES.KAIJU_POOL,
    baseTokenAddress: WELL_KNOWN_ADDRESSES.KAIJU_MINT,
    pair: 'KAIJU / SOL',
    dex: 'Raydium CPMM',
    status: POOL_STATUS.RUGGED,
    gtScore: 37.9,
    mintAuthority: 'no',
    freezeAuthority: '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU',
    top10HolderPct: 68.9,
    initialPrice: 0.0086,
    initialReserveUsd: 52_000,
    initialHolders: 980,
    pattern: 'rug-freeze-dump',
    rugBarIndex: 25,
    rugReason: 'Active freeze_authority trapped retail accounts before whale LP drain (-92%)',
  },
];

export function getSampleBacktestCohort(
  timeframe: 'day' | 'hour',
  cohortFilter: string,
): BacktestPoolRecord[] {
  const all = COHORT_SPECS.map((spec) => buildCohortSeries(spec, timeframe));
  if (cohortFilter === 'high-beta') {
    return all.filter((p) => p.pair !== 'SOL / USDC');
  }
  return all;
}

export const SAMPLE_DEAD_POOL_BENCHMARKS = (): BacktestPoolRecord[] =>
  COHORT_SPECS.filter((s) => s.status !== POOL_STATUS.SURVIVOR).map((spec) =>
    buildCohortSeries(spec, 'day'),
  );

export const WALLET_PRESETS: WalletPreset[] = [
  {
    walletAddress: '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU',
    label: 'High-Frequency Meme Chaser',
    archetype: 'Oversized Market Orders / Thin Pools',
    description: 'Chases low-liquidity meme breakouts with 200+ bps slippage settings, suffering Jito sandwich & reserve impact bleed.',
  },
  {
    walletAddress: '5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1',
    label: 'Size-Disciplined Arbitrageur',
    archetype: 'Split-Clip CLMM Router',
    description: 'Routes small clips across deep Raydium CLMM and Orca Whirlpool books with strict 25 bps slippage caps.',
  },
  {
    walletAddress: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM',
    label: 'Mid-Cap Momentum Swing',
    archetype: 'Mixed Liquidity Execution',
    description: 'Clean fills on SOL/JUP pairs offset by occasional slippage spikes on WIF/PYTH momentum entries.',
  },
];

interface SampleWalletBundle {
  label: string;
  realizedPnlUsd: number;
  unrealizedPnlUsd: number;
  trades: WalletTradeInputRecord[];
}

function makeTxHash(seed: string): string {
  const bytes = new Uint8Array(48);
  let h = 2166136261;
  for (let i = 0; i < 48; i += 1) {
    h ^= seed.charCodeAt(i % seed.length) + i * 17;
    h = Math.imul(h, 16777619);
    bytes[i] = (h >>> ((i % 4) * 8)) & 0xff;
  }
  return base58Encode(bytes);
}

const BASE_WALLET_TS = 1796169600;

export const SAMPLE_WALLETS: Record<string, SampleWalletBundle> = {
  '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU': {
    label: 'High-Frequency Meme Chaser',
    realizedPnlUsd: 3840.25,
    unrealizedPnlUsd: -612.4,
    trades: [
      {
        txHash: makeTxHash('meme-1'),
        timestampSec: BASE_WALLET_TS - 3600 * 18,
        kind: 'buy',
        poolAddress: WELL_KNOWN_ADDRESSES.NEBULA_POOL,
        poolDex: 'Raydium CPMM',
        pair: 'NEBULA / SOL',
        baseTokenSymbol: 'NEBULA',
        volumeUsd: 8400,
        fillPriceUsd: 0.0448,
        poolReserveUsd: 78_000,
        candle: [BASE_WALLET_TS - 3600 * 18, 0.0402, 0.0451, 0.0399, 0.0414, 24_500],
      },
      {
        txHash: makeTxHash('meme-2'),
        timestampSec: BASE_WALLET_TS - 3600 * 16,
        kind: 'sell',
        poolAddress: WELL_KNOWN_ADDRESSES.NEBULA_POOL,
        poolDex: 'Raydium CPMM',
        pair: 'NEBULA / SOL',
        baseTokenSymbol: 'NEBULA',
        volumeUsd: 7920,
        fillPriceUsd: 0.0392,
        poolReserveUsd: 72_000,
        candle: [BASE_WALLET_TS - 3600 * 16, 0.0431, 0.0438, 0.0389, 0.0422, 19_800],
      },
      {
        txHash: makeTxHash('meme-3'),
        timestampSec: BASE_WALLET_TS - 3600 * 14,
        kind: 'buy',
        poolAddress: WELL_KNOWN_ADDRESSES.METEORA_WIF_USDC,
        poolDex: 'Meteora DLMM',
        pair: 'WIF / USDC',
        baseTokenSymbol: 'WIF',
        volumeUsd: 16_500,
        fillPriceUsd: 2.521,
        poolReserveUsd: 1_850_000,
        candle: [BASE_WALLET_TS - 3600 * 14, 2.362, 2.528, 2.358, 2.371, 68_000],
      },
      {
        txHash: makeTxHash('meme-4'),
        timestampSec: BASE_WALLET_TS - 3600 * 11,
        kind: 'buy',
        poolAddress: WELL_KNOWN_ADDRESSES.VORTEX_POOL,
        poolDex: 'Meteora DAMM',
        pair: 'VORTEX / USDC',
        baseTokenSymbol: 'VORTEX',
        volumeUsd: 6200,
        fillPriceUsd: 0.1286,
        poolReserveUsd: 64_000,
        candle: [BASE_WALLET_TS - 3600 * 11, 0.1195, 0.1292, 0.1188, 0.1211, 18_400],
      },
      {
        txHash: makeTxHash('meme-5'),
        timestampSec: BASE_WALLET_TS - 3600 * 9,
        kind: 'sell',
        poolAddress: WELL_KNOWN_ADDRESSES.VORTEX_POOL,
        poolDex: 'Meteora DAMM',
        pair: 'VORTEX / USDC',
        baseTokenSymbol: 'VORTEX',
        volumeUsd: 5400,
        fillPriceUsd: 0.1091,
        poolReserveUsd: 58_000,
        candle: [BASE_WALLET_TS - 3600 * 9, 0.1165, 0.1172, 0.1088, 0.1149, 15_100],
      },
      {
        txHash: makeTxHash('meme-6'),
        timestampSec: BASE_WALLET_TS - 3600 * 6,
        kind: 'buy',
        poolAddress: WELL_KNOWN_ADDRESSES.RAYDIUM_BONK_SOL,
        poolDex: 'Raydium CPMM',
        pair: 'BONK / SOL',
        baseTokenSymbol: 'BONK',
        volumeUsd: 22_000,
        fillPriceUsd: 0.0000304,
        poolReserveUsd: 2_850_000,
        candle: [BASE_WALLET_TS - 3600 * 6, 0.0000289, 0.0000305, 0.0000287, 0.0000291, 94_000],
      },
      {
        txHash: makeTxHash('meme-7'),
        timestampSec: BASE_WALLET_TS - 3600 * 4,
        kind: 'sell',
        poolAddress: WELL_KNOWN_ADDRESSES.RAYDIUM_BONK_SOL,
        poolDex: 'Raydium CPMM',
        pair: 'BONK / SOL',
        baseTokenSymbol: 'BONK',
        volumeUsd: 23_100,
        fillPriceUsd: 0.0000303,
        poolReserveUsd: 1_880_000,
        candle: [BASE_WALLET_TS - 3600 * 4, 0.0000306, 0.0000309, 0.0000302, 0.0000305, 81_000],
      },
      {
        txHash: makeTxHash('meme-8'),
        timestampSec: BASE_WALLET_TS - 3600 * 2,
        kind: 'buy',
        poolAddress: WELL_KNOWN_ADDRESSES.KAIJU_POOL,
        poolDex: 'Raydium CPMM',
        pair: 'KAIJU / SOL',
        baseTokenSymbol: 'KAIJU',
        volumeUsd: 4950,
        fillPriceUsd: 0.00942,
        poolReserveUsd: 52_000,
        candle: [BASE_WALLET_TS - 3600 * 2, 0.00871, 0.00948, 0.00865, 0.00882, 14_200],
      },
    ],
  },

  '5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1': {
    label: 'Size-Disciplined Arbitrageur',
    realizedPnlUsd: 14_620.8,
    unrealizedPnlUsd: 1_180.5,
    trades: [
      {
        txHash: makeTxHash('arb-1'),
        timestampSec: BASE_WALLET_TS - 3600 * 20,
        kind: 'buy',
        poolAddress: WELL_KNOWN_ADDRESSES.RAYDIUM_SOL_USDC,
        poolDex: 'Raydium CLMM',
        pair: 'SOL / USDC',
        baseTokenSymbol: 'SOL',
        volumeUsd: 18_500,
        fillPriceUsd: 184.18,
        poolReserveUsd: 18_400_000,
        candle: [BASE_WALLET_TS - 3600 * 20, 184.02, 184.4, 183.85, 184.12, 420_000],
      },
      {
        txHash: makeTxHash('arb-2'),
        timestampSec: BASE_WALLET_TS - 3600 * 17,
        kind: 'sell',
        poolAddress: WELL_KNOWN_ADDRESSES.ORCA_SOL_USDC,
        poolDex: 'Orca Whirlpool',
        pair: 'SOL / USDC',
        baseTokenSymbol: 'SOL',
        volumeUsd: 18_640,
        fillPriceUsd: 185.46,
        poolReserveUsd: 14_200_000,
        candle: [BASE_WALLET_TS - 3600 * 17, 185.5, 185.82, 185.22, 185.62, 390_000],
      },
      {
        txHash: makeTxHash('arb-3'),
        timestampSec: BASE_WALLET_TS - 3600 * 13,
        kind: 'buy',
        poolAddress: WELL_KNOWN_ADDRESSES.METEORA_JUP_SOL,
        poolDex: 'Meteora DLMM',
        pair: 'JUP / SOL',
        baseTokenSymbol: 'JUP',
        volumeUsd: 6200,
        fillPriceUsd: 1.182,
        poolReserveUsd: 4_850_000,
        candle: [BASE_WALLET_TS - 3600 * 13, 1.181, 1.188, 1.178, 1.184, 145_000],
      },
      {
        txHash: makeTxHash('arb-4'),
        timestampSec: BASE_WALLET_TS - 3600 * 10,
        kind: 'sell',
        poolAddress: WELL_KNOWN_ADDRESSES.METEORA_JUP_SOL,
        poolDex: 'Meteora DLMM',
        pair: 'JUP / SOL',
        baseTokenSymbol: 'JUP',
        volumeUsd: 6390,
        fillPriceUsd: 1.217,
        poolReserveUsd: 4_920_000,
        candle: [BASE_WALLET_TS - 3600 * 10, 1.216, 1.224, 1.212, 1.219, 138_000],
      },
      {
        txHash: makeTxHash('arb-5'),
        timestampSec: BASE_WALLET_TS - 3600 * 7,
        kind: 'buy',
        poolAddress: WELL_KNOWN_ADDRESSES.ORCA_PYTH_USDC,
        poolDex: 'Orca Whirlpool',
        pair: 'PYTH / USDC',
        baseTokenSymbol: 'PYTH',
        volumeUsd: 4100,
        fillPriceUsd: 0.4412,
        poolReserveUsd: 1_920_000,
        candle: [BASE_WALLET_TS - 3600 * 7, 0.4405, 0.443, 0.4395, 0.441, 64_000],
      },
      {
        txHash: makeTxHash('arb-6'),
        timestampSec: BASE_WALLET_TS - 3600 * 3,
        kind: 'sell',
        poolAddress: WELL_KNOWN_ADDRESSES.ORCA_PYTH_USDC,
        poolDex: 'Orca Whirlpool',
        pair: 'PYTH / USDC',
        baseTokenSymbol: 'PYTH',
        volumeUsd: 4240,
        fillPriceUsd: 0.4561,
        poolReserveUsd: 1_960_000,
        candle: [BASE_WALLET_TS - 3600 * 3, 0.4558, 0.4581, 0.454, 0.4569, 71_000],
      },
    ],
  },

  '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM': {
    label: 'Mid-Cap Momentum Swing',
    realizedPnlUsd: 6215.9,
    unrealizedPnlUsd: 890.15,
    trades: [
      {
        txHash: makeTxHash('swing-1'),
        timestampSec: BASE_WALLET_TS - 3600 * 22,
        kind: 'buy',
        poolAddress: WELL_KNOWN_ADDRESSES.METEORA_JUP_SOL,
        poolDex: 'Meteora DLMM',
        pair: 'JUP / SOL',
        baseTokenSymbol: 'JUP',
        volumeUsd: 14_000,
        fillPriceUsd: 1.158,
        poolReserveUsd: 4_850_000,
        candle: [BASE_WALLET_TS - 3600 * 22, 1.152, 1.161, 1.148, 1.154, 152_000],
      },
      {
        txHash: makeTxHash('swing-2'),
        timestampSec: BASE_WALLET_TS - 3600 * 15,
        kind: 'buy',
        poolAddress: WELL_KNOWN_ADDRESSES.METEORA_WIF_USDC,
        poolDex: 'Meteora DLMM',
        pair: 'WIF / USDC',
        baseTokenSymbol: 'WIF',
        volumeUsd: 19_500,
        fillPriceUsd: 2.512,
        poolReserveUsd: 2_650_000,
        candle: [BASE_WALLET_TS - 3600 * 15, 2.488, 2.516, 2.481, 2.495, 118_000],
      },
      {
        txHash: makeTxHash('swing-3'),
        timestampSec: BASE_WALLET_TS - 3600 * 9,
        kind: 'sell',
        poolAddress: WELL_KNOWN_ADDRESSES.METEORA_WIF_USDC,
        poolDex: 'Meteora DLMM',
        pair: 'WIF / USDC',
        baseTokenSymbol: 'WIF',
        volumeUsd: 20_900,
        fillPriceUsd: 2.671,
        poolReserveUsd: 2_720_000,
        candle: [BASE_WALLET_TS - 3600 * 9, 2.681, 2.695, 2.668, 2.684, 126_000],
      },
      {
        txHash: makeTxHash('swing-4'),
        timestampSec: BASE_WALLET_TS - 3600 * 5,
        kind: 'buy',
        poolAddress: WELL_KNOWN_ADDRESSES.ORCA_PYTH_USDC,
        poolDex: 'Orca Whirlpool',
        pair: 'PYTH / USDC',
        baseTokenSymbol: 'PYTH',
        volumeUsd: 11_200,
        fillPriceUsd: 0.4495,
        poolReserveUsd: 1_920_000,
        candle: [BASE_WALLET_TS - 3600 * 5, 0.4472, 0.4508, 0.4465, 0.4481, 69_000],
      },
      {
        txHash: makeTxHash('swing-5'),
        timestampSec: BASE_WALLET_TS - 3600 * 1,
        kind: 'sell',
        poolAddress: WELL_KNOWN_ADDRESSES.RAYDIUM_SOL_USDC,
        poolDex: 'Raydium CLMM',
        pair: 'SOL / USDC',
        baseTokenSymbol: 'SOL',
        volumeUsd: 24_500,
        fillPriceUsd: 186.1,
        poolReserveUsd: 18_400_000,
        candle: [BASE_WALLET_TS - 3600 * 1, 186.25, 186.5, 186.05, 186.32, 465_000],
      },
    ],
  },
};

export function generateDeterministicSampleWallet(walletAddress: string): SampleWalletBundle {
  const existing = SAMPLE_WALLETS[walletAddress];
  if (existing) return existing;

  let seed = 0;
  for (let i = 0; i < walletAddress.length; i += 1) {
    seed = (seed * 31 + walletAddress.charCodeAt(i)) >>> 0;
  }
  const baseScale = 0.75 + (seed % 80) / 100;
  const reference = SAMPLE_WALLETS['9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM'];

  return {
    label: `Custom Solana Wallet (${walletAddress.slice(0, 4)}…${walletAddress.slice(-4)})`,
    realizedPnlUsd: Number((reference.realizedPnlUsd * baseScale).toFixed(2)),
    unrealizedPnlUsd: Number((reference.unrealizedPnlUsd * baseScale).toFixed(2)),
    trades: reference.trades.map((t, idx) => {
      const bump = 1 + (((seed + idx * 17) % 9) - 2) * 0.0012;
      return {
        ...t,
        txHash: makeTxHash(`${walletAddress}-${idx}`),
        volumeUsd: Number((t.volumeUsd * baseScale).toFixed(2)),
        fillPriceUsd: Number((t.fillPriceUsd * bump).toFixed(6)),
      };
    }),
  };
}

export interface OrderSizerTokenPreset {
  symbol: string;
  name: string;
  mintAddress: string;
  rwaId: string | null;
  isRwaTokenizedEquity: boolean;
  referencePriceUsd: number;
  gtScore: number;
  regularHoursSpreadBps: number;
  offHoursSpreadBps: number;
  venues: DexVenuePool[];
  rwaTickers: RwaTickerVenue[];
}

export const ORDER_SIZER_PRESETS: OrderSizerTokenPreset[] = [
  {
    symbol: 'NVDAx',
    name: 'Backed NVIDIA Tokenized Equity',
    mintAddress: WELL_KNOWN_ADDRESSES.NVDAX_MINT,
    rwaId: 'backed-nvidia',
    isRwaTokenizedEquity: true,
    referencePriceUsd: 138.45,
    gtScore: 84.5,
    regularHoursSpreadBps: 11.4,
    offHoursSpreadBps: 86.2,
    venues: [
      {
        venue: 'Raydium CLMM',
        poolAddress: deterministicPubkey('nvdax-raydium-clmm'),
        reserveUsd: 1_450_000,
        feeBps: 25,
        spotPriceUsd: 138.94,
        maxClipUsdAtCap: 0,
      },
      {
        venue: 'Orca Whirlpool',
        poolAddress: deterministicPubkey('nvdax-orca-whirlpool'),
        reserveUsd: 920_000,
        feeBps: 30,
        spotPriceUsd: 139.02,
        maxClipUsdAtCap: 0,
      },
      {
        venue: 'Meteora DLMM',
        poolAddress: deterministicPubkey('nvdax-meteora-dlmm'),
        reserveUsd: 540_000,
        feeBps: 20,
        spotPriceUsd: 139.11,
        maxClipUsdAtCap: 0,
      },
    ],
    rwaTickers: [
      {
        exchange: 'NASDAQ / Refinitiv NAV',
        marketType: 'CEX_REF',
        pair: 'NVDA / USD',
        priceUsd: 138.45,
        bidAskSpreadBps: 2.1,
        depthUsd: 50_000_000,
        isAfterHoursWide: false,
      },
      {
        exchange: 'Raydium CLMM (Solana)',
        marketType: 'SOLANA_DEX',
        pair: 'NVDAx / USDC',
        priceUsd: 138.94,
        bidAskSpreadBps: 38.5,
        depthUsd: 1_450_000,
        isAfterHoursWide: true,
      },
      {
        exchange: 'Orca Whirlpool (Solana)',
        marketType: 'SOLANA_DEX',
        pair: 'NVDAx / USDC',
        priceUsd: 139.02,
        bidAskSpreadBps: 44.2,
        depthUsd: 920_000,
        isAfterHoursWide: true,
      },
      {
        exchange: 'Meteora DLMM (Solana)',
        marketType: 'SOLANA_DEX',
        pair: 'NVDAx / USDC',
        priceUsd: 139.11,
        bidAskSpreadBps: 51.0,
        depthUsd: 540_000,
        isAfterHoursWide: true,
      },
    ],
  },
  {
    symbol: 'AAPLx',
    name: 'Backed Apple Tokenized Equity',
    mintAddress: WELL_KNOWN_ADDRESSES.AAPLX_MINT,
    rwaId: 'backed-apple',
    isRwaTokenizedEquity: true,
    referencePriceUsd: 229.8,
    gtScore: 82.9,
    regularHoursSpreadBps: 9.8,
    offHoursSpreadBps: 74.5,
    venues: [
      {
        venue: 'Raydium CLMM',
        poolAddress: deterministicPubkey('aaplx-raydium-clmm'),
        reserveUsd: 1_120_000,
        feeBps: 25,
        spotPriceUsd: 230.48,
        maxClipUsdAtCap: 0,
      },
      {
        venue: 'Orca Whirlpool',
        poolAddress: deterministicPubkey('aaplx-orca-whirlpool'),
        reserveUsd: 710_000,
        feeBps: 30,
        spotPriceUsd: 230.61,
        maxClipUsdAtCap: 0,
      },
      {
        venue: 'Meteora DLMM',
        poolAddress: deterministicPubkey('aaplx-meteora-dlmm'),
        reserveUsd: 430_000,
        feeBps: 25,
        spotPriceUsd: 230.72,
        maxClipUsdAtCap: 0,
      },
    ],
    rwaTickers: [
      {
        exchange: 'NASDAQ / Refinitiv NAV',
        marketType: 'CEX_REF',
        pair: 'AAPL / USD',
        priceUsd: 229.8,
        bidAskSpreadBps: 1.8,
        depthUsd: 45_000_000,
        isAfterHoursWide: false,
      },
      {
        exchange: 'Raydium CLMM (Solana)',
        marketType: 'SOLANA_DEX',
        pair: 'AAPLx / USDC',
        priceUsd: 230.48,
        bidAskSpreadBps: 32.0,
        depthUsd: 1_120_000,
        isAfterHoursWide: true,
      },
      {
        exchange: 'Orca Whirlpool (Solana)',
        marketType: 'SOLANA_DEX',
        pair: 'AAPLx / USDC',
        priceUsd: 230.61,
        bidAskSpreadBps: 39.4,
        depthUsd: 710_000,
        isAfterHoursWide: true,
      },
    ],
  },
  {
    symbol: 'TSLAx',
    name: 'Backed Tesla Tokenized Equity',
    mintAddress: WELL_KNOWN_ADDRESSES.TSLAX_MINT,
    rwaId: 'backed-tesla',
    isRwaTokenizedEquity: true,
    referencePriceUsd: 342.1,
    gtScore: 81.4,
    regularHoursSpreadBps: 14.2,
    offHoursSpreadBps: 108.4,
    venues: [
      {
        venue: 'Raydium CLMM',
        poolAddress: deterministicPubkey('tslax-raydium-clmm'),
        reserveUsd: 890_000,
        feeBps: 30,
        spotPriceUsd: 343.65,
        maxClipUsdAtCap: 0,
      },
      {
        venue: 'Orca Whirlpool',
        poolAddress: deterministicPubkey('tslax-orca-whirlpool'),
        reserveUsd: 620_000,
        feeBps: 30,
        spotPriceUsd: 343.88,
        maxClipUsdAtCap: 0,
      },
      {
        venue: 'Meteora DLMM',
        poolAddress: deterministicPubkey('tslax-meteora-dlmm'),
        reserveUsd: 340_000,
        feeBps: 25,
        spotPriceUsd: 344.05,
        maxClipUsdAtCap: 0,
      },
    ],
    rwaTickers: [
      {
        exchange: 'NASDAQ / Refinitiv NAV',
        marketType: 'CEX_REF',
        pair: 'TSLA / USD',
        priceUsd: 342.1,
        bidAskSpreadBps: 2.9,
        depthUsd: 40_000_000,
        isAfterHoursWide: false,
      },
      {
        exchange: 'Raydium CLMM (Solana)',
        marketType: 'SOLANA_DEX',
        pair: 'TSLAx / USDC',
        priceUsd: 343.65,
        bidAskSpreadBps: 49.0,
        depthUsd: 890_000,
        isAfterHoursWide: true,
      },
      {
        exchange: 'Orca Whirlpool (Solana)',
        marketType: 'SOLANA_DEX',
        pair: 'TSLAx / USDC',
        priceUsd: 343.88,
        bidAskSpreadBps: 56.8,
        depthUsd: 620_000,
        isAfterHoursWide: true,
      },
    ],
  },
  {
    symbol: 'SOL',
    name: 'Wrapped Solana (Native DEX Pair)',
    mintAddress: WELL_KNOWN_ADDRESSES.WSOL,
    rwaId: null,
    isRwaTokenizedEquity: false,
    referencePriceUsd: 186.25,
    gtScore: 96.4,
    regularHoursSpreadBps: 4.5,
    offHoursSpreadBps: 5.2,
    venues: [
      {
        venue: 'Raydium CLMM',
        poolAddress: WELL_KNOWN_ADDRESSES.RAYDIUM_SOL_USDC,
        reserveUsd: 18_400_000,
        feeBps: 25,
        spotPriceUsd: 186.28,
        maxClipUsdAtCap: 0,
      },
      {
        venue: 'Orca Whirlpool',
        poolAddress: WELL_KNOWN_ADDRESSES.ORCA_SOL_USDC,
        reserveUsd: 14_200_000,
        feeBps: 20,
        spotPriceUsd: 186.26,
        maxClipUsdAtCap: 0,
      },
      {
        venue: 'Meteora DLMM',
        poolAddress: deterministicPubkey('meteora-sol-usdc-pool'),
        reserveUsd: 7_900_000,
        feeBps: 15,
        spotPriceUsd: 186.3,
        maxClipUsdAtCap: 0,
      },
    ],
    rwaTickers: [],
  },
  {
    symbol: 'JUP',
    name: 'Jupiter Exchange Governance Token',
    mintAddress: WELL_KNOWN_ADDRESSES.JUP,
    rwaId: null,
    isRwaTokenizedEquity: false,
    referencePriceUsd: 1.21,
    gtScore: 92.1,
    regularHoursSpreadBps: 8.2,
    offHoursSpreadBps: 10.4,
    venues: [
      {
        venue: 'Meteora DLMM',
        poolAddress: WELL_KNOWN_ADDRESSES.METEORA_JUP_SOL,
        reserveUsd: 4_850_000,
        feeBps: 20,
        spotPriceUsd: 1.212,
        maxClipUsdAtCap: 0,
      },
      {
        venue: 'Raydium CLMM',
        poolAddress: deterministicPubkey('raydium-jup-usdc-pool'),
        reserveUsd: 3_600_000,
        feeBps: 25,
        spotPriceUsd: 1.213,
        maxClipUsdAtCap: 0,
      },
      {
        venue: 'Orca Whirlpool',
        poolAddress: deterministicPubkey('orca-jup-usdc-pool'),
        reserveUsd: 2_100_000,
        feeBps: 30,
        spotPriceUsd: 1.214,
        maxClipUsdAtCap: 0,
      },
    ],
    rwaTickers: [],
  },
  {
    symbol: 'WIF',
    name: 'dogwifhat (High-Beta Solana Meme)',
    mintAddress: WELL_KNOWN_ADDRESSES.WIF,
    rwaId: null,
    isRwaTokenizedEquity: false,
    referencePriceUsd: 2.67,
    gtScore: 87.3,
    regularHoursSpreadBps: 14.5,
    offHoursSpreadBps: 19.2,
    venues: [
      {
        venue: 'Meteora DLMM',
        poolAddress: WELL_KNOWN_ADDRESSES.METEORA_WIF_USDC,
        reserveUsd: 2_650_000,
        feeBps: 25,
        spotPriceUsd: 2.674,
        maxClipUsdAtCap: 0,
      },
      {
        venue: 'Raydium CPMM',
        poolAddress: deterministicPubkey('raydium-wif-sol-pool'),
        reserveUsd: 1_940_000,
        feeBps: 25,
        spotPriceUsd: 2.677,
        maxClipUsdAtCap: 0,
      },
      {
        venue: 'Orca Whirlpool',
        poolAddress: deterministicPubkey('orca-wif-usdc-pool'),
        reserveUsd: 1_180_000,
        feeBps: 30,
        spotPriceUsd: 2.681,
        maxClipUsdAtCap: 0,
      },
    ],
    rwaTickers: [],
  },
];
