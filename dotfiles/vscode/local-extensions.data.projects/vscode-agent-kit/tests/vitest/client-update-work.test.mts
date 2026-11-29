import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ExtensionMessage, WebviewSession, WebviewState } from "../../src/webview/protocol";
import { webviewAppMarkup } from "../../src/webview/webview-html";
import { webviewStyles } from "../../src/webview/webview-styles";

type ChangedField =
  | "displayName"
  | "updatedAtMs"
  | "state"
  | "hasUnread"
  | "reloadPending"
  | "reloading"
  | "reloadedAt";
type RowLocation = "onscreen" | "offscreen" | "excluded" | "collapsed";
type ListMessage = Extract<ExtensionMessage, { type: "sessions" | "sessionsError" }>;
interface UpdateCase {
  field: ChangedField;
  workspaceCount: number;
  mode: "all" | "active";
  location: RowLocation;
}

const changedFields: ChangedField[] = [
  "displayName",
  "updatedAtMs",
  "state",
  "hasUnread",
  "reloadPending",
  "reloading",
  "reloadedAt",
];
const updateCases: UpdateCase[] = [
  ...[1, 10].flatMap((workspaceCount) =>
    changedFields.flatMap((field): UpdateCase[] => [
      { field, workspaceCount, mode: "all", location: "offscreen" },
      { field, workspaceCount, mode: "active", location: "offscreen" },
      { field, workspaceCount, mode: "all", location: "collapsed" },
    ]),
  ),
  ...[1, 10].flatMap((workspaceCount) =>
    (["displayName", "updatedAtMs", "reloadPending", "reloading", "reloadedAt"] as const).map(
      (field): UpdateCase => ({
        field,
        workspaceCount,
        mode: "active",
        location: "excluded",
      }),
    ),
  ),
  ...changedFields.map((field): UpdateCase => ({
    field,
    workspaceCount: 1,
    mode: "active",
    location: "onscreen",
  })),
];

function createState(workspaceCount: number): WebviewState {
  return {
    groups: Array.from({ length: workspaceCount }, (_, workspace) => ({
      cwd: `/workspace/${workspace}`,
      label: `workspace ${workspace}`,
      sessions: Array.from({ length: 1500 / workspaceCount }, (_, index) => ({
        sessionId: `session-${workspace}-${index}`,
        displayName: `Session ${workspace}-${index}`,
        updatedAtMs: Date.UTC(2026, 0, 1, 1, 0),
        isInactive: index % 5 !== 0,
        ...(index % 5 === 0 ? { state: "waiting-user" as const, hasUnread: false } : {}),
      })),
    })),
  };
}

function changeField(session: WebviewSession, field: ChangedField): void {
  switch (field) {
    case "displayName":
      session.displayName = "Changed session name";
      return;
    case "updatedAtMs":
      session.updatedAtMs = (session.updatedAtMs ?? 0) + 60 * 60_000;
      return;
    case "state":
      session.state = "running";
      return;
    case "hasUnread":
      session.hasUnread = true;
      return;
    case "reloadPending":
      session.reloadPending = true;
      return;
    case "reloading":
      session.reloading = true;
      return;
    case "reloadedAt":
      session.reloadedAt = Date.now();
  }
}

