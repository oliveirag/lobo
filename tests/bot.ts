import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  ApplicationCommandOptionType,
  Events,
  GatewayDispatchEvents,
  PermissionFlagsBits,
  type APIApplicationCommandOption,
  type Client,
  type Interaction,
} from 'discord.js';
import { vi } from 'vitest';
import { Cooldowns } from '../src/core/cooldowns.js';
import { handleClick, handleCommand } from '../src/core/dispatch.js';
import { bindEvents } from '../src/core/events.js';
import { isModuleEnabled } from '../src/core/guildConfig.js';
import { buildServer } from '../src/core/http.js';
import { buildRegistry, loadModules } from '../src/core/loader.js';
import { log } from '../src/core/log.js';
import { Scheduler } from '../src/core/scheduler.js';
import type { Registry } from '../src/core/types.js';
import { useEnv, type Env } from '../src/env.js';
import { checkServers } from '../src/modules/core/lib/servers.js';
import type { Webhook } from '../src/modules/dev/lib/connections.js';
import { signBody } from '../src/modules/dev/lib/signature.js';
import { FakeAtlassian, type FakeAccount } from './atlassian.js';
import { forgetMemory, resetDb } from './db.js';
import {
  FakeChannel,
  FakeClient,
  BotInteraction,
  FakeMember,
  FakeMessage,
  FakeRole,
  FakeServer,
  FakeUser,
  type FakeButton,
  type FakeChannelMenu,
  type FakeMenu,
} from './discord.js';
import { testEnv } from './helpers.js';

const MODULES = fileURLToPath(new URL('../src/modules', import.meta.url));
const GEMINI = 'https://generativelanguage.googleapis.com';
const PUBLIC_URL = 'https://lobo.test';
/** Made up, and only ever used here. */
const ENCRYPTION_KEY = Buffer.alloc(32, 'test key ');

/** Copies the address and secret out of lobo's reply, like a manager would. */
export function webhookIn(reply: { text: string }): Webhook {
  const [, url] = /^(?:Payload )?URL\n```\n(\S+)\n```$/m.exec(reply.text) ?? [];
  const [, secret] = /^Secret\n```\n(\S+)\n```$/m.exec(reply.text) ?? [];
  if (!url || !secret) throw new Error(`No webhook address and secret in: ${reply.text}`);
  return { url, secret };
}

/** Finds the sign-in link in lobo's reply, like a manager would. */
export function signInLink(reply: { answer: FakeMessage }): string {
  const link = reply.answer.links[0];
  if (!link) throw new Error(`No sign-in link in: ${reply.answer.text}`);
  return link.url;
}

export function buttonIn(message: FakeMessage, label: string): FakeButton {
  const button = message.buttons.find((b) => b.label === label);
  if (!button) throw new Error(`No button ${label} in: ${message.text}`);
  return button;
}

type OptionValue = string | number | boolean | FakeUser | FakeMember | FakeChannel | FakeRole;
type Options = Record<string, OptionValue>;

/**
 * The whole bot on the real test database, wired like src/index.ts, with Discord, Atlassian and Gemini faked.
 * Starts from an empty database. Call `stop()` after each test: it throws if a handler logged an error
 * or anything tried to reach the internet.
 */
export async function startBot(overrides: Partial<Env> = {}): Promise<TestBot> {
  await resetDb();
  const atlassian = new FakeAtlassian();
  const env = testEnv({ ownerIds: [], encryptionKey: ENCRYPTION_KEY, publicUrl: PUBLIC_URL, atlassian: atlassian.app, ...overrides });
  return new TestBot(buildRegistry(await loadModules(MODULES, env.enabledModules)), env, atlassian);
}

export class TestBot {
  /** Everything lobo sent to Gemini, oldest first. */
  readonly toGemini: string[] = [];
  /** What Gemini answers. */
  geminiSays = 'woof';
  /** Errors lobo logged. Empty it in a test that expects some. */
  readonly errors: unknown[][] = [];
  /** Everything lobo logged, errors included. */
  readonly logs: unknown[][] = [];
  /** Makes Discord refuse the next answer to a command. It gets what lobo tried to say. */
  refuseReply: ((payload: unknown) => Error) | null = null;
  private readonly http;
  private readonly realFetch = globalThis.fetch;
  private readonly logSpies;
  private deliveries = 0;
  private runningJobs = false;

