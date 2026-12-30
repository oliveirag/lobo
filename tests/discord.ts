import {
  ChannelType,
  Collection,
  ComponentType,
  DiscordjsErrorCodes,
  Guild,
  MessageFlags,
  PermissionFlagsBits,
  PermissionsBitField,
  RESTJSONErrorCodes,
  type APIEmbed,
  type APIModalInteractionResponseCallbackData,
  type PermissionResolvable,
} from 'discord.js';

// A small in-memory Discord. Servers, channels, members and messages keep their own state, so a test can
// check what each server ends up seeing. Lookups fail with Discord's real error codes. Only the parts lobo
// uses are here: add to these classes when a handler needs more.

let nextId = 100_000_000_000_000_000n;
const snowflake = (): string => String(nextId++);

export const apiError = (code: number) => Object.assign(new Error(`Discord error ${code}`), { code });

interface Jsonable {
  toJSON(): unknown;
}

export interface Payload {
  content?: string;
  embeds?: (Jsonable | APIEmbed)[];
  components?: Jsonable[];
  flags?: unknown;
}

const json = <T>(value: unknown): T => ((value as Partial<Jsonable>).toJSON?.() ?? value) as T;

/** Everything a person would read in a message: content, then each embed's title, text, fields and footer. */
export function textOf(payload: Payload): string {
  const parts: (string | undefined)[] = [payload.content];
  for (const embed of (payload.embeds ?? []).map((e) => json<APIEmbed>(e))) {
    parts.push(embed.title, embed.description, ...(embed.fields ?? []).flatMap((f) => [f.name, f.value]), embed.footer?.text);
  }
  return parts.filter(Boolean).join('\n');
}

const MAX_CONTENT = 2_000;

/** Discord refuses long messages and too many buttons or menus. The builders already check most of their own limits. */
function checkLimits(payload: Payload): void {
  const rows = (payload.components ?? []).map((row) => json<{ components: { type: ComponentType }[] }>(row).components);
  const fits = (row: { type: ComponentType }[]) =>
    row.length >= 1 && row.length <= (row.every((c) => c.type === ComponentType.Button) ? 5 : 1);
  if ((payload.content?.length ?? 0) > MAX_CONTENT || rows.length > 5 || !rows.every(fits)) {
    throw apiError(RESTJSONErrorCodes.InvalidFormBodyOrContentType);
  }
}

export interface FakeButton {
  customId: string;
  label: string;
  message: FakeMessage;
}

export interface FakeLink {
  label: string;
  url: string;
}

export interface FakeMenu {
  customId: string;
  options: { label: string; value: string; description?: string; default?: boolean }[];
  message: FakeMessage;
}

/** A menu that lists the server's channels. Discord fills it in, so lobo never sends the list. */
export interface FakeChannelMenu {
  customId: string;
  types: ChannelType[];
  /** The channel shown as picked, if any. */
  picked: string | null;
  message: FakeMessage;
}

export class FakeUser {
  readonly id = snowflake();
  readonly createdAt = new Date('2020-01-01T00:00:00Z');
  readonly createdTimestamp = this.createdAt.getTime();
  /** Direct messages from lobo. */
  readonly dms: Payload[] = [];

  constructor(
    private readonly client: FakeClient,
    readonly username: string,
    readonly bot = false,
  ) {
    client.people.set(this.id, this);
  }

  get tag(): string {
    return this.username;
  }
  get displayName(): string {
    return this.username;
  }
  displayAvatarURL(): string {
    return `https://cdn.example/${this.id}.png`;
  }
  /** A bot can only DM people it shares a server with. */
  async send(payload: Payload): Promise<void> {
    checkLimits(payload);
    if (!this.client.guilds.cache.some((s) => s.members.cache.has(this.id))) {
      throw apiError(RESTJSONErrorCodes.CannotSendMessagesToThisUserDueToHavingNoMutualGuilds);
    }
    this.dms.push(payload);
  }
  toString(): string {
    return `<@${this.id}>`;
  }
}

