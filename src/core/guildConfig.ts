import { prisma } from '../db.js';
import type { ModuleMeta } from './types.js';

// Single process, so an in-memory cache stays correct as long as writes go through here.
const cache = new Map<string, Map<string, boolean>>();

/** What a server chose, on or off, by module name. Modules it never touched aren't in it. */
async function getChoices(guildId: string): Promise<ReadonlyMap<string, boolean>> {
  const hit = cache.get(guildId);
  if (hit) return hit;
  const rows = await prisma.moduleChoice.findMany({ where: { guildId } });
  const choices = new Map(rows.map((row) => [row.module, row.enabled]));
  cache.set(guildId, choices);
  return choices;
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

export async function setModuleEnabled(guildId: string, module: string, enabled: boolean): Promise<void> {
  await prisma.moduleChoice.upsert({
    where: { guildId_module: { guildId, module } },
    create: { guildId, module, enabled },
    update: { enabled },
  });
  cache.get(guildId)?.set(module, enabled);
}

export function clearGuildConfigCache(): void {
  cache.clear();
}
