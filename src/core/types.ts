import type {
  ChannelType,
  ChatInputCommandInteraction,
  Client,
  ClientEvents,
  MessageComponentInteraction,
  PermissionResolvable,
  PermissionsString,
  RESTPostAPIChatInputApplicationCommandsJSONBody,
  SlashCommandSubcommandGroupBuilder,
} from 'discord.js';
import type { FastifyInstance } from 'fastify';
import type { Env } from '../env.js';
import type { Logger } from './log.js';

// Matches SlashCommandBuilder and its subcommand/option builder variants.
export interface CommandData {
  name: string;
  toJSON(): RESTPostAPIChatInputApplicationCommandsJSONBody;
}

export interface AccessRules {
  ownerOnly?: boolean;
  guildOnly?: boolean;
  memberPermissions?: PermissionResolvable;
}

export interface CommandContext {
  interaction: ChatInputCommandInteraction;
  registry: Registry;
  env: Env;
}

export interface ClickContext {
  interaction: MessageComponentInteraction;
  registry: Registry;
  env: Env;
}

export interface Command extends AccessRules {
  data: CommandData;
  /** Builds slash data from every loaded module. Resolved once by buildRegistry, replacing `data`. */
  dataFor?(modules: LoadedModule[]): CommandData;
  cooldownSeconds?: number;
  run(ctx: CommandContext): Promise<void>;
  /** Handles the buttons and menus whose id starts with "<command name>:", for whoever may use the command right then. */
  click?(ctx: ClickContext): Promise<void>;
}

export interface EventHandler<K extends keyof ClientEvents = keyof ClientEvents> {
  name: K;
  once?: boolean;
  run(...args: ClientEvents[K]): unknown;
}

export interface JobContext {
  id: number;
  guildId: string | null;
  client: Client;
}

export interface JobHandler {
  type: string;
  run(payload: unknown, job: JobContext): Promise<void>;
  /**
   * What to do once lobo is back in a server, if the job came due while he was out: 'run' it late, or something else.
   * Left out, it's skipped, because posts and reminders are out of date by then.
   */
  missed?: 'run' | ((payload: unknown, job: JobContext) => Promise<void>);
}

export interface ModuleMeta {
  name: string;
  /** What managers know it as, like "Team tools". Left out where they never see it. */
  title?: string;
  description: string;
  alwaysOn?: boolean;
  /** Off until a server turns it on. */
  startsOff?: boolean;
  /** Runs right after a server turns it on, or turns on again what was on already. */
  turnedOn?(guildId: string): Promise<void>;
}

/** A module's `/config <module>` subcommand group. Lives in `src/modules/<name>/config.ts`. */
export interface ConfigSection {
  build(group: SlashCommandSubcommandGroupBuilder): SlashCommandSubcommandGroupBuilder;
  run(ctx: CommandContext): Promise<void>;
  /** One short line for /config view, like "2 feeds". */
  view?(guildId: string): Promise<string>;
}

/** Where a module posts by default, picked in /setup. */
export interface SetupChannel {
  /** What posts there, in the plural, like "Welcome messages". */
  what: string;
  types: ChannelType[];
  /** Everything lobo has to be allowed to do there. */
  permissions(guildId: string): Promise<PermissionsString[]>;
  /** The channels it posts in now. Usually none or one. */
  current(guildId: string): Promise<string[]>;
  /** Also runs when the same channel is picked again. */
  choose(client: Client, guildId: string, channelId: string): Promise<void>;
}

/** A module's part of /setup. Lives in `src/modules/<name>/setup.ts`. */
export interface SetupSection {
  /** What the module does, in one line. Its description if left out. */
  about?: string;
  /** What it still needs before it does anything, or what it has. For modules without a channel. */
  status?(guildId: string): Promise<string>;
  channel?: SetupChannel;
  /** What else to tell a manager on the module's own screen. */
  more?(ctx: { guildId: string; userId: string; env: Env }): Promise<string[]>;
}

export interface HttpDeps {
  env: Env;
  log: Logger;
}

/** A module's HTTP routes. Lives in `src/modules/<name>/routes/`, one Fastify scope per file. */
export type HttpRoutes = (app: FastifyInstance, deps: HttpDeps) => Promise<void>;

export interface LoadedModule {
  meta: ModuleMeta;
  commands: Command[];
  events: EventHandler[];
  jobs: JobHandler[];
  config: ConfigSection | null;
  setup: SetupSection | null;
  routes: HttpRoutes[];
}

export interface Registry {
  modules: LoadedModule[];
  commands: Map<string, { command: Command; module: ModuleMeta }>;
}
