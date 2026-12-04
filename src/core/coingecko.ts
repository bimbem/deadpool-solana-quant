import { clampCacheTtlSeconds, type InMemoryTtlCache } from './cache.ts';
import { DATA_MODES, type AppEnv, type DataMode, type OhlcvBar, type ProvenanceTraceEntry } from './types.ts';

export const DEFAULT_COINGECKO_BASE_URL = 'https://pro-api.coingecko.com/api/v3';
export const DEMO_COINGECKO_BASE_URL = 'https://api.coingecko.com/api/v3';

export interface CgCallResult<T> {
  ok: boolean;
  data: T | null;
  trace: ProvenanceTraceEntry;
}

export interface CoinGeckoClientConfig {
  baseUrl: string;
  authHeaderName: 'x-cg-pro-api-key' | 'x-cg-demo-api-key';
  isDemoTier: boolean;
  hasApiKey: boolean;
}

export function resolveCoinGeckoConfig(env: AppEnv): CoinGeckoClientConfig {
  const rawBase = (env.COINGECKO_BASE_URL || DEFAULT_COINGECKO_BASE_URL).trim().replace(/\/+$/, '');
  const baseUrl = rawBase || DEFAULT_COINGECKO_BASE_URL;
  const isDemoTier =
    baseUrl.includes('api.coingecko.com') && !baseUrl.includes('pro-api.coingecko.com');
  const hasApiKey = typeof env.COINGECKO_API_KEY === 'string' && env.COINGECKO_API_KEY.trim().length > 0;
  return {
    baseUrl,
    authHeaderName: isDemoTier ? 'x-cg-demo-api-key' : 'x-cg-pro-api-key',
    isDemoTier,
    hasApiKey,
  };
}

export function hasCoinGeckoApiKey(env: AppEnv): boolean {
  return resolveCoinGeckoConfig(env).hasApiKey;
}

export function resolveTtlSeconds(env: AppEnv, defaultTtlSeconds: number): number {
  const parsed = Number(env.CACHE_TTL_SECONDS);
  if (Number.isFinite(parsed) && parsed > 0) {
    return clampCacheTtlSeconds(parsed);
  }
  return clampCacheTtlSeconds(defaultTtlSeconds);
}

export function aggregateDataMode(traces: ProvenanceTraceEntry[]): DataMode {
  if (traces.length === 0) return DATA_MODES.SAMPLE;
  const liveCount = traces.filter((t) => t.sourceMode === DATA_MODES.LIVE).length;
  if (liveCount === 0) return DATA_MODES.SAMPLE;
  return liveCount === traces.length ? DATA_MODES.LIVE : DATA_MODES.HYBRID;
}

async function fetchCgJson<T>(
  env: AppEnv,
  cache: InMemoryTtlCache,
  endpointPath: string,
  ttlSeconds: number,
  note: string,
): Promise<CgCallResult<T>> {
  const cfg = resolveCoinGeckoConfig(env);
  const apiKey = env.COINGECKO_API_KEY?.trim() || '';
  const safeTtl = resolveTtlSeconds(env, ttlSeconds);

  if (!apiKey) {
    return {
      ok: false,
      data: null,
      trace: {
        endpoint: endpointPath,
        status: 0,
        cacheHit: false,
        ttlSeconds: safeTtl,
        latencyMs: 0,
        sourceMode: DATA_MODES.SAMPLE,
        note: `${note} — COINGECKO_API_KEY unset; using sample snapshot`,
      },
    };
  }

  const cacheKey = `cg:${cfg.authHeaderName}:${cfg.baseUrl}:${endpointPath}`;
  const start = Date.now();

  try {
    const cached = await cache.getOrCoalesce<{ status: number; body: T }>(
      cacheKey,
      safeTtl,
      async () => {
        const res = await fetch(`${cfg.baseUrl}${endpointPath}`, {
          method: 'GET',
          headers: {
            accept: 'application/json',
            [cfg.authHeaderName]: apiKey,
          },
          signal: AbortSignal.timeout(4500),
        });
        if (!res.ok) {
          throw new CgHttpError(res.status, `HTTP ${res.status}`);
        }
        const body = (await res.json()) as T;
        return { status: res.status, body };
      },
    );

    return {
      ok: true,
      data: cached.value.body,
      trace: {
        endpoint: endpointPath,
        status: cached.value.status,
        cacheHit: cached.cacheHit,
        ttlSeconds: cached.ttlSeconds,
        latencyMs: Date.now() - start,
        sourceMode: DATA_MODES.LIVE,
        note: `${note} (${cfg.isDemoTier ? 'Demo tier header' : 'Pro tier header'})`,
      },
    };
  } catch (err) {
    const status = err instanceof CgHttpError ? err.status : 503;
    const msg = err instanceof Error ? err.message : 'Upstream fetch error';
    const tierHint =
      status === 401 || status === 403
        ? 'Plan/tier restricted — per-endpoint sample fallback'
        : status === 429
          ? 'Rate limited (429) — per-endpoint sample fallback'
          : `Live fetch fallback (${msg})`;

    return {
      ok: false,
      data: null,
      trace: {
        endpoint: endpointPath,
        status,
        cacheHit: false,
        ttlSeconds: safeTtl,
        latencyMs: Date.now() - start,
        sourceMode: DATA_MODES.SAMPLE,
        note: `${note} — ${tierHint}`,
      },
    };
  }
}

class CgHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface CgMegafilterPool {
  id: string;
  attributes?: {
    address?: string;
    name?: string;
    reserve_in_usd?: string | number;
    gt_score?: number | string;
    volume_usd?: { h24?: string | number };
    base_token_price_usd?: string | number;
  };
  relationships?: {
    dex?: { data?: { id?: string } };
    base_token?: { data?: { id?: string } };
  };
}

export interface CgMegafilterResponse {
  data?: CgMegafilterPool[];
}

export interface CgOhlcvResponse {
  data?: {
    attributes?: {
      ohlcv_list?: OhlcvBar[];
    };
  };
}

export interface CgTokenInfoResponse {
  data?: {
    attributes?: {
      address?: string;
      name?: string;
      symbol?: string;
      gt_score?: number;
      mint_authority?: string | null;
      freeze_authority?: string | null;
      price_usd?: string | number;
    };
  };
}

export interface CgTopHoldersResponse {
  data?: {
    attributes?: {
      holders?: Array<{
        address?: string;
        percentage?: string | number;
        amount?: string | number;
      }>;
    };
  };
}

export interface CgHoldersChartResponse {
  data?: {
    attributes?: {
      holders?: Array<[number, number] | { timestamp?: number; holders?: number; count?: number }>;
    };
  };
}

export interface CgWalletTradesResponse {
  data?: Array<{
    id?: string;
    attributes?: {
      tx_hash?: string;
      block_timestamp?: string;
      kind?: 'buy' | 'sell';
      pool_address?: string;
      pool_dex?: string;
      from_token_address?: string;
      to_token_address?: string;
      volume_in_usd?: string | number;
      price_from_in_usd?: string | number;
      price_to_in_usd?: string | number;
    };
  }>;
}

export interface CgWalletPnlResponse {
  data?: {
    attributes?: {
      total_realized_pnl_usd?: string | number;
      total_unrealized_pnl_usd?: string | number;
    };
  };
  total_realized_pnl_usd?: string | number;
  total_unrealized_pnl_usd?: string | number;
}

export interface CgRwaDetailResponse {
  id?: string;
  symbol?: string;
  name?: string;
  market_data?: {
    current_price?: { usd?: number };
    nav_price?: { usd?: number };
  };
  onchain_addresses?: Record<string, string>;
}

export interface CgRwaTickersResponse {
  tickers?: Array<{
    base?: string;
    target?: string;
    market?: { name?: string; identifier?: string };
    last?: number;
    bid_ask_spread_percentage?: number;
    converted_volume?: { usd?: number };
  }>;
}

export interface CgTokenTopPoolsResponse {
  data?: {
    attributes?: {
      address?: string;
      name?: string;
      symbol?: string;
      price_usd?: string | number;
      gt_score?: number;
    };
  };
  included?: Array<{
    type?: string;
    attributes?: {
      address?: string;
      name?: string;
      reserve_in_usd?: string | number;
      base_token_price_usd?: string | number;
      pool_fee_percentage?: string | number;
    };
    relationships?: {
      dex?: { data?: { id?: string } };
    };
  }>;
}

