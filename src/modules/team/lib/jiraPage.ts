export interface Page {
  title: string;
  /** Paragraphs of plain text. */
  body: string[];
  code?: string;
}

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escape = (text: string): string => text.replace(/[&<>"']/g, (c) => ENTITIES[c]!);

const STYLE = `
:root { color-scheme: dark light; --page: #0a0a0a; --card: #171717; --text: #fafafa; --quiet: #a3a3a3; --line: #262626; }
@media (prefers-color-scheme: light) { :root { --page: #fafafa; --card: #fff; --text: #171717; --quiet: #525252; --line: #e5e5e5; } }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--page); color: var(--text);
  font: 400 1rem/1.5 Geist, ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
main { box-sizing: border-box; width: min(100% - 2rem, 28rem); margin: 2rem 0; padding: 2rem; background: var(--card);
  border: 1px solid var(--line); border-radius: 0.75rem; overflow-wrap: anywhere; }
h1 { margin: 0 0 1rem; font-size: 1.5rem; line-height: 1.2; font-weight: 600; letter-spacing: -0.01em; }
p { margin: 0 0 1rem; color: var(--quiet); }
p:last-child { margin: 0; }
p:first-of-type { color: var(--text); }
output { display: block; margin: 0 0 1rem; padding: 1rem; border: 1px solid var(--line); border-radius: 0.5rem; text-align: center;
  font: 500 2rem/1.2 "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace; font-variant-ligatures: none; }
`;

/** What the manager sees in the browser after Atlassian. Works without scripts or anything from another site. */
export function renderPage({ title, body, code }: Page): string {
  const [first = '', ...rest] = body.map((text) => `<p>${escape(text)}</p>`);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)} · lobo</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<h1>${escape(title)}</h1>
${first}
${code ? `<output>${escape(code)}</output>` : ''}
${rest.join('\n')}
</main>
</body>
</html>
`;
}

export const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  // The address holds the values Atlassian sent.
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
};
