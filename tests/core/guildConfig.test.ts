import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../src/db.js';
import {
  clearGuildConfigCache,
  getDisabledModules,
  isModuleEnabled,
  setModuleEnabled,
} from '../../src/core/guildConfig.js';
import { resetDb } from '../db.js';

const levels = { name: 'levels', description: '' };
const quiet = { name: 'quiet', description: '', startsOff: true };

describe('guildConfig', () => {
  beforeEach(resetDb);

  it('uses each module’s default for an unknown guild without saving anything', async () => {
    expect(await isModuleEnabled('g1', levels)).toBe(true);
    expect(await isModuleEnabled('g1', quiet)).toBe(false);
    expect(await prisma.moduleChoice.count()).toBe(0);
  });

  it('persists a disabled module', async () => {
    await setModuleEnabled('g1', 'levels', false);
    clearGuildConfigCache();
    expect(await isModuleEnabled('g1', levels)).toBe(false);
    expect([...(await getDisabledModules('g1', [levels, quiet]))]).toEqual(['levels', 'quiet']);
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
    expect(await isModuleEnabled('g2', { ...quiet, startsOff: false })).toBe(false);
  });

  describe('when reading is slow or fails', () => {
    // Prisma builds its methods on demand, so vi.spyOn can't put them back.
    const { findMany } = prisma.moduleChoice;
    const read = vi.fn();
    beforeEach(() => {
      read.mockReset().mockImplementation(findMany);
      prisma.moduleChoice.findMany = read;
    });
    afterEach(() => {
      prisma.moduleChoice.findMany = findMany;
    });

    it('keeps a choice made while an older read was still on its way', async () => {
      let answer = (_rows: never[]) => {};
      read.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
      const reading = isModuleEnabled('g1', quiet);
      const saving = setModuleEnabled('g1', 'quiet', true);
      await vi.waitFor(async () => expect(await prisma.moduleChoice.count()).toBe(1));
      answer([]);
      await Promise.all([reading, saving]);
      expect(await isModuleEnabled('g1', quiet)).toBe(true);
    });

    it('saves a choice without an error when an older read fails', async () => {
      let fail = (_error: Error) => {};
      read.mockReturnValueOnce(new Promise((_, reject) => (fail = reject)));
      const reading = isModuleEnabled('g1', quiet);
      const saving = setModuleEnabled('g1', 'quiet', true);
      await vi.waitFor(async () => expect(await prisma.moduleChoice.count()).toBe(1));
      fail(new Error('locked'));
      await expect(reading).rejects.toThrow('locked');
      await expect(saving).resolves.toBeUndefined();
      expect(await isModuleEnabled('g1', quiet)).toBe(true);
    });

    it('reads again after a failed read', async () => {
      await setModuleEnabled('g1', 'levels', false);
      read.mockRejectedValueOnce(new Error('locked'));
      await expect(isModuleEnabled('g1', levels)).rejects.toThrow('locked');
      expect(await isModuleEnabled('g1', levels)).toBe(false);
    });
  });
});
