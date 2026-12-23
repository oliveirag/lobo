import { z } from 'zod';
import { UserError } from '../../../core/errors.js';

export type JsonFetch = (url: string) => Promise<unknown>;

const TIMEOUT_MS = 8_000;

export const fetchJson: JsonFetch = async (url) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { 'user-agent': 'lobo' } });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return res.json();
};

const DOWN = "That service isn't answering. Try again in a bit.";

async function get<T>(schema: z.ZodType<T>, url: string, fetcher: JsonFetch): Promise<T> {
  let body: unknown;
  try {
    body = await fetcher(url);
  } catch {
    throw new UserError(DOWN);
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new UserError(DOWN);
  return parsed.data;
}

export async function dogImage(fetcher: JsonFetch = fetchJson): Promise<string> {
  return (await get(z.object({ message: z.string().url() }), 'https://dog.ceo/api/breeds/image/random', fetcher)).message;
}