  constructor(
    private readonly registry: Registry,
    private readonly env: Env,
    readonly atlassian: FakeAtlassian,
    readonly client = new FakeClient(),
  ) {
    useEnv(env);
    this.logSpies = [
      vi.spyOn(log, 'error').mockImplementation((...args) => {
        this.logs.push(args);
        this.errors.push(args);
      }),
      // A TypeError in a warning means a handler hit something the fake Discord doesn't have.
      vi.spyOn(log, 'warn').mockImplementation((...args) => {
        this.logs.push(args);
        if (args.some((arg) => arg instanceof TypeError)) this.errors.push(args);
      }),
      vi.spyOn(log, 'info').mockImplementation((...args) => void this.logs.push(args)),
    ];
    globalThis.fetch = (input, init) => this.request(new URL(input instanceof Request ? input.url : input), init);

    const deps = { registry, env, cooldowns: new Cooldowns(), isModuleEnabled, log };
    bindEvents(this.discord, registry, { isModuleEnabled, log });
    this.client.on(Events.InteractionCreate, (raw) => {
      const interaction = raw as Interaction;
      if (interaction.isChatInputCommand()) return handleCommand(interaction, deps);
      if (interaction.isMessageComponent()) return handleClick(interaction, deps);
    });
    this.http = buildServer({ routes: registry.modules.flatMap((m) => m.routes), deps: { env, log } });
  }

  private get discord(): Client {
    return this.client as unknown as Client;
  }

  private async request(url: URL, init?: RequestInit): Promise<Response> {
    const answer = await this.atlassian.handle(url, init);
    if (answer) return answer;
    if (url.origin === GEMINI && this.env.gemini) {
      this.toGemini.push(String(init?.body));
      return Response.json({ candidates: [{ content: { parts: [{ text: this.geminiSays }] } }] });
    }
    // Recorded as well as thrown, because some features catch a failed request.
    const error = new Error(`Unexpected request to ${url.origin}${url.pathname}`);
    this.errors.push([error]);
    throw error;
  }

  /** A server lobo is already in. Pass an `id` for one that has saved data. */
  server(name: string, id?: string): FakeServer {
    const server = new FakeServer(this.client, name, id);
    this.client.servers.push(server);
    this.client.guilds.cache.set(server.id, server);
    return server;
  }

  /** Team tools and feeds start off, so tests that use them turn them on first. */
  turnOn(server: FakeServer, module: 'dev' | 'team') {
    const manager = server.member('mo', { permissions: PermissionFlagsBits.ManageGuild });
    return this.command(manager, 'config modules enable', { module });
  }

  user(name: string): FakeUser {
    return new FakeUser(this.client, name);
  }

  /** Discord tells lobo which servers he is in. Those in an outage come later, with `recovers()`. */
  async connected(): Promise<void> {
    const servers = [...this.client.guilds.cache.values()].filter((s) => s.available);
    for (const server of servers) server.available = false;
    // discord.js calls every server available again while starting, one by one.
    await Promise.all(servers.map((s) => this.recovers(s)));
    await this.client.emit(Events.ClientReady, this.client);
  }

  /** Stops lobo and starts him again, with the same servers, messages and database. Connects right away. */
  async restart(whileOffline: () => void = () => {}, changes: Partial<Env> = {}): Promise<TestBot> {
    await this.stop();
    this.client.removeAllListeners();
    forgetMemory();
    whileOffline();
    const next = new TestBot(this.registry, { ...this.env, ...changes }, this.atlassian, this.client);
    await next.connected();
    return next;
  }

