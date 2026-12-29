import { Transform, type Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { acceptRaw } from '../../../core/http.js';
import type { Logger } from '../../../core/log.js';
import { RateLimit } from '../../../core/rateLimit.js';
import { sha256 } from '../../../core/secrets.js';
import type { HttpDeps } from '../../../core/types.js';
import { findConnection, signingSecret } from './connections.js';
import { ingest, LineTooLong, type Delivery } from './ingest.js';
import { verifySignature } from './signature.js';
import type { FeedSource, NormalizedEvent } from './types.js';

export interface WebhookSpec {
  source: FeedSource;
  signatureHeader: string;
  deliveryHeader: string;
  /** Returns null for pings and anything else that needs a 200 and no storage. */
  normalize(payload: unknown, request: FastifyRequest): NormalizedEvent[] | null;
}

/**
 * Any server's manager holds a valid secret, and JSON takes many times its size in memory. GitHub and Jira can send
 * up to 25 MB, but what lobo reads stays far below this.
 */
const BODY_LIMIT = 5 * 1024 * 1024;

/** GitHub sends a 36-character id. Jira doesn't say how long its own can get. */
const MAX_DELIVERY_ID = 200;

/** GitHub doesn't resend what it was refused, and Jira waits minutes, so this only has to stop a flood. */
const REQUESTS_PER_MINUTE = 300;

/** Reading a big body holds up every other server, so there's a limit on the total too. Most deliveries are under 50 KB. */
const BYTES_PER_MINUTE = 30 * 1024 * 1024;

const TOO_MANY = 'Too many requests';

function header(request: FastifyRequest, name: string): string | undefined {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

/** What lobo needs of a body, or 'invalid' if it isn't JSON. */
function read(spec: WebhookSpec, request: FastifyRequest, body: Buffer): NormalizedEvent[] | null | 'invalid' {
  let payload: unknown;
  try {
    payload = JSON.parse(body.toString('utf8'));
  } catch {
    return 'invalid';
  }
  return spec.normalize(payload, request);
}

/** Reads and stores a delivery whose signature was already checked. */
async function store(
  spec: WebhookSpec,
  request: FastifyRequest,
  reply: FastifyReply,
  body: Buffer,
  log: Logger,
  from: Pick<Delivery, 'guildId' | 'bodyHash'>,
) {
  const delivery = header(request, spec.deliveryHeader);
  if (!delivery) return reply.code(400).send({ error: `Missing ${spec.deliveryHeader}` });
  if (delivery.length > MAX_DELIVERY_ID) return reply.code(400).send({ error: `${spec.deliveryHeader} is too long` });

  // Read in a function of its own, so the parsed body, which can take 20 times its size, isn't kept while the delivery waits.
  const events = read(spec, request, body);
  if (events === 'invalid') return reply.code(400).send({ error: 'Invalid JSON' });
  if (events === null) return reply.code(200).send({ ok: true });

  try {
    const result = await ingest({ id: `${spec.source}:${delivery}`, ...from }, events);
    return reply.code(result.duplicate ? 200 : 202).send(result);
  } catch (error) {
    if (error instanceof LineTooLong) return reply.code(429).send({ error: TOO_MANY });
    log.error(`${spec.source} webhook ${delivery} failed`, error);
    return reply.code(500).send({ error: 'Could not store the event' });
  }
}

/** The same body, cut off with `error` as soon as `allowed` says no to a piece of it. */
export function metered(body: Readable, allowed: (bytes: number) => boolean, error: Error): Readable {
  const checked = new Transform({
    transform: (chunk: Buffer, _encoding, done) => (allowed(chunk.length) ? done(null, chunk) : done(error)),
  });
  // Fastify stops listening once it has refused a body. Without this, an error after that would crash the bot.
  checked.on('error', () => {});
  // Not `pipeline`, which would close the connection before the answer is sent.
  body.on('error', (cause) => checked.destroy(cause));
  return body.pipe(checked);
}

type AddressedRequest = FastifyRequest<{ Params: { address: string } }>;

/** Each server's own address and secret. Takes over the scope it's given. */
export function privateWebhook(app: FastifyInstance, spec: WebhookSpec, { env, log }: HttpDeps): void {
  const requests = new RateLimit(REQUESTS_PER_MINUTE, 60_000);
  const bytes = new RateLimit(BYTES_PER_MINUTE, 60_000);

  // The one answer for anyone who hasn't proven they hold the secret, so it says nothing about the address.
  const refuse = (reply: FastifyReply) =>
    reply.code(401).header('connection', 'close').send({ error: 'Unknown address or wrong secret' });
  const tooMany = Object.assign(new Error(TOO_MANY), { statusCode: 429 });

  acceptRaw(app, BODY_LIMIT);
  app.setErrorHandler<Error & { statusCode?: number; code?: string }>((error, _request, reply) => {
    if (error === tooMany) return reply.code(429).header('connection', 'close').send({ error: tooMany.message });
    // A body that is too big or cut short. Its signature was never checked, so only the log says why.
    if (error.statusCode && error.statusCode < 500) {
      log.warn(`${spec.source} webhook refused before its signature was checked: ${error.code ?? error.statusCode}`);
      return refuse(reply);
    }
    log.error(`${spec.source} webhook failed`, error);
    return reply.code(500).send({ error: 'Something went wrong' });
  });

  app.post(
    `/webhooks/${spec.source}/:address`,
    {
      // Runs before the body is read.
      preParsing: async (request: AddressedRequest, reply, body) => {
        const connection = await findConnection(spec.source, request.params.address);
        if (!connection) return refuse(reply);
        const key = `${connection.guildId}:${connection.source}`;
        if (!requests.hit(key)) throw tooMany;
        // Counted as it arrives, because a request can claim any size.
        return metered(body, (size) => bytes.hit(key, size), tooMany);
      },
    },
    async (request: AddressedRequest, reply) => {
      // Looked up again, because a manager may have replaced it while the body was on its way.
      const connection = await findConnection(spec.source, request.params.address);
      if (!connection || !env.encryptionKey) return refuse(reply);
      const secret = signingSecret(env.encryptionKey, connection);
      if (!secret) {
        log.warn(`can't read the ${spec.source} secret of server ${connection.guildId}. Did ENCRYPTION_KEY change?`);
        return refuse(reply);
      }
      const { body } = request;
      if (!Buffer.isBuffer(body) || !verifySignature(secret, body, header(request, spec.signatureHeader))) return refuse(reply);

      // GitHub's form starts on the wrong content type, so say it plainly. The manager reads this on GitHub.
      if (!/^application\/json\b/i.test(header(request, 'content-type') ?? '')) {
        return reply.code(415).send({ error: 'Set the content type to application/json' });
      }
      return store(spec, request, reply, body, log, { guildId: connection.guildId, bodyHash: sha256(body) });
    },
  );
}
