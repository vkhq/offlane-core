// SPDX-License-Identifier: GPL-3.0-or-later
// A Markdown document as a page of HTML to print: the text as markdown-it
// reads it, in a plain style of Offlane's own made for paper. The Mac's
// own fonts, code in a fixed-width one, tables with lines, and pictures no
// wider than the page.
//
// HTML written in the document is kept, as Markdown allows; the page is
// printed with no script running and nothing loaded from outside its
// folder (../print.ts), so it can do no more than any page can.
//
// No Electron import, so tests load it under plain Node.
import MarkdownIt, { type Token } from 'markdown-it';

/** The style every Markdown page is printed in. */
export const PRINT_STYLE = `
:root { color-scheme: light; }
html {
  font: 11pt/1.5 -apple-system, BlinkMacSystemFont, "Helvetica Neue", Helvetica, Arial, sans-serif;
  color: #1d1d1f;
  background: #fff;
  -webkit-print-color-adjust: exact;
  print-color-adjust: exact;
}
body { margin: 0; overflow-wrap: break-word; }
h1, h2, h3, h4, h5, h6 {
  line-height: 1.25;
  margin: 1.4em 0 0.5em;
  font-weight: 600;
  break-after: avoid;
}
body > :first-child { margin-top: 0; }
h1 { font-size: 1.9em; }
h2 { font-size: 1.5em; }
h3 { font-size: 1.25em; }
h4 { font-size: 1.1em; }
h5, h6 { font-size: 1em; }
h1, h2 { padding-bottom: 0.2em; border-bottom: 1px solid #d2d2d7; }
p, ul, ol, dl, table, pre, blockquote, figure { margin: 0 0 0.9em; }
ul, ol { padding-left: 1.6em; }
li > p { margin: 0.3em 0; }
li > ul, li > ol { margin-bottom: 0; }
a { color: #0b57d0; text-decoration: none; }
strong { font-weight: 600; }
code, kbd, samp, pre {
  font-family: ui-monospace, "SF Mono", Menlo, Monaco, monospace;
  font-size: 0.88em;
}
code { padding: 0.1em 0.3em; border-radius: 3px; background: #f2f2f4; }
pre {
  padding: 0.7em 0.9em;
  border: 1px solid #e0e0e4;
  border-radius: 4px;
  background: #f6f6f8;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  line-height: 1.4;
}
pre code { padding: 0; background: none; font-size: 1em; }
blockquote { margin-left: 0; padding: 0 1em; border-left: 3px solid #d2d2d7; color: #515154; }
table { border-collapse: collapse; }
th, td { padding: 0.3em 0.6em; border: 1px solid #b8b8bd; text-align: left; vertical-align: top; }
th { background: #f2f2f4; font-weight: 600; }
tr, img, pre, blockquote { break-inside: avoid; }
img { max-width: 100%; height: auto; }
hr { margin: 1.5em 0; border: 0; border-top: 1px solid #d2d2d7; }
`;

/** What may run in a Markdown page, said in the page too, should anything
 *  else ever load it: no script, and nothing embedded. */
const POLICY = "script-src 'none'; object-src 'none'";

/** `text` as HTML shows it, every character meant. */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** The words of the document's first top heading, as plain text. */
function firstHeading(tokens: readonly Token[]): string {
  const at = tokens.findIndex(
    (token) => token.type === 'heading_open' && token.tag === 'h1',
  );
  const inline = at === -1 ? undefined : tokens[at + 1];
  if (!inline || inline.type !== 'inline') return '';
  return (inline.children ?? [])
    .filter((child) => child.type === 'text' || child.type === 'code_inline')
    .map((child) => child.content)
    .join('')
    .trim();
}

/**
 * A whole page of HTML for the Markdown `source`, titled by its first top
 * heading or, without one, `fallbackTitle`.
 */
export function markdownPage(source: string, fallbackTitle: string): string {
  const reader = new MarkdownIt('default', {
    html: true,
    linkify: true,
    typographer: false,
  });
  const env = {};
  const tokens = reader.parse(source, env);
  const title = firstHeading(tokens) || fallbackTitle;
  const body = reader.renderer.render(tokens, reader.options, env);
  return [
    '<!doctype html>',
    '<html>',
    '<head>',
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${POLICY}">`,
    `<title>${escapeHtml(title)}</title>`,
    `<style>${PRINT_STYLE}</style>`,
    '</head>',
    '<body>',
    body,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}
