import Fastify, { type FastifyInstance } from 'fastify';
import type { HttpDeps, HttpRoutes } from './types.js';

export interface ServerOptions {
  routes: HttpRoutes[];
  deps: HttpDeps;
}

/** GitHub itself gives up on a delivery after 10 seconds. */
const REQUEST_TIMEOUT_MS = 30_000;

export function buildServer(opts?: ServerOptions): FastifyInstance {
  // Without a timeout, a request that never finishes is kept in memory for good and blocks a clean shutdown.
  const app = Fastify({ logger: false, requestTimeout: REQUEST_TIMEOUT_MS });
  app.get('/health', async () => ({ ok: true }));
  if (opts) {
    // One encapsulated scope per routes file, so parser changes stay local to it.
    for (const plugin of opts.routes) app.register(async (scope) => plugin(scope, opts.deps));
  }
  return app;
}

// GitHub caps webhook payloads at 25 MB. Fastify's default limit is 1 MB.
export const WEBHOOK_BODY_LIMIT = 25 * 1024 * 1024;

/** In this scope, JSON bodies arrive as raw Buffers so webhook signatures can be checked. */
export function acceptRawJson(app: FastifyInstance, bodyLimit = WEBHOOK_BODY_LIMIT): void {
  app.removeContentTypeParser(['application/json']);
  app.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit }, (_req, body, done) => {
    done(null, body);
  });
}

/** In this scope, every body arrives as a raw Buffer whatever its type, so it can be checked before anything reads it. */
export function acceptRaw(app: FastifyInstance, bodyLimit: number): void {
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit }, (_req, body, done) => {
    done(null, body);
  });
}