export class FakeRole {
  readonly id = snowflake();
  readonly managed = false;

  constructor(
    readonly guild: FakeServer,
    readonly name: string,
    readonly position: number,
  ) {}

  toString(): string {
    return `<@&${this.id}>`;
  }
}

export interface MemberOptions {
  permissions?: PermissionResolvable;
  roles?: FakeRole[];
  /** Position of their highest role. lobo sits at 100, new roles at 1. */
  rank?: number;
}

export class FakeMember {
  readonly partial = false;
  readonly pending = false;
  readonly nickname = null;
  readonly joinedAt = new Date('2026-01-01T00:00:00Z');
  readonly permissions: PermissionsBitField;
  readonly roles;

  constructor(
    readonly guild: FakeServer,
    readonly user: FakeUser,
    options: MemberOptions,
  ) {
    this.permissions = new PermissionsBitField(options.permissions ?? []);
    const cache = new Collection((options.roles ?? []).map((r) => [r.id, r] as const));
    /** Discord refuses roles from another server and roles above lobo's own. */
    const resolve = (given: string | FakeRole | (string | FakeRole)[]): FakeRole[] =>
      [given].flat().map((r) => {
        const role = guild.roles.cache.get(typeof r === 'string' ? r : r.id);
        if (!role) throw apiError(RESTJSONErrorCodes.UnknownRole);
        if (role.position >= guild.members.me.roles.highest.position) throw apiError(RESTJSONErrorCodes.MissingPermissions);
        return role;
      });
    this.roles = {
      cache,
      get highest(): { position: number } {
        return { position: Math.max(options.rank ?? 0, ...cache.map((r) => r.position)) };
      },
      add: async (given: Parameters<typeof resolve>[0]) => {
        for (const role of resolve(given)) cache.set(role.id, role);
      },
      remove: async (given: Parameters<typeof resolve>[0]) => {
        for (const role of resolve(given)) cache.delete(role.id);
      },
    };
  }

  get id(): string {
    return this.user.id;
  }
  get client(): FakeClient {
    return this.guild.client;
  }
  get displayName(): string {
    return this.user.displayName;
  }
  /** For assertions: the names of the roles they hold right now. */
  get roleNames(): string[] {
    return this.roles.cache.map((r) => r.name);
  }
  displayAvatarURL(): string {
    return this.user.displayAvatarURL();
  }
  send(payload: Payload): Promise<void> {
    return this.user.send(payload);
  }
  toString(): string {
    return String(this.user);
  }
}

export class FakeMessage {
  readonly id = snowflake();
  readonly partial = false;
  readonly createdAt = new Date();
  readonly createdTimestamp = this.createdAt.getTime();
  readonly attachments = new Collection<string, never>();
  readonly system = false;
  readonly deletable = true;
  /** For assertions: emoji lobo reacted with. */
  readonly loboReactions: string[] = [];

  constructor(
    readonly channel: FakeChannel,
    readonly author: FakeUser,
    private payload: Payload,
  ) {}

