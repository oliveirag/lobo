import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { Cooldowns } from '../../src/core/cooldowns.js';
import { commandPayload } from '../../src/core/deploy.js';
import { handleCommand } from '../../src/core/dispatch.js';
import { buildRegistry, loadModules } from '../../src/core/loader.js';
import { resetDb } from '../db.js';
import { asInteraction, fakeCommand, fakeInteraction, fakeModule, lastEmbed, silentLog, testEnv } from '../helpers.js';

async function realRegistry() {
  const root = fileURLToPath(new URL('../../src/modules', import.meta.url));
  return buildRegistry(await loadModules(root, null));
}

describe('commandPayload', () => {
  it('serializes every registered command', () => {
    const registry = buildRegistry([
      fakeModule('core', [fakeCommand('ping'), fakeCommand('help')]),
      fakeModule('fun', [fakeCommand('roll')]),
    ]);
    expect(commandPayload(registry).map((c) => c.name)).toEqual(['ping', 'help', 'roll']);
  });

  it('registers the kept commands and excludes retired commands across all real modules', async () => {
    const names = commandPayload(await realRegistry()).map((c) => c.name);
    const removed = ['pp', '8ball', 'choose', 'roll', 'rps', 'rate', 'ship', 'meme', 'cat', 'ping'];
    expect(names.filter((name) => removed.includes(name))).toEqual([]);
    expect(names).toEqual(expect.arrayContaining(['coinflip', 'dog', 'trivia', 'tictactoe', 'giveaway']));
    // Discord caps global chat commands at 100.
    expect(names.length).toBeLessThanOrEqual(100);
  });
});

it('answers the remaining games, dog and giveaway commands through the real registry', async ({ onTestFinished }) => {
  await resetDb();
  const deps = {
    registry: await realRegistry(),
    env: testEnv(),
    cooldowns: new Cooldowns(() => 0),
    isModuleEnabled: async () => true,
    log: silentLog(),
  };

  const coin = fakeInteraction({ commandName: 'coinflip' });
  await handleCommand(asInteraction(coin), deps);
  expect(lastEmbed(coin.reply).description).toMatch(/Heads|Tails/);

  const game = { ...fakeInteraction({ commandName: 'tictactoe' }), options: { getUser: () => null } };
  await handleCommand(asInteraction(game), deps);
  expect(lastEmbed(game.reply).description).toContain("<@u1>'s turn");

  const giveaway = {
    ...fakeInteraction({ commandName: 'giveaway' }),
    inCachedGuild: () => true,
    options: { getSubcommand: () => 'list' },
  };
  await handleCommand(asInteraction(giveaway), deps);
  expect(lastEmbed(giveaway.reply).description).toContain('Nothing running');

  onTestFinished(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  const image = 'https://example.com/dog.jpg';
  vi.stubGlobal('fetch', async () => Response.json({ message: image }));
  const dog = { ...fakeInteraction({ commandName: 'dog' }), deferReply: vi.fn() };
  await handleCommand(asInteraction(dog), deps);
  expect(lastEmbed(dog.editReply).image?.url).toBe(image);

  vi.useFakeTimers();
  vi.stubGlobal('fetch', async () => Response.json({
    response_code: 0,
    results: [{
      category: 'Math',
      difficulty: 'easy',
      question: 'Is 2 even?',
      correct_answer: 'True',
      incorrect_answers: ['False'],
    }],
  }));
  const trivia = {
    ...fakeInteraction({ commandName: 'trivia' }),
    id: 'round1',
    deferReply: vi.fn(),
    options: { getInteger: () => null, getString: () => null },
  };
  await handleCommand(asInteraction(trivia), deps);
  expect(lastEmbed(trivia.editReply).description).toContain('Is 2 even?');
  vi.advanceTimersByTime(20_000);
  expect(lastEmbed(trivia.editReply).description).toContain('Answer: **A. True**');
});
