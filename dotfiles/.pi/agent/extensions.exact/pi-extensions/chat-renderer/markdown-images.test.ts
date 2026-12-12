import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, it } from "bun:test";
import { AssistantMessageComponent, type Theme } from "@earendil-works/pi-coding-agent";
import {
  Markdown,
  type MarkdownTheme,
  setCapabilities,
  getCapabilities,
  stripTerminalSequences,
} from "@earendil-works/pi-tui";
import { assistantImageSource, createMarkdownImages, imageProtocol } from "./markdown-images.ts";
import { installMessageStamps } from "./message-stamps.ts";

const cwd = resolve("image-fixture");
const theme = new Proxy(
  {},
  {
    get: (_, key) =>
      key === "highlightCode" || key === "codeBlockIndent" ? undefined : (s: string) => s,
  },
) as MarkdownTheme;
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMB/ZeBVwAAAABJRU5ErkJggg==",
  "base64",
);
type Services = Parameters<typeof createMarkdownImages>[1];

function fixture(overrides: Partial<Services> = {}) {
  const loads: string[] = [];
  const ready = Promise.withResolvers<void>();
  const images = createMarkdownImages(cwd, {
    protocol: () => "kitty",
    width: () => 48,
    allows: () => true,
    async load(dest) {
      loads.push(dest.path ?? dest.url.href);
      return { bytes: png, mimeType: "image/png" };
    },
    redraw: ready.resolve,
    ...overrides,
  });
  const component = (source: string) =>
    new Markdown(source, 1, 0, theme, undefined, {
      transform: (text) => images.transform(text),
    });
  return { images, component, loads, ready: ready.promise };
}

