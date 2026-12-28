import 'dotenv/config';
import { fileURLToPath } from 'node:url';
import { Client, Events, GatewayIntentBits, Partials } from 'discord.js';
import { Cooldowns } from './core/cooldowns.js';
import { handleClick, handleCommand } from './core/dispatch.js';
import { bindEvents } from './core/events.js';
import { isModuleEnabled } from './core/guildConfig.js';
import { buildServer } from './core/http.js';
import { buildRegistry, loadModules } from './core/loader.js';
import { log } from './core/log.js';
import { Scheduler } from './core/scheduler.js';
import { prisma } from './db.js';
import { parseEnv, useEnv } from './env.js';

const env = useEnv(parseEnv(process.env));
const skipped: string[] = [];
const registry = buildRegistry(await loadModules(fileURLToPath(new URL('./modules', import.meta.url)), env.enabledModules, skipped));
log.info(`Loaded modules: ${registry.modules.map((m) => m.meta.name).join(', ')}`);
if (skipped.length > 0) log.warn(`Skipped modules (not in ENABLED_MODULES): ${skipped.join(', ')}`);

if (!env.encryptionKey || !env.publicUrl) {
  log.warn("Servers can't connect GitHub or Jira: ENCRYPTION_KEY or PUBLIC_URL is missing or malformed");
} else if (!env.atlassian) {
  log.warn("Servers can't connect Jira for sprints: ATLASSIAN_CLIENT_ID or ATLASSIAN_CLIENT_SECRET is missing");
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildModeration,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildMessageReactions,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.DirectMessages,
  ],
  partials: [Partials.Message, Partials.Channel, Partials.Reaction, Partials.GuildMember],
});

const cooldowns = new Cooldowns();
bindEvents(client, registry, { isModuleEnabled, log });
const deps = { registry, env, cooldowns, isModuleEnabled, log };
client.on(Events.InteractionCreate, (interaction) => {
  if (interaction.isChatInputCommand()) void handleCommand(interaction, deps);
  else if (interaction.isMessageComponent()) void handleClick(interaction, deps);
});

const scheduler = new Scheduler({
  handlers: registry.modules.flatMap((m) => m.jobs),
  log,
  client,
  serverIds: () => client.guilds.cache.keys(),
});
client.once(Events.ClientReady, async (ready) => {
  log.info(`Ready as ${ready.user.tag}`);
  try {
    const { requeued, failed } = await scheduler.recoverStale();
    if (requeued > 0) log.warn(`Re-queued ${requeued} jobs interrupted by a restart`);
    if (failed > 0) log.warn(`Failed ${failed} jobs that kept getting interrupted`);
  } catch (error) {
    log.error('stale job recovery failed', error);
  }
  scheduler.start();
});

const server = buildServer({ routes: registry.modules.flatMap((m) => m.routes), deps: { env, log } });
await server.listen({ port: env.port, host: '0.0.0.0' });
log.info(`HTTP listening on ${env.port}`);

await client.login(env.discordToken);

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info(`${signal} received, shutting down`);
  try {
    await scheduler.stop();
    await server.close();
    await client.destroy();
    await prisma.$disconnect();
  } catch (error) {
    log.error('shutdown failed', error);
  } finally {
    process.exit(0);
  }
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('unhandledRejection', (error) => log.error('unhandled rejection', error));
