import { z } from 'zod';

const schema = z.object({
  DISCORD_TOKEN: z.string().min(1),
  DISCORD_CLIENT_ID: z.string().min(1),
  DEV_GUILD_ID: z.string().optional(),
  DATABASE_URL: z.string().default('file:./dev.db'),
  PORT: z.coerce.number().int().positive().default(3000),
  ENABLED_MODULES: z.string().optional(),
  OWNER_IDS: z.string().default(''),
  ENCRYPTION_KEY: z.string().optional(),
  PUBLIC_URL: z.string().optional(),
  JIRA_WEBHOOK_SECRET: z.string().optional(),
  JIRA_BASE_URL: z.string().optional(),
  JIRA_EMAIL: z.string().optional(),
  JIRA_API_TOKEN: z.string().optional(),
  GEMINI_API_KEY: z.string().optional(),
  GEMINI_MODEL: z.string().optional(),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
});

export interface Env {
  discordToken: string;
  clientId: string;
  devGuildId?: string;
  databaseUrl: string;
  port: number;
  enabledModules: string[] | null;
  ownerIds: string[];
  isProduction: boolean;
  /** Encrypts the secrets lobo saves. Unset or malformed means servers can't connect anything new. */
  encryptionKey?: Buffer;
  /** Where the internet reaches lobo, like "https://lobo.example". */
  publicUrl?: string;
  jiraWebhookSecret?: string;
  /** Read-only Jira REST access for /sprint and /team link. All three or none. */
  jira?: { baseUrl: string; email: string; token: string };
  /** Gemini access for the AI module. Unset means AI replies are off. */
  gemini?: GeminiAccess;
}

export interface GeminiAccess {
  apiKey: string;
  model: string;
}

export const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';

const csv = (value: string | undefined): string[] =>
  (value ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);

// Pasted dashboard values often carry quotes or a trailing newline.
const clean = (value: string | undefined): string => (value ?? '').trim().replace(/^(['"])([\s\S]*)\1$/, '$2').trim();

function jiraAccess(baseUrl?: string, email?: string, token?: string): Env['jira'] {
  // Tokens never contain whitespace; a space inside one is left over from copying a wrapped line.
  const [b, e, t] = [clean(baseUrl), clean(email), clean(token).replace(/\s+/g, '')];
  if (!b || !e || !t) return undefined;
  // Keep only the site: "https://x.atlassian.net/jira/your-work" becomes "https://x.atlassian.net".
  const site = /^https?:\/\/[^/]+/i.exec(b)?.[0] ?? b.replace(/\/+$/, '');
  return { baseUrl: site, email: e, token: t };
}

/** 32 bytes as 64 hex characters, from `openssl rand -hex 32`. */
function encryptionKey(value: string | undefined): Buffer | undefined {
  const key = clean(value);
  return /^[0-9a-f]{64}$/i.test(key) ? Buffer.from(key, 'hex') : undefined;
}

/** Railway shows its domains without "https://", so that part is optional. Webhooks need https. */
function publicUrl(value: string | undefined): string | undefined {
  const address = clean(value);
  if (!address) return undefined;
  try {
    const url = new URL(/^[a-z]+:\/\//i.test(address) ? address : `https://${address}`);
    // Letters, digits, dots and dashes only, so an unfilled "${{...}}" placeholder doesn't pass for a domain.
    return url.protocol === 'https:' && /^[a-z0-9.-]+$/.test(url.hostname) ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

let cached: Env | undefined;

/** The process env, parsed once. For events and jobs, which aren't handed the env like commands are. */
export function processEnv(): Env {
  cached ??= parseEnv(process.env);
  return cached;
}

export function parseGemini(raw: Record<string, string | undefined>): GeminiAccess | undefined {
  const apiKey = clean(raw.GEMINI_API_KEY).replace(/\s+/g, '');
  if (!apiKey) return undefined;
  return { apiKey, model: clean(raw.GEMINI_MODEL) || DEFAULT_GEMINI_MODEL };
}

export function parseEnv(raw: Record<string, string | undefined>): Env {
  const result = schema.safeParse(raw);
  if (!result.success) {
    const keys = result.error.issues.map((issue) => issue.path.join('.')).join(', ');
    throw new Error(`Invalid environment: ${keys}`);
  }
  const e = result.data;
  const enabled = csv(e.ENABLED_MODULES);
  return {
    discordToken: e.DISCORD_TOKEN,
    clientId: e.DISCORD_CLIENT_ID,
    devGuildId: e.DEV_GUILD_ID || undefined,
    databaseUrl: e.DATABASE_URL,
    port: e.PORT,
    enabledModules: enabled.length > 0 ? enabled : null,
    ownerIds: csv(e.OWNER_IDS),
    isProduction: e.NODE_ENV === 'production',
    encryptionKey: encryptionKey(e.ENCRYPTION_KEY),
    publicUrl: publicUrl(e.PUBLIC_URL),
    jiraWebhookSecret: e.JIRA_WEBHOOK_SECRET || undefined,
    jira: jiraAccess(e.JIRA_BASE_URL, e.JIRA_EMAIL, e.JIRA_API_TOKEN),
    gemini: parseGemini({ GEMINI_API_KEY: e.GEMINI_API_KEY, GEMINI_MODEL: e.GEMINI_MODEL }),
  };
}
