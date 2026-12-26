import type { ChatInputCommandInteraction, MessageComponentInteraction } from 'discord.js';
import type { Env } from '../env.js';
import type { Cooldowns } from './cooldowns.js';
import { err } from './embeds.js';
import { UserError, moduleOff, reportError } from './errors.js';
import type { Logger } from './log.js';
import { checkAccess } from './perms.js';
import { respond, type Repliable } from './reply.js';
import type { Command, ModuleMeta, Registry } from './types.js';

export interface DispatchDeps {
  registry: Registry;
  env: Env;
  cooldowns: Cooldowns;
  isModuleEnabled: (guildId: string, module: ModuleMeta) => Promise<boolean>;
  log: Logger;
}

/** Throws unless this person may use the command here, right now. */
async function requireAccess(
  { command, module }: { command: Command; module: ModuleMeta },
  interaction: ChatInputCommandInteraction | MessageComponentInteraction,
  deps: DispatchDeps,
): Promise<void> {
  const guildId = interaction.inGuild() ? interaction.guildId : null;
  if (guildId && !module.alwaysOn && !(await deps.isModuleEnabled(guildId, module))) throw moduleOff(module);

  const denied = checkAccess(command, {
    userId: interaction.user.id,
    ownerIds: deps.env.ownerIds,
    inGuild: guildId !== null,
    has: (permission) => interaction.memberPermissions?.has(permission) ?? false,
  });
  if (denied) throw new UserError(denied);
}

export async function handleCommand(interaction: ChatInputCommandInteraction, deps: DispatchDeps): Promise<void> {
  const entry = deps.registry.commands.get(interaction.commandName);
  if (!entry) {
    await respond(interaction, err("I don't know that command anymore. It may have been removed."));
    return;
  }
  const { command } = entry;
  const userId = interaction.user.id;

  try {
    await requireAccess(entry, interaction, deps);

    if (command.cooldownSeconds && !deps.env.ownerIds.includes(userId)) {
      const left = deps.cooldowns.hit(`${command.data.name}:${userId}`, command.cooldownSeconds);
      if (left > 0) throw new UserError(`Slow down. Try again in ${left}s.`);
    }

    await command.run({ interaction, registry: deps.registry, env: deps.env });
  } catch (error) {
    await reportError(interaction, error, deps.log);
  }
}

/** Buttons and menus that belong to a command. Modules handle the others in their events. */
export async function handleClick(interaction: MessageComponentInteraction, deps: DispatchDeps): Promise<void> {
  const entry = deps.registry.commands.get(interaction.customId.split(':', 1)[0]!);
  if (!entry?.command.click) return;
  try {
    await requireAccess(entry, interaction, deps);
    await entry.command.click({ interaction, registry: deps.registry, env: deps.env });
  } catch (error) {
    await reportError(interaction as Repliable, error, deps.log);
  }
}