  outage(server: FakeServer): Promise<void> {
    server.available = false;
    return this.client.emit(Events.GuildUnavailable, server);
  }
  recovers(server: FakeServer): Promise<void> {
    server.available = true;
    return this.client.emit(Events.GuildAvailable, server);
  }

  /** Runs a slash command, like `command(mia, 'config dev add', { source: 'github', ... })`. */
  async command(member: FakeMember, path: string, options: Options = {}, channel = member.guild.channel('general')) {
    const [name = '', ...subs] = path.split(' ');
    checkOptions(this.registry, path, options);
    const interaction = Object.assign(new BotInteraction('command', member, channel), {
      commandName: name,
      options: optionReader(member, subs, options),
      refuse: this.refuseReply,
    });
    this.refuseReply = null;
    await this.client.emit(Events.InteractionCreate, interaction);
    return interaction;
  }

  async click(member: FakeMember, button: FakeButton) {
    const interaction = Object.assign(new BotInteraction('button', member, button.message.channel, button.message), {
      customId: button.customId,
    });
    await this.client.emit(Events.InteractionCreate, interaction);
    return interaction;
  }

  async choose(member: FakeMember, menu: FakeMenu, ...values: string[]) {
    const interaction = Object.assign(new BotInteraction('select', member, menu.message.channel, menu.message), {
      customId: menu.customId,
      component: { options: menu.options },
      values,
    });
    await this.client.emit(Events.InteractionCreate, interaction);
    return interaction;
  }

  /** Picks a channel in the menu that lists them all. */
  async pick(member: FakeMember, menu: FakeChannelMenu, channel: FakeChannel) {
    // discord.js does this with the channel that comes with the click, before lobo sees it.
    member.guild.channels.cache.set(channel.id, channel);
    const interaction = Object.assign(new BotInteraction('channelSelect', member, menu.message.channel, menu.message), {
      customId: menu.customId,
      values: [channel.id],
    });
    await this.client.emit(Events.InteractionCreate, interaction);
    return interaction;
  }

  /** Someone writes a message, and lobo sees it. */
  async say(member: FakeMember, content: string, channel = member.guild.channel('general')): Promise<FakeMessage> {
    const message = channel.post(member, content);
    await this.client.emit(Events.MessageCreate, message);
    return message;
  }

  /** Sends a form lobo opened from a button on `message`. */
  async submit(member: FakeMember, form: { customId: string; message: FakeMessage }, fields: Record<string, string>) {
    const interaction = Object.assign(new BotInteraction('modal', member, form.message.channel, form.message), {
      customId: form.customId,
      fields: {
        getTextInputValue: (id: string): string => {
          if (!(id in fields)) throw new Error(`The form has no field ${id}`);
          return fields[id]!;
        },
      },
    });
    await this.client.emit(Events.InteractionCreate, interaction);
    return interaction;
  }

  react(member: FakeMember, message: FakeMessage, emoji: string): Promise<void> {
    return this.client.emit(Events.MessageReactionAdd, this.reaction(message, emoji), member.user);
  }
  unreact(member: FakeMember, message: FakeMessage, emoji: string): Promise<void> {
    return this.client.emit(Events.MessageReactionRemove, this.reaction(message, emoji), member.user);
  }
  private reaction(message: FakeMessage, emoji: string) {
    const [, name = emoji, id = null] = /^<a?:(\w+):(\d+)>$/.exec(emoji) ?? [];
    return { client: this.client, message, emoji: { id, name } };
  }

  memberJoins(member: FakeMember): Promise<void> {
    return this.client.emit(Events.GuildMemberAdd, member);
  }
  memberLeaves(member: FakeMember): Promise<void> {
    member.guild.members.cache.delete(member.id);
    return this.client.emit(Events.GuildMemberRemove, member);
  }

  /** Someone adds lobo to a server, or adds him back. Discord hasn't told him yet. */
  joins(server: FakeServer): void {
    server.joinedTimestamp = Date.now();
    this.client.guilds.cache.set(server.id, server);
  }
  /** lobo joins a server, or comes back to one it was removed from. */
  async addedTo(server: FakeServer): Promise<void> {
    this.joins(server);
    await this.client.emit(Events.GuildCreate, server);
  }
  async removedFrom(server: FakeServer): Promise<void> {
    this.leaves(server);
    await this.client.emit(Events.GuildDelete, server);
  }