  get client(): FakeClient {
    return this.channel.client;
  }
  get guild(): FakeServer {
    return this.channel.guild;
  }
  get guildId(): string {
    return this.guild.id;
  }
  get channelId(): string {
    return this.channel.id;
  }
  get member(): FakeMember | null {
    return this.guild.members.cache.get(this.author.id) ?? null;
  }
  get content(): string {
    return this.payload.content ?? '';
  }
  get url(): string {
    return `https://discord.com/channels/${this.guildId}/${this.channelId}/${this.id}`;
  }
  /** For assertions: everything a person would read in it. */
  get text(): string {
    return textOf(this.payload);
  }
  get embeds(): APIEmbed[] {
    return (this.payload.embeds ?? []).map((e) => json<APIEmbed>(e));
  }
  private get components() {
    type Component = {
      type: ComponentType;
      custom_id?: string;
      label?: string;
      url?: string;
      emoji?: { name?: string };
      options?: FakeMenu['options'];
      channel_types?: ChannelType[];
      default_values?: { id: string }[];
    };
    return (this.payload.components ?? []).flatMap((row) => json<{ components: Component[] }>(row).components);
  }
  get buttons(): FakeButton[] {
    return this.components
      .filter((c) => c.type === ComponentType.Button && c.custom_id)
      .map((c) => ({ customId: c.custom_id!, label: c.label ?? c.emoji?.name ?? '', message: this }));
  }
  /** Buttons that open a page. Discord never tells lobo about a click on one. */
  get links(): FakeLink[] {
    return this.components.filter((c) => c.url).map((c) => ({ label: c.label ?? '', url: c.url! }));
  }
  get menu(): FakeMenu | null {
    const menu = this.components.find((c) => c.type === ComponentType.StringSelect);
    return menu ? { customId: menu.custom_id!, options: menu.options ?? [], message: this } : null;
  }
  get channelMenu(): FakeChannelMenu | null {
    const menu = this.components.find((c) => c.type === ComponentType.ChannelSelect);
    return menu
      ? { customId: menu.custom_id!, types: menu.channel_types ?? [], picked: menu.default_values?.[0]?.id ?? null, message: this }
      : null;
  }
  /** Who the text tags. Nobody tags roles in these tests. */
  get mentions() {
    const tagged = [...this.content.matchAll(/<@(\d+)>/g)].flatMap(([, id]) => this.client.people.get(id!) ?? []);
    return { users: new Collection(tagged.map((u) => [u.id, u] as const)), roles: new Collection<string, FakeRole>() };
  }
  async delete(): Promise<void> {
    await this.channel.messages.delete(this.id);
  }
  inGuild(): boolean {
    return true;
  }
  async react(emoji: string): Promise<void> {
    this.loboReactions.push(emoji);
  }
  async edit(payload: Payload): Promise<this> {
    checkLimits(payload);
    this.payload = { ...this.payload, ...payload };
    return this;
  }
  reply(payload: Payload): Promise<FakeMessage> {
    return this.channel.send(payload);
  }
}

const EVERYONE = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.SendMessagesInThreads];

export class FakeChannel {
  readonly id = snowflake();
  readonly type = ChannelType.GuildText;
  readonly parentId = null;
  /** The category it sits in, if any. */
  parent: { rawPosition: number } | null = null;
  /** Its place in the list, within its category. Channels are created from top to bottom. */
  rawPosition: number;
  /** What lobo isn't allowed to do here. */
  denied: PermissionResolvable = [];
  /** What a member isn't allowed to do here, by their id. */
  readonly deniedTo = new Map<string, PermissionResolvable>();
  private deleted = false;
  /** Set this to make lobo's next posts here fail. */
  failWith: Error | null = null;
  private readonly all = new Collection<string, FakeMessage>();
  readonly messages = {
    cache: this.all,
    fetch: (async (wanted: string | { limit: number; before?: string }) => {
      if (typeof wanted !== 'string') {
        const older = [...this.all].filter(([id]) => !wanted.before || BigInt(id) < BigInt(wanted.before));
        return new Collection(older.reverse().slice(0, wanted.limit));
      }
      const message = this.all.get(wanted);
      if (!message) throw apiError(RESTJSONErrorCodes.UnknownMessage);
      return message;
    }) as {
      (id: string): Promise<FakeMessage>;
      (options: { limit: number; before?: string }): Promise<Collection<string, FakeMessage>>;
    },
    delete: async (id: string): Promise<void> => {
      if (!this.all.delete(id)) throw apiError(RESTJSONErrorCodes.UnknownMessage);
    },
  };

  constructor(
    readonly guild: FakeServer,
    readonly name: string,
  ) {
    this.rawPosition = guild.channels.cache.size;
  }

