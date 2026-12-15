// SPDX-License-Identifier: GPL-3.0-or-later
// The little of markdown-it that making a page of Markdown uses: the
// package carries no types of its own.
declare module 'markdown-it' {
  export interface Token {
    type: string;
    tag: string;
    content: string;
    children: Token[] | null;
  }

  export interface Options {
    html?: boolean;
    linkify?: boolean;
    typographer?: boolean;
    xhtmlOut?: boolean;
  }

  export default class MarkdownIt {
    constructor(preset?: 'commonmark' | 'default' | 'zero', options?: Options);
    parse(src: string, env: object): Token[];
    renderer: {
      render(tokens: Token[], options: Options, env: object): string;
    };
    options: Options;
  }
}
