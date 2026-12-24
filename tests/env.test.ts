import { describe, expect, it } from 'vitest';
import { parseEnv } from '../src/env.js';

const base = { DISCORD_TOKEN: 'token', DISCORD_CLIENT_ID: 'client' };

describe('parseEnv', () => {
  it('applies defaults', () => {
    const env = parseEnv(base);
    expect(env).toEqual({
      discordToken: 'token',
      clientId: 'client',
      devGuildId: undefined,
      databaseUrl: 'file:./dev.db',
      port: 3000,
      enabledModules: null,
      ownerIds: [],
      isProduction: false,
      encryptionKey: undefined,
      publicUrl: undefined,
      jiraWebhookSecret: undefined,
    });
  });

  it('splits and trims list vars', () => {
    const env = parseEnv({ ...base, ENABLED_MODULES: ' core, team ,', OWNER_IDS: '1,2' });
    expect(env.enabledModules).toEqual(['core', 'team']);
    expect(env.ownerIds).toEqual(['1', '2']);
  });

  it('treats an empty DEV_GUILD_ID as unset and reads production', () => {
    const env = parseEnv({ ...base, DEV_GUILD_ID: '', NODE_ENV: 'production', PORT: '8080' });
    expect(env.devGuildId).toBeUndefined();
    expect(env.isProduction).toBe(true);
    expect(env.port).toBe(8080);
  });

  it('names missing required vars', () => {
    expect(() => parseEnv({})).toThrow(/DISCORD_TOKEN.*DISCORD_CLIENT_ID/);
  });

  it('reads the Jira webhook secret and treats an empty one as unset', () => {
    expect(parseEnv({ ...base, JIRA_WEBHOOK_SECRET: 'jira' }).jiraWebhookSecret).toBe('jira');
    expect(parseEnv({ ...base, JIRA_WEBHOOK_SECRET: '' }).jiraWebhookSecret).toBeUndefined();
  });

  it('reads the encryption key, and starts without it when it is missing or malformed', () => {
    const read = (ENCRYPTION_KEY?: string) => parseEnv({ ...base, ENCRYPTION_KEY }).encryptionKey;
    expect(read('0f'.repeat(32))).toEqual(Buffer.alloc(32, 0x0f));
    expect(read(` "${'0F'.repeat(32)}"\n`)).toEqual(Buffer.alloc(32, 0x0f));
    for (const bad of [undefined, '', 'short', '0f'.repeat(31), '0f'.repeat(33), 'zz'.repeat(32)]) expect(read(bad), bad).toBeUndefined();
  });

  it('reads the public address with or without https, and nothing less safe', () => {
    const read = (PUBLIC_URL?: string) => parseEnv({ ...base, PUBLIC_URL }).publicUrl;
    for (const good of ['https://lobo.example', 'lobo.example', 'https://lobo.example/webhooks/', ' "lobo.example" ']) {
      expect(read(good), good).toBe('https://lobo.example');
    }
    for (const bad of [undefined, '', 'http://lobo.example', 'ftp://lobo.example', 'https://', '${{RAILWAY_PUBLIC_DOMAIN}}']) expect(read(bad), bad).toBeUndefined();
  });

  it('reads Jira API access only when all three vars are set', () => {
    const jira = { JIRA_BASE_URL: 'https://sd.atlassian.net/', JIRA_EMAIL: 'bot@ucf.edu', JIRA_API_TOKEN: 't' };
    expect(parseEnv({ ...base, ...jira }).jira).toEqual({
      baseUrl: 'https://sd.atlassian.net',
      email: 'bot@ucf.edu',
      token: 't',
    });
    expect(parseEnv({ ...base, ...jira, JIRA_API_TOKEN: '' }).jira).toBeUndefined();
    const messy = parseEnv({
      ...base,
      JIRA_BASE_URL: 'https://sd.atlassian.net/jira/your-work',
      JIRA_EMAIL: ' bot@ucf.edu ',
      JIRA_API_TOKEN: '"ATATT3x abc\ndef"\n',
    });
    expect(messy.jira).toEqual({ baseUrl: 'https://sd.atlassian.net', email: 'bot@ucf.edu', token: 'ATATT3xabcdef' });
  });
});
