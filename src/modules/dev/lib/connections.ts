import type { FeedConnection } from '@prisma/client';
import { UserError } from '../../../core/errors.js';
import { randomToken, seal, sha256, unseal } from '../../../core/secrets.js';
import { saveWhileHere } from '../../../core/serverData.js';
import { prisma } from '../../../db.js';
import type { Env } from '../../../env.js';
import { SOURCE_LABEL } from './feeds.js';
import type { FeedSource } from './types.js';

/** What a manager pastes into GitHub or Jira. */
export interface Webhook {
  url: string;
  secret: string;
}

interface Credentials {
  address: string;
  secret: string;
}

const owner = (guildId: string, source: string): string => `feed:${guildId}:${source}`;

export const reconnectCommand = (source: FeedSource): string => `\`/config dev reconnect source:${SOURCE_LABEL[source]}\``;

const unavailable = (source: FeedSource): string =>
  `Connecting ${SOURCE_LABEL[source]} isn't available right now. Whoever runs me needs to finish setting it up.`;

/** Whether whoever hosts lobo set up what connecting needs. */
export const canConnect = (env: Env): boolean => Boolean(env.encryptionKey && env.publicUrl);

/** What a manager can do about a source that isn't connected. */
export const howToConnect = (env: Env, source: FeedSource): string =>
  canConnect(env) ? `Get its webhook with ${reconnectCommand(source)}.` : unavailable(source);

function requireSetup(env: Env, source: FeedSource): { key: Buffer; publicUrl: string } {
  if (!env.encryptionKey || !env.publicUrl) throw new UserError(unavailable(source));
  return { key: env.encryptionKey, publicUrl: env.publicUrl };
}

function credentials(key: Buffer, connection: FeedConnection): Credentials | null {
  const text = unseal(key, owner(connection.guildId, connection.source), connection.webhook);
  return text === null ? null : (JSON.parse(text) as Credentials);
}

function newConnection(key: Buffer, guildId: string, source: FeedSource) {
  const made: Credentials = { address: randomToken(), secret: randomToken() };
  return { addressHash: sha256(made.address), webhook: seal(key, owner(guildId, source), JSON.stringify(made)) };
}

async function save(env: Env, guildId: string, source: FeedSource, replace: boolean): Promise<Webhook> {
  const { key, publicUrl } = requireSetup(env, source);
  const fresh = newConnection(key, guildId, source);
  const connection = await saveWhileHere(guildId, (tx) =>
    tx.feedConnection.upsert({
      where: { guildId_source: { guildId, source } },
      create: { guildId, source, ...fresh },
      update: replace ? fresh : {},
    }),
  );
  const saved = credentials(key, connection);
  if (!saved) {
    throw new UserError(`I can't read this server's saved ${SOURCE_LABEL[source]} secret anymore. Get a new one with ${reconnectCommand(source)}.`);
  }
  return { url: `${publicUrl}/webhooks/${source}/${saved.address}`, secret: saved.secret };
}

/** The server's webhook for this source, made the first time. */
export const connect = (env: Env, guildId: string, source: FeedSource): Promise<Webhook> => save(env, guildId, source, false);

/** A new webhook for this source. The server's old address and secret stop working. */
export const reconnect = (env: Env, guildId: string, source: FeedSource): Promise<Webhook> => save(env, guildId, source, true);

/** Whether deliveries can get through: the server has a connection and lobo can still read its secret. */
export async function isConnected(env: Env, guildId: string, source: FeedSource): Promise<boolean> {
  const connection = await prisma.feedConnection.findUnique({ where: { guildId_source: { guildId, source } } });
  return connection !== null && env.encryptionKey !== undefined && signingSecret(env.encryptionKey, connection) !== null;
}

export function findConnection(source: FeedSource, address: string): Promise<FeedConnection | null> {
  return prisma.feedConnection.findUnique({ where: { addressHash: sha256(address), source } });
}

/** Null when it can't be read with this key. */
export function signingSecret(key: Buffer, connection: FeedConnection): string | null {
  return credentials(key, connection)?.secret ?? null;
}
