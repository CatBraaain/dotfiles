import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  convertToPng,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  allocateImageId,
  encodeKitty,
  getCapabilities,
  getCellDimensions,
  getImageDimensions,
  stripTerminalSequences,
  Image,
  Marked,
  type ImageDimensions,
  type Tokens,
} from "@earendil-works/pi-tui";
import { localImagePath, readLocalImage } from "./local-image.ts";
import { fetchRemoteImage, remoteImageOrigins } from "./remote-image.ts";

const MAX_LOADED_IMAGES = 32;
const MAX_ATTEMPTS = 256;
const MAX_ACTIVE = 2;
const MAX_BASE64 = 16 * 1024 * 1024;
const MAX_ROWS = 20;
const MAX_URL = 4096;
const WIDGET = "assistant-markdown-images";
const control = /\p{Cc}/u;
const lexer = new Marked();
const tag = `\uE000${randomUUID()}:`;
const tagEnd = "\uE001";
const tagPattern = new RegExp(tag + "(\\d+)" + tagEnd, "g");

lexer.use({
  tokenizer: {
    reflink(src, links) {
      if (!src.startsWith("![" + tag)) return false;
      const end = src.indexOf(tagEnd) + 1;
      const token = lexer.Tokenizer.prototype.reflink.call(this, "![" + src.slice(end), links);
      if (token?.type !== "image") return false;
      token.raw = src.slice(0, token.raw.length + end - 2);
      return token;
    },
  },
});

type ImageLink = Pick<Tokens.Image, "href" | "text">;

