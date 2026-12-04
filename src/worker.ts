import { InMemoryTtlCache } from './core/cache.ts';
import { FixedWindowRateLimiter } from './core/rate-limit.ts';
import { handleApiRequest, type ApiRuntimeDeps } from './core/router.ts';
import type { AppEnv, ExecutionContextLike } from './core/types.ts';

export function createWorkerHandler(customDeps?: Partial<ApiRuntimeDeps>) {
  const deps: ApiRuntimeDeps = {
    cache: customDeps?.cache ?? new InMemoryTtlCache(256),
    rateLimiter: customDeps?.rateLimiter ?? new FixedWindowRateLimiter(60, 60_000, 4096),
  };

  return {
    async fetch(
      request: Request,
      env: AppEnv = {},
      ctx?: ExecutionContextLike,
    ): Promise<Response> {
      try {
        const url = new URL(request.url);
        if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
          return await handleApiRequest(request, env, ctx, deps);
        }

        if (env.ASSETS) {
          return await env.ASSETS.fetch(request);
        }

        return new Response(
          JSON.stringify({
            error: 'Static asset binding unavailable in this runtime.',
            code: 'ASSETS_UNAVAILABLE',
          }),
          {
            status: 404,
            headers: {
              'content-type': 'application/json; charset=utf-8',
              'x-content-type-options': 'nosniff',
            },
          },
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unexpected worker error';
        console.error(JSON.stringify({ event: 'worker_fatal', error: msg }));
        return new Response(
          JSON.stringify({
            error: 'Internal worker error',
            code: 'WORKER_INTERNAL_ERROR',
          }),
          {
            status: 500,
            headers: {
              'content-type': 'application/json; charset=utf-8',
              'x-content-type-options': 'nosniff',
            },
          },
        );
      }
    },
  };
}

const defaultWorker = createWorkerHandler();

export default defaultWorker;