  get client(): FakeClient {
    return this.guild.client;
  }
  get guildId(): string {
    return this.guild.id;
  }
  /** For assertions: lobo's messages here, oldest first. */
  get sent(): FakeMessage[] {
    return [...this.all.values()].filter((m) => m.author === this.client.user);
  }
  /** A message written by a person. */
  post(author: FakeMember, content: string): FakeMessage {
    return this.store(author.user, { content });
  }
  private store(author: FakeUser, payload: Payload): FakeMessage {
    const message = new FakeMessage(this, author, payload);
    this.all.set(message.id, message);
    return message;
  }
  async send(payload: Payload): Promise<FakeMessage> {
    if (this.failWith) throw this.failWith;
    if (this.deleted || !this.guild.channels.cache.has(this.id)) throw apiError(RESTJSONErrorCodes.UnknownChannel);
    if (!this.permissionsFor().has(PermissionFlagsBits.ViewChannel)) throw apiError(RESTJSONErrorCodes.MissingAccess);
    const write = this.isThread() ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages;
    if (!this.permissionsFor().has(write)) throw apiError(RESTJSONErrorCodes.MissingPermissions);
    checkLimits(payload);
    return this.store(this.client.user, payload);
  }
  async sendTyping(): Promise<void> {}
  /** A new thread in this channel. */
  thread(name: string): FakeThread {
    const thread = new FakeThread(this, name);
    this.guild.channels.cache.set(thread.id, thread);
    return thread;
  }
  /** Someone deletes this channel, and lobo hears about it. */
  delete(): void {
    this.deleted = true;
    this.guild.channels.cache.delete(this.id);
  }
  /** What Discord answers when lobo asks for this channel. */
  lookUp(): this {
    if (this.deleted) throw apiError(RESTJSONErrorCodes.UnknownChannel);
    if (!this.permissionsFor().has(PermissionFlagsBits.ViewChannel)) throw apiError(RESTJSONErrorCodes.MissingAccess);
    return this;
  }
  /**
   * Everyone can see and write in a new channel. Owners and administrators can do everything.
   * For a channel lobo can't see, Discord only tells him that nobody else can see it either, true or not.
   */
  permissionsFor(who: FakeUser | FakeMember = this.client.user): PermissionsBitField {
    const all = new PermissionsBitField(PermissionsBitField.All);
    if (who.id !== this.client.user.id) {
      const member = this.guild.members.cache.get(who.id);
      if (!member) return new PermissionsBitField();
      if (who.id === this.guild.ownerId || member.permissions.has(PermissionFlagsBits.Administrator)) return all;
      const hidden = this.permissionsFor().has(PermissionFlagsBits.ViewChannel) ? [] : PermissionFlagsBits.ViewChannel;
      return new PermissionsBitField([member.permissions, EVERYONE]).remove(this.deniedTo.get(who.id) ?? [], hidden);
    }
    // Nothing can be denied to an administrator, so lobo isn't one where something is.
    return new PermissionsBitField(this.denied).bitfield ? all.remove(this.denied, PermissionFlagsBits.Administrator) : all;
  }
  isTextBased(): boolean {
    return true;
  }
  isSendable(): boolean {
    return true;
  }
  isThread(): boolean {
    return false;
  }
  isDMBased(): boolean {
    return false;
  }
  toString(): string {
    return `<#${this.id}>`;
  }
}

/** Permissions are set on the channel it's in, like in Discord. */
export class FakeThread extends FakeChannel {
  locked = false;

  constructor(
    private readonly within: FakeChannel,
    name: string,
  ) {
    super(within.guild, name);
  }

  override permissionsFor(who?: FakeUser | FakeMember): PermissionsBitField {
    return this.within.permissionsFor(who);
  }
  override isThread(): boolean {
    return true;
  }
}