describe("single-row display work", () => {
  let browser: Browser;
  let page: Page;
  let clientSource: string;

  beforeAll(async () => {
    const artifactRoot = join(tmpdir(), "work", "vscode-agent-kit", "reduce-session-update-work");
    await mkdir(artifactRoot, { recursive: true });
    const outputDir = await mkdtemp(join(artifactRoot, "row-update-tests-"));
    const clientPath = resolve("src/webview/client.tsx");
    const source = await readFile(clientPath, "utf8");
    const anchor = "  const rowClass = [";
    expect(source.split(anchor)).toHaveLength(2);
    const instrumented =
      'import { flushSync as flushRowUpdate } from "react-dom";\n' +
      source
        .replace(anchor, "  globalThis.__rowBuilds.push(session.sessionId);\n" + anchor)
        .replace('"../guards"', JSON.stringify(resolve("src/guards")))
        .replace(
          '"./document-scrollbar"',
          JSON.stringify(resolve("src/webview/document-scrollbar")),
        )
        .replace(
          '"./ticket-dispatch-control"',
          JSON.stringify(resolve("src/webview/ticket-dispatch-control")),
        ) +
      '\nglobalThis.__receiveListMessage = (data) => flushRowUpdate(() => window.dispatchEvent(new MessageEvent("message", { data })));';
    const entryPath = join(outputDir, "client.tsx");
    await writeFile(entryPath, instrumented);
    await symlink(resolve("node_modules"), join(outputDir, "node_modules"), "dir");
    await promisify(execFile)("bun", [
      "build",
      entryPath,
      "--target=browser",
      "--minify",
      '--define=process.env.NODE_ENV="production"',
      `--outfile=${join(outputDir, "client.js")}`,
    ]);
    clientSource = await readFile(join(outputDir, "client.js"), "utf8");
    browser = await chromium.launch({ headless: true });
  });

  beforeEach(async () => {
    page = await browser.newPage({
      viewport: { width: 390, height: 800 },
      reducedMotion: "reduce",
      timezoneId: "UTC",
    });
    await page.clock.setFixedTime(new Date("2026-01-01T12:00:00Z"));
    await page.route("http://localhost/row-update", (route) =>
      route.fulfill({ contentType: "text/html", body: webviewAppMarkup }),
    );
    await page.goto("http://localhost/row-update");
    await page.addStyleTag({ content: webviewStyles });
    await page.evaluate(() => {
      Object.assign(window, { __rowBuilds: [], acquireVsCodeApi: () => ({ postMessage() {} }) });
    });
    await page.addScriptTag({ type: "module", content: clientSource });
    await page.waitForFunction(
      () => typeof Reflect.get(window, "__receiveListMessage") === "function",
    );
  });

  afterEach(async () => {
    await page?.close();
  });

  afterAll(async () => {
    await browser?.close();
  });

  async function receive(state: WebviewState): Promise<string[]> {
    return receiveListMessage({ type: "sessions", state });
  }

  async function receiveListMessage(message: ListMessage): Promise<string[]> {
    return page.evaluate((message) => {
      Reflect.set(window, "__rowBuilds", []);
      const send = Reflect.get(window, "__receiveListMessage") as (message: ListMessage) => void;
      send(message);
      return Reflect.get(window, "__rowBuilds") as string[];
    }, message);
  }

  it("exposes reload in the row description and retains it on list error", async () => {
    const initial = createState(1);
    const group = initial.groups[0];
    group.sessions = group.sessions.slice(0, 6);
    const session = group.sessions[0];
    session.state = "running";
    session.publishDelayed = true;
    session.reloadPending = true;
    await receive(initial);
    const button = page.getByRole("button", { name: session.displayName, exact: true });
    const mark = button.locator(".session-reload-mark");
    const cdp = await page.context().newCDPSession(page);
    const { nodes } = await cdp.send("Accessibility.getFullAXTree");
    const row = nodes.find(
      (node) => node.role?.value === "button" && node.name?.value === session.displayName,
    );

    expect(row?.description?.value).toMatch(/State update delayed\s+Reload pending/);
    expect(await button.locator(".session-status > svg").count()).toBe(1);
    expect(await button.locator(".session-delay-dot").count()).toBe(1);
    expect(await mark.count()).toBe(1);
    expect(await mark.locator("svg").getAttribute("focusable")).toBe("false");

    expect(await receiveListMessage({ type: "sessionsError" })).toEqual([]);
    expect(await mark.count()).toBe(1);
    expect(await button.getAttribute("title")).toContain("Reload pending");
  });

  it("exposes reloading in the row description and retains it on list error", async () => {
    const initial = createState(1);
    const group = initial.groups[0];
    group.sessions = group.sessions.slice(0, 6);
    const session = group.sessions[0];
    session.reloading = true;
    await receive(initial);
    const button = page.getByRole("button", { name: session.displayName, exact: true });
    const status = button.locator(".session-status");
    const cdp = await page.context().newCDPSession(page);
    const { nodes } = await cdp.send("Accessibility.getFullAXTree");
    const row = nodes.find(
      (node) => node.role?.value === "button" && node.name?.value === session.displayName,
    );

    expect(row?.description?.value).toMatch(/^Session 0-0\s+session-0-0\s+Reloading$/);
    expect(await status.getAttribute("data-reloading")).toBe("true");
    expect(await status.getAttribute("data-state")).toBeNull();
    expect(await status.locator(":scope > svg").count()).toBe(0);
    expect(await status.locator(".session-reload-mark > svg").count()).toBe(1);

    expect(await receiveListMessage({ type: "sessionsError" })).toEqual([]);
    expect(await status.getAttribute("data-reloading")).toBe("true");
    expect(await button.getAttribute("title")).toContain("Reloading");
  });

  it("updates only the timestamp at the latest timestamp's minute boundary", async () => {
    const nowMs = Date.UTC(2026, 0, 1, 12);
    await page.clock.install({ time: nowMs - 1_000 });
    await page.clock.pauseAt(nowMs);
    const initial = createState(1);
    const group = initial.groups[0];
    group.sessions = group.sessions.slice(0, 1);
    const session = group.sessions[0];
    session.updatedAtMs = nowMs;
    await receive(initial);

    const timestamp = page.locator(".session-timestamp");
    expect(await timestamp.textContent()).toBe("now");
    await page.clock.fastForward(30_000);
    session.updatedAtMs = nowMs + 30_000;
    expect(await receive(initial)).toEqual([session.sessionId]);
    await page.evaluate(() => Reflect.set(window, "__rowBuilds", []));

    await page.clock.fastForward(30_000);
    expect(await timestamp.textContent()).toBe("now");
    await page.clock.fastForward(30_000);
    await expect.poll(() => timestamp.textContent()).toBe("1m");
    expect(await page.evaluate(() => Reflect.get(window, "__rowBuilds"))).toEqual([]);
  });

  it.each(updateCases)(
    "$field / $workspaceCount workspace / $mode / $location builds only the changed display content",
    async ({ field, workspaceCount, mode, location }) => {
      const initial = createState(workspaceCount);
      const initialBuilds = await receive(initial);
      const initialSessionIds = initial.groups.flatMap((group) =>
        group.sessions.filter((session) => !session.isInactive).map((session) => session.sessionId),
      );
      expect(new Set(initialBuilds)).toEqual(new Set(initialSessionIds));
      if (mode === "all") {
        await page.evaluate(() =>
          document
            .querySelectorAll<HTMLButtonElement>("[data-mode-toggle]")
            .forEach((button) => button.click()),
        );
        await page.waitForFunction(() => document.querySelectorAll(".session-row").length === 1500);
      }
      const group = initial.groups[0];
      const targetIndex =
        location === "excluded" ? 1 : location === "onscreen" ? 0 : group.sessions.length - 5;
      const sessionId = group.sessions[targetIndex].sessionId;
      if (location === "collapsed") {
        await page.locator(`[data-toggle-group="${group.cwd}"]`).first().click();
        await expect
          .poll(() => page.locator(".session-row").count())
          .toBe(1500 - group.sessions.length);
      }
      const target = page.locator(`[data-session="${sessionId}"]`);
      const isDisplayed = location === "onscreen" || location === "offscreen";
      if (location === "offscreen") {
        await page.evaluate(() => window.scrollTo(0, 0));
        expect((await target.boundingBox())?.y).toBeGreaterThan(800);
      }
      if (!isDisplayed) expect(await target.count()).toBe(0);
      const oldTimestamp = isDisplayed
        ? await target.locator(".. >> .session-timestamp").textContent()
        : null;
      const updated = structuredClone(initial);
      const changed = updated.groups[0].sessions[targetIndex];
      changeField(changed, field);
      const builtSessionIds = await receive(updated);
      expect(builtSessionIds).toEqual(isDisplayed ? [sessionId] : []);
      const reloadIndicator = {
        reloadPending: { selector: ".session-reload-mark", hint: "Reload pending" },
        reloading: {
          selector: ".session-status[data-reloading='true'] .session-reload-mark > svg",
          hint: "Reloading",
        },
        reloadedAt: {
          selector: ".session-status[data-reloaded='true'] .session-reload-mark > svg",
          hint: "Reloaded",
        },
      } as const;
      if (field in reloadIndicator) {
        const { selector: indicator, hint } =
          reloadIndicator[field as keyof typeof reloadIndicator];
        if (isDisplayed) {
          expect(await target.locator(indicator).count()).toBe(1);
          expect(await target.getAttribute("title")).toContain(hint);
        }
        expect(await receive(initial)).toEqual(isDisplayed ? [sessionId] : []);
        if (isDisplayed) {
          expect(await target.locator(indicator).count()).toBe(0);
          expect(await target.getAttribute("title")).not.toContain(hint);
        }
        return;
      }
      if (!isDisplayed) return;
      if (field === "displayName")
        expect(await target.textContent()).toContain(changed.displayName);
      if (field === "updatedAtMs") {
        expect(await target.locator(".. >> .session-timestamp").textContent()).not.toBe(
          oldTimestamp,
        );
      }
      if (field === "state")
        expect(await target.locator(".session-status").getAttribute("data-state")).toBe("running");
      if (field === "hasUnread") expect(await target.getAttribute("title")).toContain("Unread");
    },
  );
});
