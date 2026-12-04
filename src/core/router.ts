import type { InMemoryTtlCache } from './cache.ts';
import { hasCoinGeckoApiKey, resolveCoinGeckoConfig } from './coingecko.ts';
import {
  ApiValidationError,
  getLegalMetadata,
  getPresets,
  runBacktest,
  runOrderSizer,
  runWalletAudit,
} from './engines.ts';
import { extractClientIp, type FixedWindowRateLimiter } from './rate-limit.ts';
import type {
  AppEnv,
  BacktestRequest,
  ExecutionContextLike,
  OrderSizerRequest,
  WalletAuditRequest,
} from './types.ts';

const MAX_BODY_BYTES = 65_536;

const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'cache-control': 'no-store',
};

function jsonResponse(
  data: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...SECURITY_HEADERS,
      ...extraHeaders,
    },
  });
}

async function parseJsonBody<T>(request: Request): Promise<T> {
  const lenHeader = Number(request.headers.get('content-length') || 0);
  if (lenHeader > MAX_BODY_BYTES) {
    throw new ApiValidationError(413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds 64 KB limit.');
  }
  const raw = await request.text();
  if (Buffer.byteLength(raw, 'utf8') > MAX_BODY_BYTES) {
    throw new ApiValidationError(413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds 64 KB limit.');
  }
  if (!raw.trim()) {
    return {} as T;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new ApiValidationError(400, 'INVALID_JSON', 'Malformed JSON request body.');
  }
}

export interface ApiRuntimeDeps {
  cache: InMemoryTtlCache;
  rateLimiter: FixedWindowRateLimiter;
}

export async function handleApiRequest(
  request: Request,
  env: AppEnv,
  _ctx: ExecutionContextLike | undefined,
  deps: ApiRuntimeDeps,
): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();
  const requestId = crypto.randomUUID();

  // §4.1.6 Hard block on any raw CoinGecko pass-through pattern
  if (path === '/api/cg' || path.startsWith('/api/cg/')) {
    return jsonResponse(
      {
        error: 'Raw CoinGecko pass-through endpoints are strictly prohibited (§4.1.6).',
        code: 'RAW_PROXY_FORBIDDEN',
        requestId,
      },
      404,
    );
  }

  // Per-IP rate limit check (applied across /api/* domain endpoints)
  const clientIp = extractClientIp(request);
  const envRateLimit = Number(env.RATE_LIMIT_PER_MIN);
  const rl = deps.rateLimiter.check(
    clientIp,
    Date.now(),
    Number.isFinite(envRateLimit) && envRateLimit > 0 ? envRateLimit : undefined,
  );
  const rlHeaders: Record<string, string> = {
    'x-ratelimit-limit': String(rl.limit),
    'x-ratelimit-remaining': String(rl.remaining),
    'x-ratelimit-reset': String(rl.resetAtEpochSec),
    'x-request-id': requestId,
  };

  if (!rl.allowed) {
    return jsonResponse(
      {
        error: 'Rate limit exceeded. Try again shortly.',
        code: 'RATE_LIMITED',
        retryAfterSec: rl.retryAfterSec,
        requestId,
      },
      429,
      {
        ...rlHeaders,
        'retry-after': String(rl.retryAfterSec),
      },
    );
  }

  try {
    if (method === 'GET' && path === '/api/health') {
      const cfg = resolveCoinGeckoConfig(env);
      return jsonResponse(
        {
          status: 'ok',
          service: 'deadpool-solana-quant',
          environment: env.ENVIRONMENT || 'development',
          dataMode: hasCoinGeckoApiKey(env)
            ? cfg.isDemoTier
              ? 'hybrid-live-coingecko'
              : 'live-coingecko-pro'
            : 'sample-snapshot',
          cacheEntries: deps.cache.size(),
          cacheTtlCapSeconds: 86_399,
          timestamp: new Date().toISOString(),
        },
        200,
        rlHeaders,
      );
    }

    if (method === 'GET' && path === '/api/presets') {
      return jsonResponse(getPresets(env), 200, rlHeaders);
    }

    if (method === 'GET' && path === '/api/legal') {
      return jsonResponse(getLegalMetadata(), 200, rlHeaders);
    }

    if (method === 'POST' && path === '/api/backtest') {
      const body = await parseJsonBody<BacktestRequest>(request);
      const result = await runBacktest(body, env, deps.cache);
      console.log(
        JSON.stringify({
          event: 'api_backtest',
          requestId,
          strategy: result.params.strategy,
          dataMode: result.dataMode,
          survivorshipAlphaPct: result.cohortSummary.survivorshipBiasAlphaInflationPct,
        }),
      );
      return jsonResponse(result, 200, rlHeaders);
    }

    if (method === 'POST' && path === '/api/wallet-audit') {
      const body = await parseJsonBody<WalletAuditRequest>(request);
      const result = await runWalletAudit(body, env, deps.cache);
      console.log(
        JSON.stringify({
          event: 'api_wallet_audit',
          requestId,
          walletPrefix: result.walletAddress.slice(0, 6),
          dataMode: result.dataMode,
          executionGrade: result.summary.executionGrade,
        }),
      );
      return jsonResponse(result, 200, rlHeaders);
    }

    if (method === 'POST' && path === '/api/order-sizer') {
      const body = await parseJsonBody<OrderSizerRequest>(request);
      const result = await runOrderSizer(body, env, deps.cache);
      console.log(
        JSON.stringify({
          event: 'api_order_sizer',
          requestId,
          token: result.token.symbol,
          clips: result.sizingComparison.splitClipCount,
          simSource: result.simulation.simulationSource,
          dataMode: result.dataMode,
        }),
      );
      return jsonResponse(result, 200, rlHeaders);
    }

    return jsonResponse(
      {
        error: `Endpoint ${method} ${path} not found.`,
        code: 'ENDPOINT_NOT_FOUND',
        requestId,
      },
      404,
      rlHeaders,
    );
  } catch (err) {
    if (err instanceof ApiValidationError) {
      return jsonResponse(
        {
          error: err.message,
          code: err.code,
          requestId,
        },
        err.status,
        rlHeaders,
      );
    }
    const msg = err instanceof Error ? err.message : 'Unexpected server error';
    console.error(
      JSON.stringify({
        event: 'api_unhandled_error',
        requestId,
        path,
        error: msg,
      }),
    );
    return jsonResponse(
      {
        error: 'Internal server error',
        code: 'INTERNAL_ERROR',
        requestId,
      },
      500,
      rlHeaders,
    );
  }
}