  /** Someone removes lobo and Discord hasn't told him yet. */
  leaves(server: FakeServer): void {
    this.client.guilds.cache.delete(server.id);
  }
  /** Discord starts a new session, as it does after a longer break in the connection. It names every server he's in. */
  async reconnects(): Promise<void> {
    const guilds = [...this.client.guilds.cache.values()].filter((s) => !s.leftUnnoticed).map((s) => ({ id: s.id, unavailable: true }));
    await this.client.ws.emit(GatewayDispatchEvents.Ready, { guilds }, 0);
    await this.client.emit(Events.ShardReady, 0, undefined);
  }
  /** What lobo does every hour. */
  async hourlyCheck(): Promise<void> {
    await checkServers(this.discord);
  }

  /** Follows a repo on GitHub, and returns the webhook lobo gave the manager for it. */
  async followRepo(member: FakeMember, target: string, channel: FakeChannel): Promise<Webhook> {
    return webhookIn(await this.command(member, 'config dev add', { source: 'github', target, channel }));
  }

  /** Follows a Jira project, and returns the webhook lobo gave the manager for it. */
  async followProject(member: FakeMember, target: string, channel: FakeChannel): Promise<Webhook> {
    return webhookIn(await this.command(member, 'config dev add', { source: 'jira', target, channel }));
  }

