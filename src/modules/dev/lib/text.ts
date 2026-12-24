// What fits in a Discord embed.
export const MAX_TITLE = 256;
export const MAX_DETAIL = 4_096;

/** Never leaves half an emoji at the cut, because the database refuses it. */
export function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '')}…`;
}
