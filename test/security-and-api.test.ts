import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import { InMemoryTtlCache, MAX_CACHE_TTL_SECONDS, clampCacheTtlSeconds } from '../src/core/cache.ts';
import { resolveCoinGeckoConfig } from '../src/core/coingecko.ts';
import { FixedWindowRateLimiter } from '../src/core/rate-limit.ts';
import { parseVersionedTransactionWire } from '../src/core/solana.ts';
import { handleNodeRequest } from '../src/dev-server.ts';
import { createWorkerHandler } from '../src/worker.ts';

test('Cache strictly caps TTL below 24h (86399s) and coalesces concurrent fetches', async () => {
  assert.equal(MAX_CACHE_TTL_SECONDS, 86_399);
  assert.equal(clampCacheTtlSeconds(120_000), 86_399);
  assert.equal(clampCacheTtlSeconds(86_400), 86_399);
  assert.equal(clampCacheTtlSeconds(-10), 300);

  const cache = new InMemoryTtlCache(4);
  let fetchCalls = 0;
  const slowFetch = async () => {
    fetchCalls += 1;
    await new Promise((r) => setTimeout(r, 15));
    return { price: 186.5 };
  };

  const [a, b] = await Promise.all([
    cache.getOrCoalesce('sol-price', 90_000, slowFetch),
    cache.getOrCoalesce('sol-price', 90_000, slowFetch),
  ]);
  assert.equal(fetchCalls, 1);
  assert.equal(a.ttlSeconds, 86_399);
  assert.equal(b.cacheHit, true);

  // Bounded eviction when exceeding maxEntries=4
  for (let i = 0; i < 6; i += 1) {
    cache.set(`k-${i}`, i, 60);
  }
  assert.equal(cache.size(), 4);
});

test('CoinGecko client selects Demo vs Pro headers accurately and falls back per-endpoint on 403', async () => {
  const proCfg = resolveCoinGeckoConfig({
    COINGECKO_API_KEY: 'CG-test',
    COINGECKO_BASE_URL: 'https://pro-api.coingecko.com/api/v3',
  });
  assert.equal(proCfg.authHeaderName, 'x-cg-pro-api-key');
  assert.equal(proCfg.isDemoTier, false);

  const demoCfg = resolveCoinGeckoConfig({
    COINGECKO_API_KEY: 'CG-test',
    COINGECKO_BASE_URL: 'https://api.coingecko.com/api/v3',
  });
  assert.equal(demoCfg.authHeaderName, 'x-cg-demo-api-key');
  assert.equal(demoCfg.isDemoTier, true);

  const originalFetch = globalThis.fetch;
  const seenUrls: string[] = [];
  const seenHeaders: Array<string | null> = [];
  try {
    globalThis.fetch = async (input, init) => {
      const urlStr = String(input);
      seenUrls.push(urlStr);
      const headers = new Headers(init?.headers);
      seenHeaders.push(headers.get('x-cg-demo-api-key'));

      if (urlStr.includes('/onchain/pools/megafilter')) {
        // Verify NEVER passing no_honeypot on Solana!
        assert.equal(urlStr.includes('no_honeypot'), false);
        assert.equal(urlStr.includes('good_gt_score'), true);
        return new Response(JSON.stringify({ error: 'Pro plan required' }), { status: 403 });
      }
      if (urlStr.includes('/ohlcv/')) {
        const bars = Array.from({ length: 18 }, (_, i) => [
          1793577600 + i * 86_400,
          170 + i,
          174 + i,
          169 + i,
          172 + i,
          900_000,
        ]);
        return new Response(JSON.stringify({ data: { attributes: { ohlcv_list: bars } } }), {
          status: 200,
        });
      }
      if (urlStr.includes('/tokens/') && urlStr.includes('/info')) {
        return new Response(
          JSON.stringify({
            data: { attributes: { gt_score: 95, mint_authority: 'no', freeze_authority: 'no' } },
          }),
          { status: 200 },
        );
      }
      throw new Error('offline');
    };

    const worker = createWorkerHandler();
    const res = await worker.fetch(
      new Request('http://localhost/api/backtest', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ strategy: 'liquidity_breakout' }),
      }),
      {
        COINGECKO_API_KEY: 'CG-demo-mock-key',
        COINGECKO_BASE_URL: 'https://api.coingecko.com/api/v3',
      },
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.dataMode, 'hybrid-live-coingecko');
    assert.ok(seenUrls.some((u) => u.startsWith('https://api.coingecko.com/api/v3/onchain/pools/megafilter')));
    assert.ok(seenHeaders.every((h) => h === 'CG-demo-mock-key'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Rate limiter enforces 60 req/min default and returns 429 with Retry-After', async () => {
  const rl = new FixedWindowRateLimiter(3, 60_000, 100);
  const now = 1_700_000_000_000;
  assert.equal(rl.check('1.2.3.4', now).allowed, true);
  assert.equal(rl.check('1.2.3.4', now + 100).allowed, true);
  assert.equal(rl.check('1.2.3.4', now + 200).allowed, true);
  const blocked = rl.check('1.2.3.4', now + 300);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSec >= 1);

  // Separate IP has independent quota
  assert.equal(rl.check('5.6.7.8', now + 300).allowed, true);

  // Worker returns HTTP 429 when RATE_LIMIT_PER_MIN exceeded
  const worker = createWorkerHandler();
  const env = { RATE_LIMIT_PER_MIN: '2' };
  const makeReq = () =>
    new Request('http://localhost/api/health', {
      headers: { 'cf-connecting-ip': '9.9.9.9' },
    });
  assert.equal((await worker.fetch(makeReq(), env)).status, 200);
  assert.equal((await worker.fetch(makeReq(), env)).status, 200);
  const limited = await worker.fetch(makeReq(), env);
  assert.equal(limited.status, 429);
  assert.ok(limited.headers.get('retry-after'));
});

