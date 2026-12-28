// What fits in a Discord embed.
export const MAX_TITLE = 256;
export const MAX_DETAIL = 4_096;

/** The most room a name, status or branch gets inside a post's details. */
const MAX_PART = 200;

/** Never leaves half an emoji at the cut, because the database refuses it. */
export function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '')}…`;
}

/**
 * What Discord would turn into something else: Markdown, mentions, bare links and emoji codes anywhere,
 * and headings, lists and quotes at the start of a line.
 */
const SYNTAX = /[\\`*_~|[\]<@]|:(?=:*(?:\/\/|[^\s:]+:))|(?<=^\s*)(?:>|#(?=#{0,2}(?:\s|$))|-(?=#?(?:\s|$)))|(?<=^\s*\d+)\.(?=\s|$)/gm;

/** Characters nobody sees. Some reorder the text around them, lobo's own included. */
const INVISIBLE = /[\u0000-\u0008\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;

const LINE_BREAK = /\r\n|[\r\n\u2028\u2029]/;

/**
 * Text someone else wrote, made to show in Discord exactly as they wrote it, in at most `max` characters.
 * It becomes one line, unless `lines` keeps the breaks and indents.
 * discord.js's own `escapeMarkdown` leaves links, mentions and more working.
 * Not for an embed's author or footer: Discord shows those as they are, backslashes included.
 */
export function plain(text: string, max: number, { lines = false } = {}): string {
  // A webhook can send megabytes, so most of it is dropped before looking closer.
  const written = clip(text, 2 * MAX_DETAIL).replace(INVISIBLE, '').split(LINE_BREAK).map((line) => (lines ? line.trimEnd() : line.trim()));
  const start = clip(lines ? written.join('\n').trim() : written.filter(Boolean).join(' '), max);
  const safe = start.replace(SYNTAX, '\\$&');
  if (safe.length <= max) return safe;
  // Whole characters only, each with its backslash.
  let cut = '';
  for (const [character] of safe.matchAll(/\\?./gsu)) {
    if (cut.length + character.length >= max) break;
    cut += character;
  }
  return `${cut}…`;
}

/** A name, status, branch or tag inside a post's details. */
export const plainPart = (text: string): string => plain(text, MAX_PART);