export class FakeServer {
  readonly ownerId = snowflake();
  /** Off during a Discord outage. */
  available = true;
  /** When lobo joined, as Discord tells it. Unknown during an outage. */
  joinedTimestamp = Date.parse('2026-01-01T00:00:00Z');
  /** Set when lobo was removed while he was reconnecting: Discord knows, but discord.js still lists the server. */
  leftUnnoticed = false;
  /** Where lobo's own role sits. Discord puts it at the bottom when he's added back, until someone drags it up. */
  loboRank = 100;
  /** Where Discord itself posts, like "ana joined". A server can turn it off. */
  systemChannel: FakeChannel | null = null;
  readonly channels = {
    /** Like in discord.js, also holds any channel picked in a menu here, even a deleted one. */
    cache: new Collection<string, FakeChannel>(),
    /** Always asks Discord, like `force: true` does. */
    fetch: async (id: string, _options: { force: true }): Promise<FakeChannel> => {
      const channel = this.channels.cache.get(id);
      if (!channel) throw apiError(RESTJSONErrorCodes.UnknownChannel);
      channel.lookUp();
      if (channel.guild !== this) {
        throw Object.assign(new Error('Not in this server'), { code: DiscordjsErrorCodes.GuildChannelUnowned });
      }
      return channel;
    },
  };
  readonly roles = { cache: new Collection<string, FakeRole>() };
  /** Set this to make Discord refuse new events here. */
  eventError: Error | null = null;
  /** Discord's own event calendar. */
  readonly scheduledEvents = {
    cache: new Collection<string, { id: string; name: string }>(),
    create: async ({ name }: { name: string }): Promise<{ id: string; name: string }> => {
      if (this.eventError) throw this.eventError;
      const event = { id: snowflake(), name };
      this.scheduledEvents.cache.set(event.id, event);
      return event;
    },
    delete: async (id: string): Promise<void> => {
      if (!this.scheduledEvents.cache.delete(id)) throw apiError(RESTJSONErrorCodes.UnknownGuildScheduledEvent);
    },
  };
  /** Who is banned here. */
  readonly banned = new Set<string>();
  readonly bans = {
    remove: async (id: string): Promise<void> => {
      if (!this.banned.delete(id)) throw apiError(RESTJSONErrorCodes.UnknownBan);
    },
  };
  readonly members;

  constructor(
    readonly client: FakeClient,
    readonly name: string,
    readonly id = snowflake(),
  ) {
    const cache = new Collection<string, FakeMember>();
    const rank = (): number => this.loboRank;
    this.members = {
      cache,
      me: new FakeMember(this, client.user, {
        permissions: PermissionsBitField.All,
        get rank() {
          return rank();
        },
      }),
      fetch: async (id: string): Promise<FakeMember> => {
        const member = cache.get(id);
        if (!member) throw apiError(RESTJSONErrorCodes.UnknownMember);
        return member;
      },
      ban: async (id: string): Promise<void> => {
        this.banned.add(id);
        cache.delete(id);
      },
    };
    cache.set(client.user.id, this.members.me);
  }

  get joinedAt(): Date {
    return new Date(this.available ? this.joinedTimestamp : NaN);
  }

  get memberCount(): number {
    return this.members.cache.size;
  }

  /** The channel with this name, created the first time. */
  channel(name: string): FakeChannel {
    const existing = this.channels.cache.find((c) => c.name === name);
    if (existing) return existing;
    const channel = new FakeChannel(this, name);
    this.channels.cache.set(channel.id, channel);
    return channel;
  }

  role(name: string, position = 1): FakeRole {
    const role = new FakeRole(this, name, position);
    this.roles.cache.set(role.id, role);
    return role;
  }

  /** Someone in this server. Pass a user to put the same person in several servers. */
  member(who: string | FakeUser, options: MemberOptions = {}): FakeMember {
    const member = new FakeMember(this, typeof who === 'string' ? new FakeUser(this.client, who) : who, options);
    this.members.cache.set(member.id, member);
    return member;
  }
}
// lobo recognizes servers in event arguments with `instanceof Guild`.
Object.setPrototypeOf(FakeServer.prototype, Guild.prototype);

