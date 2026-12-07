import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import { Marked, Markdown, type MarkdownTheme } from "@earendil-works/pi-tui";

const lexer = new Marked();
const marker = `\uE000${randomUUID()}:`;
const offsetPattern = new RegExp(`${marker}(\\d+)\uE001`, "g");
const punctuation = /[!-/:-@[-`{-~]/;
const scheme = /^[a-z][a-z0-9+.-]*:/i;
const windowsDrive = /^[a-z]:[\\/]/i;
const networkPath = /^[\\/]{2}/;

function unmark(text: string): string {
  return text.replace(offsetPattern, "");
}

lexer.use({
  tokenizer: {
    def(source) {
      const token = lexer.Tokenizer.prototype.def.call(this, source);
      if (!token) return;
      token.tag = unmark(token.tag);
      return token.tag ? token : undefined;
    },
    reflink(source, links) {
      return lexer.Tokenizer.prototype.reflink.call(
        this,
        source,
        new Proxy(links, {
          get(target, key) {
            return Reflect.get(target, typeof key === "string" ? unmark(key) : key);
          },
        }),
      );
    },
  },
});

function labelEnd(text: string): number | undefined {
  let offset: number | undefined;
  for (const match of text.matchAll(offsetPattern)) offset = Number(match[1]);
  return offset;
}

function tagClosingBrackets(markdown: string): string {
  return markdown.replace(/(?<!\\)(?:\\\\)*\]/g, (raw: string, offset: number) => {
    const bracket = offset + raw.length - 1;
    if (markdown.slice(bracket - 2, bracket + 1) === "][]") return raw;
    if (/\s/.test(markdown.charAt(bracket + 1)) && /[ xX]/.test(markdown.charAt(bracket - 1))) {
      const before = markdown.slice(markdown.lastIndexOf("\n", bracket) + 1, bracket);
      if (/(?:^|[\s>])(?:[-+*]|\d{1,9}[.)])[\t ]+\[[ xX]$/.test(before)) return raw;
    }
    return `${raw.slice(0, -1)}${marker}${bracket}\uE001]`;
  });
}

export function localMarkdownFileUri(
  href: string,
  cwd: string,
  windows = process.platform === "win32",
): string | undefined {
  if (!href || /^[#?]/.test(href) || /\p{Cc}/u.test(href) || networkPath.test(href)) return;
  if (scheme.test(href) && !(windows && windowsDrive.test(href))) return;

  const separator = href.search(/[?#]/);
  const originalPath = separator === -1 ? href : href.slice(0, separator);
  const suffix = separator === -1 ? "" : href.slice(separator);
  const position = suffix ? null : /:(\d+)(?::(\d+))?$/.exec(originalPath);
  const rawPath = position ? originalPath.slice(0, position.index) : originalPath;
  try {
    const path = decodeURIComponent(rawPath);
    if (!path || /\p{Cc}/u.test(path) || networkPath.test(path)) return;
    if (scheme.test(path) && !(windows && windowsDrive.test(path))) return;
    if (!windows && path.startsWith("\\")) return;
    const paths = windows ? win32 : posix;
    const absolute = /^~[/\\]/.test(path)
      ? paths.resolve(homedir(), path.slice(2))
      : paths.resolve(cwd, path);
    if (networkPath.test(absolute)) return;
    const file = pathToFileURL(absolute, { windows });
    if (position) file.hash = `L${position[1]}${position[2] ? `,${position[2]}` : ""}`;
    const uri = suffix ? new URL(suffix, file) : file;
    return uri.href.replaceAll("|", "%7C");
  } catch {
    return;
  }
}

type Edit = { start: number; end: number; value: string };
type LinkEdit = Edit & { bracket: number };

function inlineDestination(
  markdown: string,
  bracket: number,
  href: string,
  uri: string,
): LinkEdit | undefined {
  const leading = /^\s*/.exec(markdown.slice(bracket + 2))![0].length;
  const first = bracket + 2 + leading;
  const angled = markdown[first] === "<";
  const start = angled ? first + 1 : first;
  let end = start;
  for (let index = 0; index < href.length; index++) {
    if (markdown[end] === "\\" && punctuation.test(markdown.charAt(end + 1))) end++;
    if (markdown[end++] !== href[index]) return;
  }
  if (angled ? markdown[end] !== ">" : !/[\s)]/.test(markdown.charAt(end))) return;
  return { bracket, start, end, value: angled ? uri : `<${uri}>` };
}

export function normalizeMarkdownFileLinks(markdown: string, cwd: string): string {
  if (!/\](?:\(|:)/.test(markdown)) return markdown;
  const edits: LinkEdit[] = [];
  const imageChildren = new WeakSet<object>();
  // Match the Pi Markdown renderer's three-space tab expansion: https://github.com/earendil-works/pi/blob/v1.8.0/packages/tui/src/components/markdown.ts
  const taggedMarkdown = tagClosingBrackets(markdown).replaceAll("\t", "   ");
  lexer.walkTokens(lexer.lexer(taggedMarkdown), (token) => {
    if (token.type === "image" && token.tokens) {
      lexer.walkTokens(token.tokens, (child) => {
        imageChildren.add(child);
      });
    }
    if (token.type !== "link" || !token.raw.startsWith("[") || imageChildren.has(token)) return;
    const href = unmark(token.href);
    const uri = localMarkdownFileUri(href, cwd);
    if (!uri) return;
    const bracket = labelEnd(token.text);
    if (bracket === undefined || markdown[bracket] !== "]") return;
    if (markdown[bracket + 1] === "(") {
      const edit = inlineDestination(markdown, bracket, href, uri);
      if (edit) edits.push(edit);
      return;
    }
    const lastBracket = labelEnd(token.raw);
    if (lastBracket === undefined || lastBracket < bracket || markdown[lastBracket] !== "]") return;
    const collapsed = token.raw.endsWith("][]") && markdown.startsWith("[]", lastBracket + 1);
    const title = token.title ? ` "${unmark(token.title).replace(/[\\"]/g, "\\$&")}"` : "";
    edits.push({
      bracket,
      start: bracket + 1,
      end: lastBracket + (collapsed ? 3 : 1),
      value: `(<${uri}>${title})`,
    });
  });
  if (!edits.length) return markdown;
  const mayContainMath =
    markdown.includes("$") || markdown.includes("\\[") || markdown.includes("\\(");
  return applyEdits(markdown, mayContainMath ? renderedLinks(markdown, edits) : edits);
}

