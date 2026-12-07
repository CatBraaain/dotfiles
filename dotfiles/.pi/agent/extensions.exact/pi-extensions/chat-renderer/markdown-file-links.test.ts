import assert from "node:assert/strict";
import { describe, it } from "bun:test";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { localMarkdownFileUri, normalizeMarkdownFileLinks } from "./markdown-file-links.ts";

const cwd = resolve(homedir(), "project");
const fileUri = (path: string) => pathToFileURL(resolve(cwd, path)).href;

describe("Markdown file links", () => {
  it("changes only the inline destination and preserves a line range, label and title", () => {
    const markdown = '[**source**](./src/main.ts#L10,2-L14,3 "Source")';
    assert.equal(
      normalizeMarkdownFileLinks(markdown, cwd),
      `[**source**](<${fileUri("src/main.ts")}#L10,2-L14,3> "Source")`,
    );
  });

  it("uses the selected session directory for relative links, including copied messages", () => {
    const markdown = "[source](../source.ts:14:2)";
    for (const session of [resolve(cwd, "one", "worktree"), resolve(cwd, "two", "worktree")]) {
      assert.equal(
        normalizeMarkdownFileLinks(markdown, session),
        `[source](<${pathToFileURL(resolve(session, "../source.ts")).href}#L14,2>)`,
      );
    }
  });

  it("normalizes an absolute destination without changing its label", () => {
    const path = resolve(cwd, "abs.md");
    assert.equal(
      normalizeMarkdownFileLinks(`[abs](<${path}#L9>)`, cwd),
      `[abs](<${pathToFileURL(path).href}#L9>)`,
    );
  });

  it("encodes spaces, escaped parentheses and percent-encoded path characters", () => {
    const markdown = String.raw`[left\] bracket](<has space.md>) [x](a\(1\)%23%20` + "文.md)";
    assert.equal(
      normalizeMarkdownFileLinks(markdown, cwd),
      `[left\\] bracket](<${fileUri("has space.md")}>) [x](<${fileUri("a(1)# 文.md")}>)`,
    );
  });

  it("converts references without changing a shared definition or an image that uses it", () => {
    const markdown = '[full][ref] [ref][] [ref] ![img][ref]\n\n[ref]: ./file.md#L2 "Title"';
    const uri = fileUri("file.md") + "#L2";
    assert.equal(
      normalizeMarkdownFileLinks(markdown, cwd),
      `[full](<${uri}> "Title") [ref](<${uri}> "Title") [ref](<${uri}> "Title") ![img][ref]\n\n[ref]: ./file.md#L2 "Title"`,
    );
  });

  it("preserves lists, task markers, quotes, tables and line endings", () => {
    const markdown = [
      "- [x] task [report](report.md)",
      "> [split",
      "> label](./report.md)",
      "",
      "| link |",
      "| --- |",
      "| [cell](./report.md) |",
      "",
      "[x]: should-not-replace-task.md",
    ].join("\r\n");
    const uri = fileUri("report.md");
    assert.equal(
      normalizeMarkdownFileLinks(markdown, cwd),
      markdown.replace(/\]\((?:\.\/)?report\.md\)/g, `](<${uri}>)`),
    );
  });

  it("preserves plain text, code (even when it repeats a real link), images, anchors and URI links", () => {
    const markdown = [
      "./a.md#L2 https://example.com/ file:///tmp/a.md",
      "<file:///tmp/a.md> [web](https://example.com) [file](file:///tmp/a.md#L2)",
      "[anchor](#L2) [remote](//example.com/path) [edit](vscode://file/p) ![a](a.png)",
      "`[same](./a.md)`",
      "",
      "```md",
      "[same](./a.md)",
      "```",
      "",
      String.raw`Escaped markup: \[same](./a.md)`,
      "",
      "[same](./a.md)",
    ].join("\n");
    assert.equal(
      normalizeMarkdownFileLinks(markdown, cwd),
      markdown.replace(/\[same\]\(\.\/a\.md\)$/, `[same](<${fileUri("a.md")}>)`),
    );
  });

  it("does not rewrite links that Pi displays as plain text inside math", () => {
    for (const text of [
      "Price is $5 (USD). See [budget](./budget.md).",
      String.raw`Use \[ to escape; see [docs](./docs.md)`,
    ]) {
      const markdown = `${text}\n\n[real](./real.md)`;
      assert.equal(
        normalizeMarkdownFileLinks(markdown, cwd),
        `${text}\n\n[real](<${fileUri("real.md")}>)`,
      );
    }
  });

  it("converts links after a closed math expression", () => {
    const markdown = "See $x^2$ and [source](./main.ts).";
    assert.equal(
      normalizeMarkdownFileLinks(markdown, cwd),
      `See $x^2$ and [source](<${fileUri("main.ts")}>).`,
    );
  });

  it("uses the same tab indentation as the Pi renderer", () => {
    const markdown = "\t[a](./a.md) and [b](./b.md)";
    assert.equal(
      normalizeMarkdownFileLinks(markdown, cwd),
      `\t[a](<${fileUri("a.md")}>) and [b](<${fileUri("b.md")}>)`,
    );
  });

  it("leaves incomplete Markdown unchanged", () => {
    const markdown = "[source](./main.ts";
    assert.equal(normalizeMarkdownFileLinks(markdown, cwd), markdown);
  });
});

describe("local file URIs", () => {
  it("uses Windows path rules for Windows links", () => {
    assert.equal(
      localMarkdownFileUri("../x%20y.ts#L5-L7", "D:\\projects\\fork", true),
      "file:///D:/projects/x%20y.ts#L5-L7",
    );
    assert.equal(
      localMarkdownFileUri("C:\\Project\\readme.md:10:3", "D:\\cwd", true),
      "file:///C:/Project/readme.md#L10,3",
    );
  });

  it("expands the local home directory without resolving it under the session cwd", () => {
    assert.equal(
      localMarkdownFileUri("~/note.md", cwd),
      pathToFileURL(resolve(homedir(), "note.md")).href,
    );
  });

  it("does not reinterpret network paths, malformed paths or URI schemes as files", () => {
    for (const href of [
      "//host/share",
      "\\\\host\\share",
      "%2F%2Fhost/path",
      "bad%00path",
      "bad%2",
      "https://host:443",
      "mailto:123",
      "file:///tmp/a",
      "C:relative",
    ]) {
      assert.equal(localMarkdownFileUri(href, cwd), undefined);
    }
    assert.equal(localMarkdownFileUri("//host/share", "D:\\cwd", true), undefined);
  });
});