export function fetchSolanaMegafilterPools(
  env: AppEnv,
  cache: InMemoryTtlCache,
  opts: { useGoodGtScoreCheck: boolean; page?: number },
): Promise<CgCallResult<CgMegafilterResponse>> {
  const params = new URLSearchParams({
    networks: 'solana',
    page: String(opts.page ?? 1),
    sort: 'h24_volume_usd_desc',
  });
  // NEVER pass no_honeypot on Solana (unsupported on Solana per GeckoTerminal/CoinGecko spec)
  if (opts.useGoodGtScoreCheck) {
    params.set('checks', 'good_gt_score');
  }
  return fetchCgJson<CgMegafilterResponse>(
    env,
    cache,
    `/onchain/pools/megafilter?${params.toString()}`,
    900,
    opts.useGoodGtScoreCheck
      ? 'Solana survivor megafilter (checks=good_gt_score)'
      : 'Solana unfiltered megafilter cohort',
  );
}

export function fetchPoolOhlcv(
  env: AppEnv,
  cache: InMemoryTtlCache,
  poolAddress: string,
  timeframe: 'day' | 'hour' | 'minute',
  limit = 45,
  beforeTimestamp?: number,
): Promise<CgCallResult<CgOhlcvResponse>> {
  const params = new URLSearchParams({
    limit: String(limit),
    currency: 'usd',
  });
  if (beforeTimestamp !== undefined) {
    params.set('before_timestamp', String(Math.floor(beforeTimestamp)));
  }
  return fetchCgJson<CgOhlcvResponse>(
    env,
    cache,
    `/onchain/networks/solana/pools/${encodeURIComponent(poolAddress)}/ohlcv/${timeframe}?${params.toString()}`,
    900,
    `Pool OHLCV (${timeframe}) for ${poolAddress.slice(0, 8)}...`,
  );
}

export function fetchTokenInfo(
  env: AppEnv,
  cache: InMemoryTtlCache,
  tokenAddress: string,
): Promise<CgCallResult<CgTokenInfoResponse>> {
  return fetchCgJson<CgTokenInfoResponse>(
    env,
    cache,
    `/onchain/networks/solana/tokens/${encodeURIComponent(tokenAddress)}/info`,
    21_600, // 6h (< 24h TOS §6 cap)
    `Token authority & GT score info for ${tokenAddress.slice(0, 8)}...`,
  );
}

export function fetchTokenTopHolders(
  env: AppEnv,
  cache: InMemoryTtlCache,
  tokenAddress: string,
): Promise<CgCallResult<CgTopHoldersResponse>> {
  return fetchCgJson<CgTopHoldersResponse>(
    env,
    cache,
    `/onchain/networks/solana/tokens/${encodeURIComponent(tokenAddress)}/top_holders`,
    3600,
    `Top holder concentration for ${tokenAddress.slice(0, 8)}...`,
  );
}

export function fetchTokenHoldersChart(
  env: AppEnv,
  cache: InMemoryTtlCache,
  tokenAddress: string,
): Promise<CgCallResult<CgHoldersChartResponse>> {
  return fetchCgJson<CgHoldersChartResponse>(
    env,
    cache,
    `/onchain/networks/solana/tokens/${encodeURIComponent(tokenAddress)}/holders_chart?days=30`,
    3600,
    `Holders velocity series for ${tokenAddress.slice(0, 8)}...`,
  );
}

export function fetchWalletTrades(
  env: AppEnv,
  cache: InMemoryTtlCache,
  walletAddress: string,
): Promise<CgCallResult<CgWalletTradesResponse>> {
  return fetchCgJson<CgWalletTradesResponse>(
    env,
    cache,
    `/onchain/networks/solana/wallets/${encodeURIComponent(walletAddress)}/trades`,
    300,
    `Solana wallet DEX swaps for ${walletAddress.slice(0, 8)}...`,
  );
}

