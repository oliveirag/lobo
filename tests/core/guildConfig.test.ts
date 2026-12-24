import { beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../../src/db.js';
import {
  clearGuildConfigCache,
  getDisabledModules,
  isModuleEnabled,
  setModuleEnabled,
} from '../../src/core/guildConfig.js';
import { resetDb } from '../db.js';

const levels = { name: 'levels', description: '' };
const startsOff = { name: 'quiet', description: '', startsOff: true };

describe('guildConfig', () => {
  beforeEach(resetDb);

  it('uses each module’s default for an unknown guild without saving anything', async () => {
    expect(await isModuleEnabled('g1', levels)).toBe(true);
    expect(await isModuleEnabled('g1', startsOff)).toBe(false);
    expect(await prisma.moduleChoice.count()).toBe(0);
  });

  it('persists a disabled module', async () => {
    await setModuleEnabled('g1', 'levels', false);
    clearGuildConfigCache();
    expect(await isModuleEnabled('g1', levels)).toBe(false);
    expect([...(await getDisabledModules('g1', [levels, startsOff]))]).toEqual(['levels', 'quiet']);
  });

  it('re-enables a module', async () => {
    await setModuleEnabled('g1', 'levels', false);
    await setModuleEnabled('g1', 'levels', true);
    clearGuildConfigCache();
    expect(await isModuleEnabled('g1', levels)).toBe(true);
  });

  it('keeps guilds separate', async () => {
    await setModuleEnabled('g1', 'levels', false);
    expect(await isModuleEnabled('g2', levels)).toBe(true);
  });

  it('keeps a choice when the default changes later', async () => {
    await setModuleEnabled('g1', 'levels', true);
    await setModuleEnabled('g2', 'quiet', false);
    clearGuildConfigCache();
    expect(await isModuleEnabled('g1', { ...levels, startsOff: true })).toBe(true);
    expect(await isModuleEnabled('g2', { ...startsOff, startsOff: false })).toBe(false);
  });
});
