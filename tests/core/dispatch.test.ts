import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Cooldowns } from '../../src/core/cooldowns.js';
import { handleCommand, type DispatchDeps } from '../../src/core/dispatch.js';
import { UserError } from '../../src/core/errors.js';
import { buildRegistry, loadModules } from '../../src/core/loader.js';
import type { Command, Registry } from '../../src/core/types.js';
import { resetDb } from '../db.js';
import { asInteraction, fakeCommand, fakeInteraction, fakeModule, lastEmbed, silentLog, testEnv } from '../helpers.js';

function setup(cmd: Command, meta: { alwaysOn?: boolean } = {}, enabled = true) {
  const registry = buildRegistry([fakeModule('fun', [cmd], meta)]);
  const deps: DispatchDeps = {
    registry,
    env: testEnv(),
    cooldowns: new Cooldowns(() => 0),
    isModuleEnabled: vi.fn(async () => enabled),
    log: silentLog(),
  };
  return { deps };
}

describe('handleCommand', () => {
  it('runs the command with context', async () => {
    const cmd = fakeCommand('ping');
    const { deps } = setup(cmd);
    const i = fakeInteraction();
    await handleCommand(asInteraction(i), deps);
    expect(cmd.run).toHaveBeenCalledWith({ interaction: i, registry: deps.registry, env: deps.env });
  });

  it('answers unknown commands', async () => {
    const { deps } = setup(fakeCommand('ping'));
    const i = fakeInteraction({ commandName: 'gone' });
    await handleCommand(asInteraction(i), deps);
    expect(lastEmbed(i.reply).description).toMatch(/don't know that command/);
  });

  it('blocks commands from modules disabled in the guild', async () => {
    const cmd = fakeCommand('ping');
    const { deps } = setup(cmd, {}, false);
    const i = fakeInteraction();
    await handleCommand(asInteraction(i), deps);
    expect(cmd.run).not.toHaveBeenCalled();
    expect(lastEmbed(i.reply).description).toMatch(/fun\*\* is off in this server.*\/setup/);
  });

  it('ignores toggles for alwaysOn modules', async () => {
    const cmd = fakeCommand('ping');
    const { deps } = setup(cmd, { alwaysOn: true }, false);
    await handleCommand(asInteraction(fakeInteraction()), deps);
    expect(cmd.run).toHaveBeenCalled();
  });

  it('enforces access rules', async () => {
    const cmd = fakeCommand('ping', { ownerOnly: true });
    const { deps } = setup(cmd);
    const i = fakeInteraction();
    await handleCommand(asInteraction(i), deps);
    expect(cmd.run).not.toHaveBeenCalled();
    expect(lastEmbed(i.reply).description).toMatch(/owner/);
  });

  it('applies cooldowns to everyone but owners', async () => {
    const cmd = fakeCommand('ping', { cooldownSeconds: 10 });
    const { deps } = setup(cmd);
    await handleCommand(asInteraction(fakeInteraction()), deps);
    const second = fakeInteraction();
    await handleCommand(asInteraction(second), deps);
    expect(cmd.run).toHaveBeenCalledTimes(1);
    expect(lastEmbed(second.reply).description).toMatch(/Try again in 10s/);

    await handleCommand(asInteraction(fakeInteraction({ user: { id: 'owner' } })), deps);
    await handleCommand(asInteraction(fakeInteraction({ user: { id: 'owner' } })), deps);
    expect(cmd.run).toHaveBeenCalledTimes(3);
  });

  it('reports errors thrown by the command', async () => {
    const cmd = fakeCommand('ping', {
      run: async () => {
        throw new UserError('Nope.');
      },
    });
    const { deps } = setup(cmd);
    const i = fakeInteraction();
    await handleCommand(asInteraction(i), deps);
    expect(lastEmbed(i.reply).description).toContain('Nope.');
  });
});

describe('fun and giveaway commands through the real modules', () => {
  let registry: Registry;

  beforeAll(async () => {
    registry = buildRegistry(await loadModules(fileURLToPath(new URL('../../src/modules', import.meta.url)), null));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  async function send(commandName: string, extra: Record<string, unknown> = {}) {
    const i = Object.assign(fakeInteraction({ commandName }), {
      deferReply: vi.fn(async () => {
        i.deferred = true;
      }),
      ...extra,
    });
    await handleCommand(asInteraction(i), {
      registry,
      env: testEnv(),
      cooldowns: new Cooldowns(() => 0),
      isModuleEnabled: async () => true,
      log: silentLog(),
    });
    return i;
  }

  it('/coinflip lands on a side', async () => {
    const i = await send('coinflip');
    expect(lastEmbed(i.reply).description).toMatch(/Heads|Tails/);
  });

  it('/tictactoe starts a game against lobo', async () => {
    const i = await send('tictactoe', { options: { getUser: () => null } });
    expect(lastEmbed(i.reply).description).toContain("<@u1>'s turn");
  });

  it('/giveaway lists what is running', async () => {
    await resetDb();
    const i = await send('giveaway', { inCachedGuild: () => true, options: { getSubcommand: () => 'list' } });
    expect(lastEmbed(i.reply).description).toContain('Nothing running');
  });

  it('/dog shows a picture', async () => {
    const image = 'https://example.com/dog.jpg';
    vi.stubGlobal('fetch', async () => Response.json({ message: image }));
    const i = await send('dog');
    expect(lastEmbed(i.editReply).image?.url).toBe(image);
  });

  it('/trivia asks a question and reveals the answer', async () => {
    vi.useFakeTimers();
    const question = {
      category: 'Math',
      difficulty: 'easy',
      question: 'Is 2 even?',
      correct_answer: 'True',
      incorrect_answers: ['False'],
    };
    vi.stubGlobal('fetch', async () => Response.json({ response_code: 0, results: [question] }));
    const i = await send('trivia', { id: 'round1', options: { getInteger: () => null, getString: () => null } });
    expect(lastEmbed(i.editReply).description).toContain('Is 2 even?');
    vi.advanceTimersByTime(20_000);
    expect(lastEmbed(i.editReply).description).toContain('Answer: **A. True**');
  });
});