  /** Sends a GitHub delivery to a webhook, signed with its secret. `delivery` defaults to a new one each time. */
  github(webhook: Webhook, event: string, payload: unknown, opts: { delivery?: string } = {}) {
    return this.webhook(webhook.url, payload, (body) => ({
      'x-github-event': event,
      'x-github-delivery': opts.delivery ?? `delivery-${++this.deliveries}`,
      'x-hub-signature-256': signBody(webhook.secret, body),
    }));
  }
  /** Sends a Jira delivery to a webhook, signed with its secret. `delivery` defaults to a new one each time. */
  jira(webhook: Webhook, payload: unknown, opts: { delivery?: string } = {}) {
    return this.webhook(webhook.url, payload, (body) => ({
      'x-atlassian-webhook-identifier': opts.delivery ?? `delivery-${++this.deliveries}`,
      'x-hub-signature': signBody(webhook.secret, body),
    }));
  }
  private webhook(url: string, payload: unknown, headers: (body: string) => Record<string, string>) {
    const body = JSON.stringify(payload);
    return this.post(url, body, { 'content-type': 'application/json', ...headers(body) });
  }
  /** Opens a page of lobo's in a browser. `address` is where it ends up, `code` the one it shows for connecting Jira, if any. */
  async browse(url: string) {
    let address = url.replace(PUBLIC_URL, '');
    let response = await this.http.inject({ method: 'GET', url: address });
    if (response.statusCode === 303) {
      address = String(response.headers.location);
      response = await this.http.inject({ method: 'GET', url: address });
    }
    const text = response.body
      .replace(/<style>.*?<\/style>/gs, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&#39;/g, "'")
      .replace(/\s+/g, ' ')
      .trim();
    return { address, status: response.statusCode, headers: response.headers, html: response.body, text, code: /\b[A-Z0-9]{4}-[A-Z0-9]{4}\b/.exec(text)?.[0] ?? null };
  }

  /** Asks for a page without its content, like some link checkers do. */
  peek(url: string) {
    return this.http.inject({ method: 'HEAD', url: url.replace(PUBLIC_URL, '') });
  }

  /** Types a code into the form behind "Enter code" on `message`. */
  async enterCode(member: FakeMember, message: FakeMessage, code: string) {
    const { modal } = await this.click(member, buttonIn(message, 'Enter code'));
    if (!modal) throw new Error('lobo opened no form');
    return this.submit(member, { customId: modal.custom_id, message }, { code });
  }

  /** The whole way a manager connects Jira, up to lobo's answer to the code. */
  async connectJira(member: FakeMember, account: FakeAccount) {
    const panel = await this.command(member, 'config team jira');
    const page = await this.browse(this.atlassian.signIn(signInLink(panel), account));
    if (!page.code) throw new Error(`No code on the page: ${page.text}`);
    return this.enterCode(member, panel.answer, page.code);
  }

  /** Any POST to lobo's HTTP server, exactly as given. */
  post(url: string, body: string | Readable, headers: Record<string, string>) {
    return this.http.inject({ method: 'POST', url: url.replace(PUBLIC_URL, ''), payload: body, headers });
  }

  /**
   * Runs every job due at `at`, once, with the clock set to that moment.
   * A failed job counts as an error right away instead of retrying.
   * With `realBatch`, it takes no more jobs of each server than a run takes for real.
   */
  async runDueJobs(at = new Date(), { realBatch = false } = {}): Promise<number> {
    if (this.runningJobs) throw new Error('Due jobs are already running');
    this.runningJobs = true;
    const handlers = this.registry.modules.flatMap((m) => m.jobs);
    const scheduler = new Scheduler({
      handlers,
      log,
      client: this.discord,
      serverIds: () => this.client.guilds.cache.keys(),
      maxAttempts: 1,
      ...(!realBatch && { batchSize: 10_000 }),
    });
    const pinned = vi.getMockedSystemTime();
    vi.setSystemTime(at);
    try {
      return await scheduler.tick();
    } finally {
      this.runningJobs = false;
      if (pinned) vi.setSystemTime(pinned);
      else vi.useRealTimers();
    }
  }

  async stop(): Promise<void> {
    await this.http.close();
    globalThis.fetch = this.realFetch;
    for (const spy of this.logSpies) spy.mockRestore();
    if (this.errors.length > 0) {
      throw new Error(`lobo hit unexpected errors:\n${this.errors.map((args) => args.map(String).join(' ')).join('\n')}`);
    }
  }
}

/** Discord only sends commands and options that were registered, so tests can't send others either. */
function checkOptions(registry: Registry, path: string, options: Options): void {
  const [name = '', ...subs] = path.split(' ');
  const entry = registry.commands.get(name);
  if (!entry) throw new Error(`There is no command /${name}`);
  let known: APIApplicationCommandOption[] = entry.command.data.toJSON().options ?? [];
  for (const sub of subs) {
    const next = known.find((o) => o.name === sub);
    if (!next || !('options' in next)) throw new Error(`There is no command /${path}`);
    known = next.options ?? [];
  }
  const nested = [ApplicationCommandOptionType.Subcommand, ApplicationCommandOptionType.SubcommandGroup];
  if (known.some((o) => nested.includes(o.type))) throw new Error(`/${path} needs a subcommand`);
  for (const option of known) {
    if (option.required && !(option.name in options)) throw new Error(`/${path} needs the option ${option.name}`);
  }
  for (const [given, value] of Object.entries(options)) {
    const option = known.find((o) => o.name === given);
    if (!option) throw new Error(`/${path} has no option ${given}`);
    const choices = 'choices' in option ? option.choices : undefined;
    if (choices && !choices.some((c) => c.value === value)) throw new Error(`/${path} has no choice ${String(value)} for ${given}`);
  }
}

function optionReader(member: FakeMember, subs: string[], options: Options) {
  const get = (name: string): OptionValue | null => options[name] ?? null;
  const user = (name: string): FakeUser | null => {
    const value = get(name);
    return value instanceof FakeMember ? value.user : (value as FakeUser | null);
  };
  return {
    getSubcommand: () => subs.at(-1) ?? null,
    getSubcommandGroup: () => (subs.length === 2 ? subs[0]! : null),
    getString: get,
    getInteger: get,
    getBoolean: get,
    getChannel: get,
    getRole: get,
    getUser: user,
    getMember: (name: string) => member.guild.members.cache.get(user(name)?.id ?? '') ?? null,
  };
}
