// What fits in a Discord embed.
export const MAX_TITLE = 256;
export const MAX_DETAIL = 4_096;

export const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);