describe("assistant Markdown images", () => {
  let savedCapabilities: ReturnType<typeof getCapabilities>;
  beforeEach(() => {
    savedCapabilities = getCapabilities();
    setCapabilities({ ...savedCapabilities, images: "kitty", hyperlinks: true });
  });
  afterEach(() => setCapabilities(savedCapabilities));

  it("places pixels between the previous text and the source link without a second request on resize", async () => {
    const { images, component, loads, ready } = fixture();
    const url = "https://example.org/diagram.png";
    const body = component(`before ![Diagram](${url}) after`);
    assert.equal(
      images.render([...body.render(80)], 80).some((l) => l.includes("\x1b_G")),
      false,
    );
    await ready;
    for (const width of [80, 26, 12, 80]) {
      const lines = images.render([...body.render(width)], width);
      const at = lines.findIndex((l) => l.includes("\x1b_G"));
      assert.ok(at > 0);
      assert.ok(lines.slice(0, at).some((l) => l.includes("before")));
      assert.ok(lines[at]!.includes("C=1"));
      assert.ok(lines[at]!.includes(png.toString("base64")));
      const rows = Number(/r=(\d+)[,;]/.exec(lines[at]!)?.[1]);
      assert.ok(rows >= 1);
      assert.ok(lines.slice(at + 1, at + rows).every((l) => l === ""));
      assert.ok(lines[at + rows]!.includes(url));
      assert.ok(
        lines
          .slice(at + rows)
          .map(stripTerminalSequences)
          .join("")
          .includes("after"),
      );
      assert.ok(!lines.join("").includes("pi-image:"));
    }
    assert.deepEqual(loads, [url]);
    images.dispose();
  });

  it("uses parser-recognized image positions, not identical text in examples or ordinary links", () => {
    const { images, loads } = fixture();
    const example = "![diagram](x.png)";
    const excluded = [
      "`" + example + "`",
      "\\" + example,
      "[diagram](x.png)",
      "```md\n" + example + "\n```",
    ].join("\n\n");
    assert.equal(images.transform(excluded), excluded);
    assert.deepEqual(loads, []);
    assert.ok(images.transform(excluded + "\n\n" + example).startsWith(excluded));
    assert.deepEqual(loads, [resolve(cwd, "x.png")]);
    const ref = images.transform("![diagram][]\n\n[diagram]: <other image.png>");
    assert.ok(ref.includes(pathToFileURL(resolve(cwd, "other image.png")).href));
    assert.deepEqual(loads, [resolve(cwd, "x.png"), resolve(cwd, "other image.png")]);
    images.dispose();
  });

  it("uses the original text before Pi trims a leading indented code block", () => {
    const { images, loads } = fixture();
    const scope = assistantImageSource(images.transform);
    const restore = installMessageStamps({ fg: (_: string, line: string) => line } as Theme, {
      ...scope,
      render: images.render,
    });
    type Message = NonNullable<ConstructorParameters<typeof AssistantMessageComponent>[0]>;
    function render(text: string) {
      const message = {
        role: "assistant",
        content: [{ type: "text", text }],
        timestamp: 0,
        stopReason: "stop",
      } as Message;
      const view = new AssistantMessageComponent(message, false, theme, "", 1, [
        (markdown) => scope.transform(markdown),
      ]);
      return view.render(100).join("\n");
    }
    try {
      const image = "![Diagram](https://example.org/img.png)";
      const example = stripTerminalSequences(render("    " + image));
      assert.ok(example.includes(image));
      assert.deepEqual(loads, []);
      render(image);
      assert.deepEqual(loads, ["https://example.org/img.png"]);
    } finally {
      restore();
      images.dispose();
    }
  });

  it("leaves unconfigured sources as links without using any image slots", () => {
    const { images, loads } = fixture({
      allows: (dest) => dest.url.hostname === "allowed.example",
    });
    for (let i = 0; i < 40; i++) {
      const fallback = images.transform(`![example](https://other.example/${i})`);
      assert.ok(fallback.includes("https://other.example/"));
    }
    assert.deepEqual(loads, []);
    images.transform("![allowed](https://allowed.example/img.png)");
    assert.deepEqual(loads, ["https://allowed.example/img.png"]);
    images.dispose();
  });

  it("releases failed image slots without retrying failed sources on redraw", async () => {
    const attempts: string[] = [];
    const { images, component, ready } = fixture({
      async load(dest) {
        attempts.push(dest.url.pathname);
        return dest.url.pathname === "/ok.png" ? { bytes: png, mimeType: "image/png" } : undefined;
      },
    });
    const missing = Array.from(
      { length: 40 },
      (_, i) => `![Missing](https://example.org/missing-${i}.png)`,
    );
    const body = component([...missing, "![Ready](https://example.org/ok.png)"].join("\n\n"));
    body.render(100);
    await ready;
    const lines = images.render([...body.render(100)], 100);
    assert.equal(lines.filter((line) => line.includes("\x1b_G")).length, 1);
    images.render([...body.render(70)], 70);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(attempts.length, 41);
    assert.equal(attempts.at(-1), "/ok.png");
    assert.ok(!lines.join("").includes("pi-image:"));
    images.dispose();
  });

  it("leaves a link on unsupported terminals and on read failure, including empty alt text", () => {
    const url = "https://example.org/pic.png";
    const unsupported = fixture({ protocol: () => undefined });
    const source = `![](${url})`;
    const lines = unsupported.component(source).render(80);
    assert.ok(lines.join("").includes(url));
    assert.deepEqual(unsupported.loads, []);
    const failed = fixture({
      async load() {
        throw Error("not permitted");
      },
    });
    const shown = failed.images.render(
      [...failed.component("![Diagram](missing.png)").render(300)],
      300,
    );
    assert.ok(shown.join("").includes("Diagram"));
    assert.ok(shown.join("").includes(pathToFileURL(resolve(cwd, "missing.png")).href));
    assert.ok(!shown.join("").includes("pi-image:"));
    failed.images.dispose();
  });

  it("does not turn control characters, network paths, credentials or active schemes into links or reads", () => {
    const { images, loads } = fixture();
    for (const target of [
      "javascript:alert(1)",
      "data:image/png,abc",
      "//server/file",
      "\\\\server/share",
      "file://server/x",
      "https://user:pass@example.org/x",
      "a%1b.png",
      "%2f%2fserver/x",
      "a\x07b.png",
    ]) {
      const markup = images.transform("![label](<" + target + ">)");
      assert.equal(markup, "label", target);
    }
    const raw = images.transform("![bad\x07label](http://example.org/ok.png)");
    assert.ok(!raw.includes("\x07"));
    const http = images.transform("![label](http://example.org/x)");
    assert.ok(http.includes("http://example.org/x"));
    assert.deepEqual(loads, []);
    images.dispose();
  });

  it("leaves a link inside tmux even when the terminal protocol is forced", () => {
    const env = { TMUX: "/custom/socket,42,0", PI_IMAGE_PROTOCOL: "kitty" };
    const { images, loads } = fixture({
      protocol: () => imageProtocol({ images: "kitty" }, env, true),
    });
    const markup = images.transform("![Diagram](https://example.org/pic.png)");
    assert.ok(markup.includes("https://example.org/pic.png"));
    assert.ok(!markup.includes("pi-image:"));
    assert.deepEqual(loads, []);
    images.dispose();
  });

  it("follows the terminal protocol outside tmux", () => {
    for (const protocol of ["kitty", "iterm2", null] as const) {
      setCapabilities({ ...getCapabilities(), images: protocol });
      assert.equal(imageProtocol({}, {}, true), protocol ?? undefined);
    }
  });

  it("disables images outside tmux when settings or the terminal say so", () => {
    assert.equal(imageProtocol({ showImages: false }, {}, true), undefined);
    assert.equal(imageProtocol({ images: false }, {}, true), undefined);
    assert.equal(imageProtocol({}, { PI_IMAGE_PROTOCOL: "none" }, true), undefined);
    assert.equal(imageProtocol({}, {}, false), undefined);
  });

  it("limits active transfers, aborts them on dispose and does not start queued requests afterwards", async () => {
    const pending = Promise.withResolvers<undefined>();
    const signals: AbortSignal[] = [];
    const { images } = fixture({
      load: async (_, signal) => {
        signals.push(signal);
        return pending.promise;
      },
    });
    images.transform(
      Array.from({ length: 100 }, (_, i) => `![alt](https://example.org/${i})`).join(" "),
    );
    assert.equal(signals.length, 2);
    images.dispose();
    assert.ok(signals.every((signal) => signal.aborted));
    pending.resolve(undefined);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(signals.length, 2);
  });
});
