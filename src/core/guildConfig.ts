import { prisma } from '../db.js';
import type { ModuleMeta } from './types.js';

// Single process, so an in-memory cache stays correct as long as writes go through here.
// Holds the read itself, so a choice saved while a read is on its way still lands on top of it.
const cache = new Map<string, Promise<Map<string, boolean>>>();

async function readChoices(guildId: string): Promise<Map<string, boolean>> {
  const rows = await prisma.moduleChoice.findMany({ where: { guildId } });
  return new Map(rows.map((row) => [row.module, row.enabled]));
}

/** What a server chose, on or off, by module name. Modules it never touched aren't in it. */
async function getChoices(guildId: string): Promise<Map<string, boolean>> {
  const reading = cache.get(guildId) ?? readChoices(guildId);
  cache.set(guildId, reading);
  try {
    return await reading;
  } catch (error) {
    if (cache.get(guildId) === reading) cache.delete(guildId);
    throw error;
  }
}

const isOn = (choices: ReadonlyMap<string, boolean>, module: ModuleMeta): boolean =>
  choices.get(module.name) ?? !module.startsOff;

export async function isModuleEnabled(guildId: string, module: ModuleMeta): Promise<boolean> {
  return isOn(await getChoices(guildId), module);
}

/** The names of these modules that are off in this server. */
export async function getDisabledModules(guildId: string, modules: readonly ModuleMeta[]): Promise<ReadonlySet<string>> {
  const choices = await getChoices(guildId);
  return new Set(modules.filter((m) => !isOn(choices, m)).map((m) => m.name));
}

/** Only saves it. When a manager chooses, use `chooseModule`. */
export async function setModuleEnabled(guildId: string, module: string, enabled: boolean): Promise<void> {
  await prisma.moduleChoice.upsert({
    where: { guildId_module: { guildId, module } },
    create: { guildId, module, enabled },
    update: { enabled },
  });
  // It's saved by now, so a read that fails is only a problem for whoever asked for it.
  await cache.get(guildId)?.then((choices) => choices.set(module, enabled), () => {});
}

/** Saves what a manager chose, and lets the module pick up what waited while it was off. */
export async function chooseModule(guildId: string, module: ModuleMeta, enabled: boolean): Promise<void> {
  await setModuleEnabled(guildId, module.name, enabled);
  if (enabled) await module.turnedOn?.(guildId);
}

export function forgetModuleChoices(guildId: string): void {
  cache.delete(guildId);
}

export function clearGuildConfigCache(): void {
  cache.clear();
}