function identity(text: string): string {
  return text;
}

const plainTheme: MarkdownTheme = {
  heading: identity,
  link: identity,
  linkUrl: identity,
  code: identity,
  codeBlock: identity,
  codeBlockBorder: identity,
  quote: identity,
  quoteBorder: identity,
  hr: identity,
  listBullet: identity,
  bold: identity,
  italic: identity,
  strikethrough: identity,
  underline: identity,
};

function renderedLinks(markdown: string, edits: LinkEdit[]): LinkEdit[] {
  const seen = new Set<number>();
  const tags = edits.map(({ bracket }) => ({
    start: bracket,
    end: bracket,
    value: `${marker}${bracket}\uE001`,
  }));
  const probe = applyEdits(markdown, [...edits, ...tags]);
  const theme = {
    ...plainTheme,
    link(text: string) {
      const bracket = labelEnd(text);
      if (bracket !== undefined) seen.add(bracket);
      return text;
    },
  };
  new Markdown(probe, 0, 0, theme, undefined, { renderLatex: false }).render(80);
  return edits.filter(({ bracket }) => seen.has(bracket));
}

function applyEdits(markdown: string, edits: Edit[]): string {
  let result = "";
  let cursor = 0;
  for (const edit of edits.sort((a, b) => a.start - b.start)) {
    if (edit.start < cursor) continue;
    result += markdown.slice(cursor, edit.start) + edit.value;
    cursor = edit.end;
  }
  return result + markdown.slice(cursor);
}