test('Router strictly blocks /api/cg/* raw proxy endpoints (TOS §4.1.6)', async () => {
  const worker = createWorkerHandler();
  const res = await worker.fetch(new Request('http://localhost/api/cg/simple/price?ids=solana'));
  assert.equal(res.status, 404);
  const body = await res.json();
  assert.equal(body.code, 'RAW_PROXY_FORBIDDEN');
});

async function invokeNodeHandler(
  worker: ReturnType<typeof createWorkerHandler>,
  opts: { method: string; url: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; headers: Record<string, string>; text: string }> {
  const reqStream = Readable.from(opts.body ? [Buffer.from(opts.body, 'utf8')] : []) as unknown as import('node:http').IncomingMessage;
  reqStream.method = opts.method;
  reqStream.url = opts.url;
  reqStream.headers = { host: '127.0.0.1:4101', ...(opts.headers || {}) };
  (reqStream as unknown as { socket: { remoteAddress: string } }).socket = {
    remoteAddress: '127.0.0.1',
  };

  let status = 200;
  let outHeaders: Record<string, string> = {};
  const bodyChunks: Buffer[] = [];

  const resMock = {
    writeHead(code: number, headers: Record<string, string>) {
      status = code;
      outHeaders = headers;
    },
    end(chunk?: Buffer | string) {
      if (chunk !== undefined) {
        bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
    },
  } as unknown as import('node:http').ServerResponse;

  await handleNodeRequest(reqStream, resMock, worker);
  return {
    status,
    headers: outHeaders,
    text: Buffer.concat(bodyChunks).toString('utf8'),
  };
}

test('API endpoints & static assets work identically across worker.fetch and dev-server handler', async () => {
  const worker = createWorkerHandler();

  // Static index.html + required attribution + zero forbidden endorsement strings via dev-server handler
  const htmlRes = await invokeNodeHandler(worker, { method: 'GET', url: '/' });
  assert.equal(htmlRes.status, 200);
  assert.ok(htmlRes.text.includes('DEADPOOL QUANT'));
  const forbiddenPhrases = [
    ['official', 'data', 'partner'].join(' '),
    ['endorsed', 'by', 'Coingecko'].join(' '),
    ['in', 'collaboration', 'with', 'Coingecko'].join(' '),
    ['together', 'with', 'Coingecko'].join(' '),
  ];
  for (const phrase of forbiddenPhrases) {
    assert.equal(htmlRes.text.toLowerCase().includes(phrase.toLowerCase()), false);
  }

  const appJsRes = await invokeNodeHandler(worker, { method: 'GET', url: '/app.js' });
  assert.equal(appJsRes.status, 200);
  assert.ok(appJsRes.text.includes('Powered by Coingecko API'));
  assert.ok(appJsRes.text.includes('On-chain data provided by GeckoTerminal'));

  // Path traversal blocked
  const travRes = await invokeNodeHandler(worker, { method: 'GET', url: '/../package.json' });
  assert.ok(travRes.status === 403 || travRes.status === 404);

  // Dev-server delegating /api/backtest to worker.fetch
  const devBtRes = await invokeNodeHandler(worker, {
    method: 'POST',
    url: '/api/backtest',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ strategy: 'holder_velocity_accumulation', tradeSizeUsd: 2500, poolFeeBps: 30 }),
  });
  assert.equal(devBtRes.status, 200);
  const devBt = JSON.parse(devBtRes.text);
  assert.ok(devBt.cohortSummary.survivorshipBiasAlphaInflationPct > 10);

  // Direct Worker Fetch checks: Presets & Legal
  const presetsRes = await worker.fetch(new Request('http://localhost/api/presets'), {});
  assert.equal(presetsRes.status, 200);
  const presets = await presetsRes.json();
  assert.equal(presets.strategies.length, 3);
  assert.equal(presets.wallets.length, 3);
  assert.equal(presets.cacheTtlCapSeconds, 86_399);

  const legalRes = await worker.fetch(new Request('http://localhost/api/legal'), {});
  assert.equal(legalRes.status, 200);
  const legal = await legalRes.json();
  assert.ok(legal.tosCompliance.coingeckoTosSection7Disclosures.length >= 3);

  // Wallet Audit validation & payload
  const badWalletRes = await worker.fetch(
    new Request('http://localhost/api/wallet-audit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ walletAddress: 'invalid-0OIl-address' }),
    }),
    {},
  );
  assert.equal(badWalletRes.status, 400);

  const goodWalletRes = await worker.fetch(
    new Request('http://localhost/api/wallet-audit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        walletAddress: '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU',
        maxAcceptableSlippageBps: 50,
      }),
    }),
    {},
  );
  assert.equal(goodWalletRes.status, 200);
  const walletData = await goodWalletRes.json();
  assert.equal(walletData.dataMode, 'sample-snapshot');
  assert.ok(walletData.summary.totalHiddenBleedUsd > 0);
  assert.ok(walletData.summary.sandwichSuspectCount >= 1);

  // Order Sizer (RWA NVDAx + off-hours spread + split clips + valid v0 tx)
  const sizerRes = await worker.fetch(
    new Request('http://localhost/api/order-sizer', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tokenIdOrMint: 'NVDAx',
        orderSizeUsd: 40_000,
        maxSlippageBps: 35,
        sessionOverride: 'nyse_after_hours',
      }),
    }),
    {},
  );
  assert.equal(sizerRes.status, 200);
  const sizer = await sizerRes.json();
  assert.equal(sizer.rwaSpreadAnalysis.applicable, true);
  assert.equal(sizer.rwaSpreadAnalysis.nyseSessionStatus, 'AFTER_HOURS');
  assert.ok(sizer.sizingComparison.splitClipCount > 1);
  assert.equal(sizer.clips.length, sizer.sizingComparison.splitClipCount);
  const clipSum = sizer.clips.reduce((acc, c) => acc + c.clipUsd, 0);
  assert.ok(Math.abs(clipSum - 40_000) < 0.05);
  assert.ok(sizer.sizingComparison.estimatedSavingsUsd > 0);
  assert.ok(sizer.sizingComparison.splitWeightedSlippageBps <= 35.05);

  const decodedWire = parseVersionedTransactionWire(sizer.transactionBlueprint.serializedTxBase64);
  assert.equal(decodedWire.wireValid, true);
  assert.equal(decodedWire.version, 'v0');
  assert.equal(decodedWire.instructionCount, 3);
});
