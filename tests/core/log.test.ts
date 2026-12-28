import { inspect } from 'node:util';
import { DiscordAPIError, HTTPError } from 'discord.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { log } from '../../src/core/log.js';

describe('log', () => {
  afterEach(() => vi.restoreAllMocks());

  it("shows why Discord refused something, without what lobo tried to post", () => {
    const lines: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...args) => void lines.push(args.map((a) => inspect(a, { depth: 9 })).join(' ')));
    const body = { files: undefined, json: { embeds: [{ description: 'a deleted sekrit' }] } };
    const url = 'https://discord.com/api/v10/webhooks/1/token-sekrit/messages/2';
    const refused = new DiscordAPIError({ code: 50035, message: 'Invalid Form Body' }, 50035, 400, 'POST', url, body);
    log.error('posting failed', refused);
    log.error('posting failed', new Error('job failed', { cause: refused }));
    log.error('posting failed', new HTTPError(502, 'Bad Gateway', 'POST', url, body));

    const text = lines.join('\n');
    expect(text).not.toContain('sekrit');
    for (const part of ['DiscordAPIError[50035]', 'Invalid Form Body', 'HTTPError', '502', 'job failed', 'log.test.ts']) expect(text).toContain(part);
  });

  it('leaves everything else as it is', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = new Error('plain');
    log.warn('text', error, { a: 1 });
    expect(spy.mock.calls[0]!.slice(1)).toEqual(['WARN', 'text', error, { a: 1 }]);
  });
});