function replaceImages(source: string, replace: (image: ImageLink) => string): string {
  if (!source.includes("![")) return source;
  const normalized = source.replace(/\r\n?/g, "\n");
  const marked = normalized.replace(
    /!\[/g,
    (opener, offset: number) => opener + tag + offset + tagEnd,
  );
  const spans: { at: number; raw: string; image: ImageLink }[] = [];
  lexer.walkTokens(lexer.lexer(marked), (token) => {
    if (token.type !== "image" || !token.raw.startsWith("![" + tag)) return;
    const at = Number(token.raw.slice(2 + tag.length, token.raw.indexOf(tagEnd)));
    const raw = token.raw.replace(tagPattern, "");
    if (!normalized.startsWith(raw, at)) return;
    spans.push({
      at,
      raw,
      image: { text: token.text.replace(tagPattern, ""), href: token.href.replace(tagPattern, "") },
    });
  });
  if (spans.length === 0) return source;
  let from = 0;
  let result = "";
  for (const { at, raw, image } of spans.sort((a, b) => a.at - b.at)) {
    if (at < from) continue;
    result += normalized.slice(from, at) + replace(image);
    from = at + raw.length;
  }
  return result + normalized.slice(from);
}

type Destination = { url: URL; path?: string };

function destination(raw: string, cwd: string): Destination | undefined {
  if (!raw || raw.length > MAX_URL || raw.trim() !== raw || control.test(raw)) return;
  try {
    const decoded = decodeURIComponent(raw);
    if (control.test(decoded) || /^[\\/]{2}|^\\/.test(decoded)) return;
    if (/^https?:\/\//i.test(raw)) {
      if (raw.includes("\\")) return;
      const url = new URL(raw);
      if (!url.username && !url.password) return { url };
      return;
    }
    const windowsDrive = process.platform === "win32" && /^[a-z]:[\\/]/i.test(decoded);
    let path: string;
    if (/^file:\/\//i.test(raw)) {
      const file = new URL(raw);
      if (file.host || file.search || file.hash) return;
      path = fileURLToPath(file);
    } else {
      if (!windowsDrive && /^[a-z][\w+.-]*:/i.test(decoded)) return;
      path = resolve(cwd, decoded);
    }
    if (/^[\\/]{2}/.test(path) || control.test(path)) return;
    return { url: pathToFileURL(path), path };
  } catch {
    return;
  }
}

function literal(text: string): string {
  return text.replace(/\p{Cc}/gu, " ").replace(/([!-/:-@[-`{-~])/g, "\\$1");
}

function isVscodeWsl(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
  return (
    platform === "linux" &&
    !!env.WSL_DISTRO_NAME &&
    !!(env.TERM_PROGRAM === "vscode" || env.VSCODE_INJECTION || env.VSCODE_IPC_HOOK_CLI)
  );
}

type Protocol = "kitty" | "iterm2" | "tmux-kitty";
export function imageProtocol(
  settings: ReturnType<ExtensionAPI["getSettings"]>["terminal"],
  socket: string | undefined,
  env = process.env,
  platform = process.platform,
  tty = process.stdout.isTTY,
): Protocol | undefined {
  if (
    !tty ||
    settings?.showImages === false ||
    settings?.images === false ||
    /^(none|0)$/i.test(env.PI_IMAGE_PROTOCOL ?? "")
  )
    return;
  if (env.TMUX) {
    if (
      !isVscodeWsl(env, platform) ||
      settings?.images === "iterm2" ||
      env.PI_IMAGE_PROTOCOL?.toLowerCase() === "iterm2"
    )
      return;
    if (!socket || env.TMUX.split(",")[0] !== socket) return;
    return "tmux-kitty";
  }
  return getCapabilities().images ?? undefined;
}

type ImageBytes = { bytes: Buffer; mimeType: string };
type Source = {
  id: number;
  destination: Destination;
  render?: (width: number) => readonly string[];
};
type Services = {
  protocol(): Protocol | undefined;
  width(): number;
  allows(dest: Destination): boolean;
  load(dest: Destination, signal: AbortSignal): Promise<ImageBytes | undefined>;
  redraw(): void;
};

function tmuxImage(data: string, dimensions: ImageDimensions, id: number, width: number): string[] {
  const cells = getCellDimensions();
  const scale = Math.min(
    1,
    (width * cells.widthPx) / dimensions.widthPx,
    (MAX_ROWS * cells.heightPx) / dimensions.heightPx,
  );
  const columns = Math.max(1, Math.ceil((dimensions.widthPx * scale) / cells.widthPx));
  const rows = Math.max(1, Math.ceil((dimensions.heightPx * scale) / cells.heightPx));
  const kitty = encodeKitty(data, { columns, rows, imageId: id, moveCursor: false });
  const terminator = "\x1b\\";
  const wrapped = kitty
    .slice(0, -terminator.length)
    .split(terminator)
    .map((chunk) => "\x1bPtmux;" + (chunk + terminator).replaceAll("\x1b", "\x1b\x1b") + terminator)
    .join("");
  return [wrapped, ...Array<string>(rows - 1).fill("")];
}

export function createMarkdownImages(cwd: string, services: Services) {
  const attempts = new Map<string, number>();
  const slots = new Map<number, Source>();
  const queue: Source[] = [];
  const abort = new AbortController();
  const prefix = "\x1b]8;;pi-image:" + randomUUID() + ":";
  const suffix = "\x07\u200b\x1b]8;;\x07";
  const marker = new RegExp(
    prefix.replaceAll("]", "\\]") + "(\\d+)" + suffix.replaceAll("]", "\\]"),
    "g",
  );
  let active = 0;
  let loaded = 0;
  let retained = 0;

  async function load(entry: Source, protocol: Protocol) {
    const raw = await services.load(entry.destination, abort.signal);
    if (!raw || abort.signal.aborted || raw.bytes.length > 5 * 1024 * 1024) return;
    let data = raw.bytes.toString("base64");
    let mime = raw.mimeType;
    let dimensions = getImageDimensions(data, mime);
    if (
      !dimensions ||
      dimensions.widthPx <= 0 ||
      dimensions.heightPx <= 0 ||
      dimensions.widthPx * dimensions.heightPx > 16 * 1024 * 1024
    )
      return;
    if (protocol !== "iterm2" && mime !== "image/png") {
      const png = await convertToPng(data, mime);
      if (!png || abort.signal.aborted) return;
      data = png.data;
      mime = png.mimeType;
      dimensions = getImageDimensions(data, mime);
      if (!dimensions) return;
    }
    if (retained + data.length > MAX_BASE64) return;
    retained += data.length;
    const id = allocateImageId();
    const size = dimensions;
    const native = new Image(
      data,
      mime,
      { fallbackColor: (x) => x },
      { imageId: id, maxHeightCells: MAX_ROWS },
      size,
    );
    let cached: { width: number; lines: readonly string[] } | undefined;
    entry.render = (available) => {
      const width = Math.max(1, Math.min(services.width(), available));
      if (cached?.width !== width)
        cached = {
          width,
          lines:
            protocol === "tmux-kitty" ? tmuxImage(data, size, id, width) : native.render(width),
        };
      return cached.lines;
    };
    services.redraw();
  }

  function pump() {
    const protocol = services.protocol();
    if (!protocol || abort.signal.aborted) return;
    while (active < MAX_ACTIVE && loaded + active < MAX_LOADED_IMAGES && queue.length) {
      const entry = queue.shift()!;
      active++;
      void load(entry, protocol)
        .catch(() => {})
        .finally(() => {
          if (entry.render) loaded++;
          else slots.delete(entry.id);
          active--;
          pump();
        });
    }
  }

  function transform(markdown: string): string {
    return replaceImages(markdown, (image) => {
      const dest = destination(image.href, cwd);
      const alt = literal(image.text);
      if (!dest) return alt || "Image";
      const href = dest.url.href;
      const link = `[${alt || literal(image.href)}](<${href}>)`;
      if (dest.url.protocol === "http:" || !services.protocol() || !services.allows(dest))
        return link;
      let id = attempts.get(href);
      if (id === undefined && loaded < MAX_LOADED_IMAGES && attempts.size < MAX_ATTEMPTS) {
        id = attempts.size;
        const entry = { id, destination: dest };
        attempts.set(href, id);
        slots.set(id, entry);
        queue.push(entry);
        pump();
      }
      if (id === undefined || !slots.has(id)) return link;
      return prefix + id + suffix + link;
    });
  }

  function render(lines: string[], width: number): string[] {
    if (!attempts.size || !lines.some((line) => line.includes(prefix))) return lines;
    const supported = services.protocol();
    let remainingBytes = MAX_BASE64;
    let placements = 0;
    return lines.flatMap((line) => {
      if (!line.includes(prefix)) return [line];
      const result: string[] = [];
      let start = 0;
      let text = "";
      for (const match of line.matchAll(marker)) {
        text += line.slice(start, match.index);
        start = match.index! + match[0].length;
        const rows =
          supported && placements < 8 ? slots.get(Number(match[1]))?.render?.(width) : undefined;
        if (!rows?.length) continue;
        const bytes = rows.reduce((total, row) => total + row.length, 0);
        if (remainingBytes < bytes) continue;
        remainingBytes -= bytes;
        placements++;
        if (stripTerminalSequences(text).trim()) result.push(text);
        result.push(...rows);
        text = "";
      }
      result.push(text + line.slice(start));
      return result;
    });
  }

  return {
    transform,
    render,
    dispose() {
      abort.abort();
      queue.length = 0;
      attempts.clear();
      slots.clear();
    },
  };
}

type AssistantText = { type: string; text?: string };

export function assistantImageSource(transform: (markdown: string) => string) {
  let content: readonly AssistantText[] | undefined;
  return {
    withContent(parts: readonly AssistantText[] | undefined, render: () => string[]): string[] {
      const previous = content;
      content = parts;
      try {
        return render();
      } finally {
        content = previous;
      }
    },
    transform(markdown: string): string {
      if (!content || !markdown.includes("![")) return markdown;
      const matches = new Set(
        content.flatMap((part) =>
          part.type === "text" && part.text?.trim() === markdown ? [part.text] : [],
        ),
      );
      if (matches.size !== 1) return markdown;
      return transform(matches.values().next().value!);
    },
  };
}

async function tmuxAllowsImages(
  pi: ExtensionAPI,
  socket: string | undefined,
  signal: AbortSignal,
): Promise<boolean> {
  const pane = process.env.TMUX_PANE;
  if (!socket || !pane || !/^%\d+$/.test(pane) || signal.aborted) return false;
  const result = await pi.exec(
    "tmux",
    ["-S", socket, "show-options", "-Apqv", "-t", pane, "allow-passthrough"],
    {
      timeout: 1000,
      signal,
    },
  );
  return result.code === 0 && /^(on|all)$/.test(result.stdout.trim());
}

export async function startMarkdownImages(pi: ExtensionAPI, ctx: ExtensionContext) {
  let socket: string | undefined;
  if (process.env.TMUX && isVscodeWsl(process.env, process.platform)) {
    const { resolveTmuxPaths } = await import("../pi-mux-bridge/shared.ts");
    const resolution = await resolveTmuxPaths(pi);
    if ("paths" in resolution) socket = resolution.paths.socketPath;
  }
  let redraw = () => {};
  const protocol = () => imageProtocol(pi.getSettings().terminal, socket);
  const cwd = ctx.sessionManager.getHeader()?.cwd ?? ctx.cwd;
  const root = process.env.PI_MARKDOWN_IMAGE_DIR;
  const origins = remoteImageOrigins(process.env.PI_MARKDOWN_IMAGE_ORIGINS);
  const images = createMarkdownImages(cwd, {
    protocol,
    width: () => pi.getSettings().terminal?.imageWidthCells ?? 60,
    allows: (dest) =>
      dest.path === undefined ? origins.has(dest.url.origin) : !!localImagePath(root, dest.path),
    async load(dest, signal) {
      const mode = protocol();
      if (!mode || (mode === "tmux-kitty" && !(await tmuxAllowsImages(pi, socket, signal)))) return;
      return dest.path === undefined
        ? fetchRemoteImage(dest.url.href, origins, signal)
        : readLocalImage(root, dest.path, signal);
    },
    redraw: () => redraw(),
  });
  ctx.ui.setWidget(WIDGET, (tui) => {
    redraw = () => tui.requestRender();
    return { render: () => [], invalidate() {} };
  });
  return {
    ...images,
    ...assistantImageSource(images.transform),
    dispose() {
      images.dispose();
      ctx.ui.setWidget(WIDGET, undefined);
    },
  };
}