type Listener = (...args: unknown[]) => unknown;

class FakeEvents {
  private readonly listeners = new Map<string, Listener[]>();

  on(name: string, listener: Listener): this {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]);
    return this;
  }
  once(name: string, listener: Listener): this {
    const wrapped: Listener = (...args) => {
      this.listeners.set(name, (this.listeners.get(name) ?? []).filter((l) => l !== wrapped));
      return listener(...args);
    };
    return this.on(name, wrapped);
  }
  /** For a restart: the bot that was listening is gone. */
  removeAllListeners(): void {
    this.listeners.clear();
  }
  /** Unlike the real client, resolves once every handler has finished. */
  async emit(name: string, ...args: unknown[]): Promise<void> {
    await Promise.all((this.listeners.get(name) ?? []).map((listener) => listener(...args)));
  }
}

export class FakeClient extends FakeEvents {
  /** What Discord sends, before discord.js handles it. */
  readonly ws = new FakeEvents();
  /** Everyone and every server Discord knows about, including servers lobo has left. */
  readonly people = new Map<string, FakeUser>();
  readonly servers: FakeServer[] = [];
  readonly user = new FakeUser(this, 'lobo', true);
  /** Only the servers lobo is in. */
  readonly guilds = {
    cache: new Collection<string, FakeServer>(),
    /** One server, from memory or with `force` from Discord. Or a page of the servers Discord says he is in. */
    fetch: (async (wanted: string | { guild: string; force: true; cache: false } | { limit: number; after?: string }) => {
      if (this.failLookups) throw this.failLookups;
      const inside = this.guilds.cache.filter((s) => !s.leftUnnoticed);
      if (typeof wanted === 'object' && 'limit' in wanted) {
        const page = [...inside.values()].filter((s) => BigInt(s.id) > BigInt(wanted.after ?? 0)).sort((x, y) => (BigInt(x.id) < BigInt(y.id) ? -1 : 1));
        return new Collection(page.slice(0, wanted.limit).map((s) => [s.id, { id: s.id, name: s.name }]));
      }
      const server = typeof wanted === 'string' ? this.guilds.cache.get(wanted) : (this.unlisted.get(wanted.guild) ?? inside.get(wanted.guild));
      if (!server) throw apiError(RESTJSONErrorCodes.UnknownGuild);
      return server;
    }) as {
      (one: string | { guild: string; force: true; cache: false }): Promise<FakeServer>;
      (page: { limit: number; after?: string }): Promise<Collection<string, { id: string; name: string }>>;
    },
  };
  /** Servers lobo is in, but that Discord left out of the list it sends at the start. */
  readonly unlisted = new Map<string, FakeServer>();
  /** Set this to make asking Discord about servers fail. */
  failLookups: Error | null = null;

  readonly channels = (() => {
    const all = () => new Collection([...this.guilds.cache.values()].flatMap((s) => [...s.channels.cache]));
    return {
      get cache() {
        return all();
      },
      fetch: async (id: string): Promise<FakeChannel> => {
        const channel = all().get(id);
        if (channel) return channel;
        const exists = this.servers.some((s) => s.channels.cache.has(id));
        throw apiError(exists ? RESTJSONErrorCodes.MissingAccess : RESTJSONErrorCodes.UnknownChannel);
      },
    };
  })();

  readonly users = {
    fetch: async (id: string): Promise<FakeUser> => {
      const user = this.people.get(id);
      if (!user) throw apiError(RESTJSONErrorCodes.UnknownUser);
      return user;
    },
    send: async (id: string, payload: Payload): Promise<void> => (await this.users.fetch(id)).send(payload),
  };

  override removeAllListeners(): void {
    super.removeAllListeners();
    this.ws.removeAllListeners();
  }
}