export function fetchWalletPnl(
  env: AppEnv,
  cache: InMemoryTtlCache,
  walletAddress: string,
): Promise<CgCallResult<CgWalletPnlResponse>> {
  return fetchCgJson<CgWalletPnlResponse>(
    env,
    cache,
    `/onchain/wallets/${encodeURIComponent(walletAddress)}/pnl?networks=solana`,
    300,
    `Solana wallet PnL summary for ${walletAddress.slice(0, 8)}...`,
  );
}

export function fetchRwaById(
  env: AppEnv,
  cache: InMemoryTtlCache,
  rwaId: string,
): Promise<CgCallResult<CgRwaDetailResponse>> {
  return fetchCgJson<CgRwaDetailResponse>(
    env,
    cache,
    `/rwas/${encodeURIComponent(rwaId)}`,
    600,
    `RWA asset metadata (${rwaId})`,
  );
}

export function fetchRwaTickers(
  env: AppEnv,
  cache: InMemoryTtlCache,
  rwaId: string,
): Promise<CgCallResult<CgRwaTickersResponse>> {
  return fetchCgJson<CgRwaTickersResponse>(
    env,
    cache,
    `/rwas/${encodeURIComponent(rwaId)}/tickers`,
    300,
    `RWA cross-venue tickers (${rwaId})`,
  );
}

export function fetchSolanaTokenTopPools(
  env: AppEnv,
  cache: InMemoryTtlCache,
  tokenAddress: string,
): Promise<CgCallResult<CgTokenTopPoolsResponse>> {
  return fetchCgJson<CgTokenTopPoolsResponse>(
    env,
    cache,
    `/onchain/networks/solana/tokens/${encodeURIComponent(tokenAddress)}?include=top_pools`,
    300,
    `Solana token top DEX pools for ${tokenAddress.slice(0, 8)}...`,
  );
}

export function fetchSimplePrice(
  env: AppEnv,
  cache: InMemoryTtlCache,
  coinIds: string[],
): Promise<CgCallResult<Record<string, { usd?: number }>>> {
  const ids = encodeURIComponent(coinIds.join(','));
  return fetchCgJson<Record<string, { usd?: number }>>(
    env,
    cache,
    `/simple/price?ids=${ids}&vs_currencies=usd`,
    300,
    `Spot reference USD price (${coinIds.join(',')})`,
  );
}

export async function fetchFinnhubNyseQuote(
  env: AppEnv,
  cache: InMemoryTtlCache,
  tickerSymbol: string,
): Promise<{ ok: boolean; priceUsd: number | null; trace: ProvenanceTraceEntry | null }> {
  const token = env.FINNHUB_API_KEY?.trim();
  if (!token) {
    return { ok: false, priceUsd: null, trace: null };
  }
  const cleanTicker = tickerSymbol.replace(/x$/i, '').toUpperCase();
  const endpoint = `finnhub:/api/v1/quote?symbol=${cleanTicker}`;
  const start = Date.now();
  try {
    const cached = await cache.getOrCoalesce<{ c?: number }>(
      `finnhub:${cleanTicker}`,
      180,
      async () => {
        const res = await fetch(
          `https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(cleanTicker)}`,
          {
            method: 'GET',
            headers: { 'X-Finnhub-Token': token },
            signal: AbortSignal.timeout(2500),
          },
        );
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        return (await res.json()) as { c?: number };
      },
    );
    const price = Number(cached.value?.c);
    if (Number.isFinite(price) && price > 0) {
      return {
        ok: true,
        priceUsd: price,
        trace: {
          endpoint,
          status: 200,
          cacheHit: cached.cacheHit,
          ttlSeconds: cached.ttlSeconds,
          latencyMs: Date.now() - start,
          sourceMode: DATA_MODES.LIVE,
          note: `Optional Finnhub NYSE/NASDAQ reference quote for ${cleanTicker}`,
        },
      };
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Finnhub error';
    return {
      ok: false,
      priceUsd: null,
      trace: {
        endpoint,
        status: 503,
        cacheHit: false,
        ttlSeconds: 180,
        latencyMs: Date.now() - start,
        sourceMode: DATA_MODES.SAMPLE,
        note: `Optional Finnhub quote fallback (${msg})`,
      },
    };
  }
  return { ok: false, priceUsd: null, trace: null };
}