/** The parts every interaction shares. It also records what lobo answered. */
export class BotInteraction {
  replied = false;
  deferred = false;
  private readonly answers: Payload[] = [];
  private deferredFlags: unknown;
  /** Set once lobo said he'll change the message that was clicked. */
  private updating = false;
  /** For assertions: the form lobo opened, if any. */
  modal: APIModalInteractionResponseCallbackData | null = null;
  /** Set this to make Discord refuse lobo's next answer. */
  refuse: ((payload: Payload) => Error) | null = null;

  constructor(
    private readonly kind: 'command' | 'button' | 'modal' | 'select' | 'channelSelect',
    readonly member: FakeMember,
    readonly channel: FakeChannel,
    readonly message: FakeMessage | null = null,
  ) {}

  get client(): FakeClient {
    return this.member.client;
  }
  get user(): FakeUser {
    return this.member.user;
  }
  get guild(): FakeServer {
    return this.member.guild;
  }
  get guildId(): string {
    return this.guild.id;
  }
  get channelId(): string {
    return this.channel.id;
  }
  get memberPermissions(): PermissionsBitField {
    return this.member.permissions;
  }

  /** For assertions: everything lobo answered with. */
  get text(): string {
    return this.answers.map(textOf).join('\n');
  }
  /** lobo's latest answer, with whatever can be clicked on it. */
  get answer(): FakeMessage {
    const payload = this.answers.at(-1);
    if (!payload) throw new Error('lobo has not answered');
    return new FakeMessage(this.channel, this.client.user, payload);
  }
  /** For assertions: whether only the person who asked can see the answer. */
  get ephemeral(): boolean {
    return this.answers.length > 0 && this.answers.every((a) => a.flags === MessageFlags.Ephemeral);
  }

  inGuild(): boolean {
    return true;
  }
  inCachedGuild(): boolean {
    return true;
  }
  isChatInputCommand(): boolean {
    return this.kind === 'command';
  }
  isButton(): boolean {
    return this.kind === 'button';
  }
  isStringSelectMenu(): boolean {
    return this.kind === 'select';
  }
  isChannelSelectMenu(): boolean {
    return this.kind === 'channelSelect';
  }
  isMessageComponent(): boolean {
    return this.isButton() || this.isStringSelectMenu() || this.isChannelSelectMenu();
  }
  isModalSubmit(): boolean {
    return this.kind === 'modal';
  }

  /** Discord takes one first response per interaction. */
  private first(): void {
    if (this.replied || this.deferred) throw apiError(RESTJSONErrorCodes.InteractionHasAlreadyBeenAcknowledged);
  }
  private accept(payload: Payload): void {
    checkLimits(payload);
    const error = this.refuse?.(payload);
    this.refuse = null;
    if (error) throw error;
  }
  async reply(payload: Payload): Promise<void> {
    this.accept(payload);
    this.first();
    this.replied = true;
    this.answers.push(payload);
  }
  async deferReply(payload: Payload = {}): Promise<void> {
    this.first();
    this.deferred = true;
    this.deferredFlags = payload.flags;
  }
  async deferUpdate(): Promise<void> {
    this.first();
    this.deferred = true;
    this.updating = true;
  }
  async editReply(payload: Payload): Promise<void> {
    this.accept(payload);
    if (!this.replied && !this.deferred) throw new Error('Edited a reply before sending one');
    this.replied = true;
    if (this.updating) {
      await this.message?.edit(payload);
      return;
    }
    this.answers.splice(0, 1, { flags: this.deferredFlags ?? this.answers[0]?.flags, ...payload });
  }
  async followUp(payload: Payload): Promise<void> {
    checkLimits(payload);
    if (!this.replied && !this.deferred) throw new Error('Followed up before replying');
    this.answers.push(payload);
  }
  async update(payload: Payload): Promise<void> {
    this.first();
    this.replied = true;
    await this.message?.edit(payload);
  }
  async showModal(modal: Jsonable): Promise<void> {
    this.first();
    this.replied = true;
    this.modal = json(modal);
  }
}
