import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type Browser, type Locator, type Page } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ExtensionMessage, WebviewState } from "../../src/webview/protocol";
import { webviewAppMarkup } from "../../src/webview/webview-html";
import { webviewStyles } from "../../src/webview/webview-styles";

const sessionId = "session-1";
const state: WebviewState = {
  groups: [
    {
      cwd: "/workspace/atlas",
      label: "atlas",
      sessions: [
        { sessionId, displayName: "Atlas current", updatedAtMs: null, isInactive: false },
        {
          sessionId: "inactive-1",
          displayName: "Atlas inactive",
          updatedAtMs: null,
          isInactive: true,
        },
      ],
    },
    { cwd: "/workspace/empty", label: "empty", sessions: [] },
  ],
  displayedSessionId: sessionId,
};

function animationCount(locator: Locator): Promise<number> {
  return locator.evaluate((element) => element.getAnimations().length);
}

function pauseSlideAt(locator: Locator, timeMs: number): Promise<number> {
  return locator.evaluate(async (element, timeMs) => {
    const slide = element.getAnimations()[0];
    slide.pause();
    await slide.ready;
    slide.currentTime = timeMs;
    return element.getBoundingClientRect().top;
  }, timeMs);
}

describe("session list loading in the mounted client", () => {
  let browser: Browser;
  let page: Page;
  let clientSource: string;

  beforeAll(async () => {
    clientSource = await readFile(join(process.cwd(), "dist-webview/webview/client.js"), "utf8");
    browser = await chromium.launch({ headless: true });
  });

  beforeEach(async ({ task }) => {
    page = await browser.newPage();
    if (["connection", "two-second", "three-second"].some((part) => task.name.includes(part))) {
      await page.clock.install({ time: 0 });
      await page.clock.pauseAt(1000);
    }
    await page.route("http://localhost/client", (route) =>
      route.fulfill({ contentType: "text/html", body: webviewAppMarkup }),
    );
    await page.goto("http://localhost/client");
    await page.addStyleTag({ content: webviewStyles });
    await page.evaluate(() => {
      const requests: unknown[] = [];
      Object.assign(window, {
        __requests: requests,
        acquireVsCodeApi: () => ({ postMessage: (request: unknown) => requests.push(request) }),
      });
    });
    await page.addScriptTag({ type: "module", content: clientSource });
    await page.waitForFunction(() => {
      const requests = Reflect.get(window, "__requests") as { type: string }[];
      return requests.some((request) => request.type === "ready");
    });
  });

  afterEach(async () => {
    await page?.close();
  });

  afterAll(async () => {
    await browser?.close();
  });

  async function receive(message: ExtensionMessage): Promise<void> {
    await page.evaluate(
      (message) => window.dispatchEvent(new MessageEvent("message", { data: message })),
      message,
    );
  }

  it("groups visible team rows with a left guide and no title, preserving row actions", async () => {
    await page.addStyleTag({ content: ":root { --vscode-descriptionForeground: gray; }" });
    const [active, saved] = state.groups[0].sessions;
    const sessions = [
      { ...active, sessionId: "solo", displayName: "Independent" },
      { ...active, groupId: "team-a" },
      { ...saved, groupId: "team-a" },
      { ...saved, sessionId: "saved", displayName: "Saved notes", groupId: "team-b" },
    ];
    await receive({
      type: "sessions",
      state: { ...state, groups: [{ ...state.groups[0], sessions }] },
    });
    const labels = page.locator(".session-name");
    const teams = page.getByRole("group");
    const firstTeam = page.getByRole("group", { name: "Team team-a" });
    await expect.poll(() => labels.allTextContents()).toEqual(["Independent", "Atlas current"]);
    expect(await teams.count()).toBe(1);
    expect(await firstTeam.innerText()).not.toContain("team-a");
    expect(
      await page
        .locator('[data-row-session="solo"]')
        .evaluate((el) => el.closest('[role="group"]') !== null),
    ).toBe(false);
    await page.getByRole("button", { name: "Show all sessions" }).click();
    await expect.poll(() => teams.count()).toBe(2);
    expect(await labels.allTextContents()).toEqual([
      "Independent",
      "Atlas current",
      "Atlas inactive",
      "Saved notes",
    ]);
    expect(
      await firstTeam.locator(":scope > .session-row .session-name").allTextContents(),
    ).toEqual(["Atlas current", "Atlas inactive"]);
    expect(
      await page
        .getByRole("group", { name: "Team team-b" })
        .locator(".session-name")
        .allTextContents(),
    ).toEqual(["Saved notes"]);
    expect(await teams.getByRole("heading").count()).toBe(0);
    expect(
      await teams.evaluateAll((elements) =>
        elements.map((el) => getComputedStyle(el, "::before").borderLeftWidth),
      ),
    ).toEqual(["2px", "2px"]);
    for (const column of [".session-status", ".session-name"]) {
      const positions = await page
        .locator(column)
        .evaluateAll((elements) => elements.map((el) => el.getBoundingClientRect().left));
      expect(new Set(positions).size).toBe(1);
    }
    expect(
      await teams.last().evaluate((el) => parseFloat(getComputedStyle(el).marginTop)),
    ).toBeGreaterThan(0);
    expect(await page.locator(".selected .session-name").textContent()).toBe("Atlas current");
    await page.locator('[data-session="saved"]').click();
    expect(
      await page.evaluate(() => (Reflect.get(window, "__requests") as unknown[]).at(-1)),
    ).toEqual({ type: "openSession", sessionId: "saved" });
    await page.locator('[data-session="saved"]').press("Shift+F10");
    expect(await page.getByRole("menuitem").allTextContents()).toEqual([
      "Activate",
      "Copy Session ID",
    ]);
    await page.keyboard.press("Escape");
    await page.locator(".group-toggle").click();
    expect(await labels.count()).toBe(0);
  });

  it("keeps the dispatch settings disabled until their matching refresh arrives", async () => {
    const ready = {
      state: "ready" as const,
      running: false,
      settings: { max: 5, include: [], exclude: [], statuses: ["open" as const] },
      projects: [],
    };
    await receive({ type: "ticketDispatch", state: ready });
    const start = page.getByRole("button", { name: "Start Ticket Dispatch", exact: true });
    await start.click({ button: "right" });
    const request = await page.evaluate(() =>
      (Reflect.get(window, "__requests") as { type: string; requestId: string }[]).find(
        (request) => request.type === "refreshTicketDispatch",
      ),
    );
    expect(request?.requestId).toBeTruthy();
    const slider = page.getByRole("slider", { name: "Concurrent tickets" });
    expect(await slider.isDisabled()).toBe(true);

    await receive({ type: "ticketDispatch", state: ready });
    await receive({ type: "ticketDispatch", requestId: "previous-request", state: ready });
    expect(await slider.isDisabled()).toBe(true);

    await receive({
      type: "ticketDispatch",
      requestId: request?.requestId,
      state: { ...ready, settings: { ...ready.settings, max: 9 } },
    });
    await expect.poll(() => slider.isEnabled()).toBe(true);
    expect(await slider.inputValue()).toBe("9");
  });

  async function expectLoading(): Promise<void> {
    await expect.poll(() => page.locator("#sessions").textContent()).toBe("Loading sessions…");
    expect(await page.locator("#sessions").textContent()).not.toContain("No sessions yet");
  }

  async function expectLoaded(errorMessage = ""): Promise<void> {
    await expect.poll(() => page.locator(".session-row").count()).toBe(1);
    await expect.poll(() => page.locator("#status").textContent()).toBe(errorMessage);
    await expect.poll(() => page.locator("#connection-status").textContent()).toBe("");
  }

  async function failWorkspaceAddition(): Promise<void> {
    await page.locator('[data-action="toggleWorkspaceForm"]').click();
    await page.locator("#workspace-path").fill("/missing/workspace");
    await page.locator("#workspace-path").press("Enter");
    const request = await page.evaluate(() =>
      (Reflect.get(window, "__requests") as unknown[]).at(-1),
    );
    expect(request).toEqual({ type: "addWorkspace", path: "/missing/workspace" });
    await receive({ type: "error", message: "Invalid workspace path" });
    await expect
      .poll(() => page.locator("#status").textContent())
      .toContain("Invalid workspace path");
    expect(await page.locator("#status").getAttribute("class")).toBe("error");
  }

  async function newSessionRequests(): Promise<{ cwd: string; requestId: string }[]> {
    return page.evaluate(() =>
      (
        Reflect.get(window, "__requests") as { type: string; cwd: string; requestId: string }[]
      ).filter((request) => request.type === "newSession"),
    );
  }

  async function sessionActivationRequests(): Promise<
    { type: string; sessionId: string; requestId: string }[]
  > {
    return page.evaluate(() =>
      (
        Reflect.get(window, "__requests") as {
          type: string;
          sessionId: string;
          requestId: string;
        }[]
      ).filter(
        (request) => request.type === "deactivateSession" || request.type === "activateSession",
      ),
    );
  }

  async function connectionRequest(): Promise<string> {
    return page.evaluate(() => {
      const requests = Reflect.get(window, "__requests") as { type: string; requestId: string }[];
      return requests.filter((request) => request.type === "ready").at(-1)!.requestId;
    });
  }

  it("routes session menu items to the clicked row without selecting it", async () => {
    const [current, inactive] = state.groups[0].sessions;
    const temporary = {
      sessionId: "temporary-1",
      displayName: "Temporary",
      updatedAtMs: null,
      isInactive: true,
      isLive: true,
    };
    await receive({
      type: "sessions",
      state: {
        ...state,
        groups: [
          { ...state.groups[0], sessions: [{ ...current, isLive: true }, inactive, temporary] },
        ],
      },
    });
    await page.locator('[data-mode-toggle="/workspace/atlas"]').click();
    const menu = page.getByRole("menu", { name: "Session actions" });
    const items = menu.getByRole("menuitem");
    const openMenu = async (id: string, labels: string[]) => {
      await page.locator(`[data-row-session="${id}"]`).click({ button: "right" });
      await expect.poll(() => items.allTextContents()).toEqual(labels);
    };

    await openMenu(temporary.sessionId, ["Reload Pi Session", "Activate", "Copy Session ID"]);
    await menu.getByRole("menuitem", { name: "Reload Pi Session" }).click();
    await expect.poll(() => menu.isVisible()).toBe(false);
    expect(await page.locator(".session-row.selected").getAttribute("data-row-session")).toBe(
      sessionId,
    );

    await openMenu("inactive-1", ["Activate", "Copy Session ID"]);
    await menu.getByRole("menuitem", { name: "Copy Session ID" }).click();
    await openMenu("inactive-1", ["Activate", "Copy Session ID"]);
    await menu.getByRole("menuitem", { name: "Activate" }).click();
    await openMenu(sessionId, ["Reload Pi Session", "Deactivate", "Copy Session ID"]);
    await menu.getByRole("menuitem", { name: "Deactivate", exact: true }).click();

    const requests = await page.evaluate(() => {
      const requests = Reflect.get(window, "__requests") as { type: string; sessionId?: string }[];
      return requests
        .filter((request) => request.sessionId !== undefined)
        .map(({ type, sessionId }) => ({ type, sessionId }));
    });
    expect(requests).toEqual([
      { type: "reloadSession", sessionId: temporary.sessionId },
      { type: "copySessionId", sessionId: "inactive-1" },
      { type: "activateSession", sessionId: "inactive-1" },
      { type: "deactivateSession", sessionId },
    ]);
  });

  it("animates only the reload badge beside the retained bell and respects reduced motion", async () => {
    await page.setViewportSize({ width: 320, height: 600 });
    await page.addStyleTag({
      content:
        ":root { --vscode-descriptionForeground: rgb(1, 2, 3); --vscode-editorWarning-foreground: rgb(7, 8, 9); }",
    });
    await receiveCurrentSession({ state: "waiting-user", hasUnread: true, reloadPending: true });
    await expectLoaded();
    const row = page.locator(`[data-row-session="${sessionId}"]`);
    const slot = row.locator(".session-status");
    const bell = slot.locator(":scope > svg");
    const badge = slot.locator(".session-reload-mark");
    const title = row.locator(".session-button");
    const name = row.locator(".session-name");
    const layout = () => Promise.all([slot, bell, badge, name].map((item) => item.boundingBox()));
    const bellMarkup = await bell.innerHTML();
    const pendingLayout = await layout();

    await receiveCurrentSession({ reloading: true });
    await expect
      .poll(() => title.getAttribute("title"))
      .toBe(`Atlas current\n${sessionId}\nReloading`);
    expect(await slot.getAttribute("data-unread")).toBe("false");
    expect(await layout()).toEqual(pendingLayout);
    expect(await bell.innerHTML()).toBe(bellMarkup);
    expect(
      await bell.evaluate((svg) => [
        getComputedStyle(svg).color,
        getComputedStyle(svg).animationName,
      ]),
    ).toEqual(["rgb(7, 8, 9)", "none"]);
    const spinner = badge.locator("svg");
    expect(await spinner.locator("path").getAttribute("d")).toBe("M21 12a9 9 0 1 1-6.219-8.56");
    const animation = await spinner.evaluate((svg) => {
      const style = getComputedStyle(svg);
      return {
        name: style.animationName,
        duration: style.animationDuration,
        timing: style.animationTimingFunction,
        color: style.color,
      };
    });
    expect(animation).toEqual({
      name: "session-spin",
      duration: "1s",
      timing: "linear",
      color: "rgb(1, 2, 3)",
    });

    await page.emulateMedia({ reducedMotion: "reduce" });
    expect(await spinner.evaluate((svg) => getComputedStyle(svg).animationName)).toBe("none");

    await receiveCurrentSession({ state: "waiting-approval", reloadedAt: 100 });
    await expect.poll(() => title.getAttribute("title")).toContain("Waiting for approval");
    expect(await slot.getAttribute("data-reloading")).toBeNull();
    expect(await slot.locator(":scope > svg path").first().getAttribute("d")).toBe("M9 4v16");
    expect(await badge.boundingBox()).toEqual(pendingLayout[2]);
    expect(await badge.locator("path").getAttribute("d")).toBe("m5 12 4 4L19 6");
  });

  it("moves the four compacting arrows back and forth without fading", async () => {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await receiveCurrentSession({ state: "compacting" });
    const arrows = page.locator(`[data-row-session="${sessionId}"] .session-status > svg path`);
    await expect.poll(() => arrows.count()).toBe(4);
    const positions = await arrows.evaluateAll((paths) =>
      paths.map((path) => {
        const animation = path.getAnimations()[0];
        animation.pause();
        const duration = Number(animation.effect!.getTiming().duration);
        return [0, 1, 2].map((step) => {
          animation.currentTime = duration * step;
          const style = getComputedStyle(path);
          return { offset: new DOMMatrix(style.transform).e, opacity: style.opacity };
        });
      }),
    );
    for (const [outer, inner, nextOuter] of positions) {
      expect(inner.offset).toBeGreaterThan(outer.offset);
      expect(nextOuter).toEqual(outer);
      expect([outer.opacity, inner.opacity, nextOuter.opacity]).toEqual(["1", "1", "1"]);
    }
    await page.emulateMedia({ reducedMotion: "reduce" });
    expect(
      await arrows.evaluateAll((paths) => paths.every((path) => !path.getAnimations().length)),
    ).toBe(true);
  });

  it("rotates the waiting-send spinner like the running spinner, in the description color", async () => {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.addStyleTag({
      content:
        ":root { --vscode-descriptionForeground: rgb(128, 128, 128); --vscode-testing-iconPassed: rgb(0, 128, 0); }",
    });
    await receiveCurrentSession({ state: "running" });
    const slot = page.locator(`[data-row-session="${sessionId}"] .session-status`);
    const icon = slot.locator(":scope > svg");
    await expect.poll(() => slot.getAttribute("data-state")).toBe("running");
    const runningGlyph = await icon.innerHTML();
    const spin = () =>
      icon.evaluate((svg) => {
        const style = getComputedStyle(svg);
        return [style.animationName, style.animationDuration, style.animationTimingFunction];
      });
    const runningSpin = await spin();
    expect(runningSpin).toEqual(["session-spin", "1s", "linear"]);

    await receiveCurrentSession({ state: "waiting-send" });
    await expect.poll(() => slot.getAttribute("data-state")).toBe("waiting-send");
    expect(await icon.innerHTML()).toBe(runningGlyph);
    expect(await spin()).toEqual(runningSpin);
    expect(await icon.evaluate((svg) => getComputedStyle(svg).color)).toBe("rgb(128, 128, 128)");

    await page.emulateMedia({ reducedMotion: "reduce" });
    expect(await icon.evaluate((svg) => getComputedStyle(svg).animationName)).toBe("none");
  });

  it("drops the waiting-send spinner when reloading starts but shows the reload spinner", async () => {
    await receiveCurrentSession({ state: "waiting-send" });
    await expectLoaded();
    const row = page.locator(`[data-row-session="${sessionId}"]`);
    const slot = row.locator(".session-status");
    const phaseIcon = slot.locator(":scope > svg");
    expect(await phaseIcon.count()).toBe(1);

    await receiveCurrentSession({ state: "waiting-user", reloading: true });
    await expect.poll(() => slot.getAttribute("data-reloading")).toBe("true");
    expect(await phaseIcon.count()).toBe(0);
    expect(await slot.getAttribute("data-state")).toBeNull();
    expect(await slot.locator(".session-reload-mark svg path").getAttribute("d")).toBe(
      "M21 12a9 9 0 1 1-6.219-8.56",
    );
  });

  async function receiveCurrentSession(
    attributes: Partial<WebviewState["groups"][number]["sessions"][number]>,
  ) {
    const [current, inactive] = state.groups[0].sessions;
    await receive({
      type: "sessions",
      state: {
        ...state,
        groups: [{ ...state.groups[0], sessions: [{ ...current, ...attributes }, inactive] }],
      },
    });
  }

  it.each([false, true])(
    "uses the three-second display timer without a later list response (failure: %s)",
    async (listFails) => {
      const running = { state: "running", publishDelayed: true } as const;
      await receiveCurrentSession(running);
      await expectLoaded();
      const row = page.locator(`[data-session="${sessionId}"]`);
      const check = row.locator(".session-status[data-reloaded] .session-reload-mark > svg");
      await page.clock.runFor(4_000);

      const completed = { ...running, reloadedAt: 1_100 };
      await receiveCurrentSession(completed);
      await expect.poll(() => check.count()).toBe(1);
      await page.clock.runFor(2_000);
      await receiveCurrentSession({ ...completed, displayName: "Refreshed title" });
      await expect.poll(() => row.getAttribute("title")).toContain("Refreshed title");
      if (listFails) {
        await receive({ type: "sessionsError" });
        await expectLoaded();
      }
      await page.clock.runFor(999);
      expect(await check.count()).toBe(1);
      await page.clock.runFor(1);
      await expect.poll(() => check.count()).toBe(0);

      await receiveCurrentSession({ ...completed, displayName: "Another refresh" });
      await expect.poll(() => row.getAttribute("title")).toContain("Another refresh");
      expect(await row.getAttribute("title")).not.toContain("Reloaded");
    },
  );

  it.each([
    { status: { reloadPending: true }, hint: "Reload pending" },
    { status: { reloading: true }, hint: "Reloading" },
  ])("prioritizes $hint and does not replay a suppressed check", async ({ status, hint }) => {
    const row = page.locator(`[data-session="${sessionId}"]`);
    const title = () => row.getAttribute("title");
    await receiveCurrentSession({ reloadedAt: 100, ...status });
    await expect.poll(title).toContain(hint);
    expect(await title()).not.toContain("Reloaded");

    await receiveCurrentSession({
      reloadedAt: 100,
      displayName: "First reload remains suppressed",
    });
    await expect.poll(title).toContain("First reload remains suppressed");
    expect(await title()).not.toContain("Reloaded");

    await receiveCurrentSession({ reloadedAt: 200 });
    await expect.poll(title).toContain("Reloaded");
    await receiveCurrentSession({ reloadedAt: 200, ...status });
    await expect.poll(title).toContain(hint);
    expect(await title()).not.toContain("Reloaded");

    await receiveCurrentSession({ reloadedAt: 200, displayName: "Second reload stays ended" });
    await expect.poll(title).toContain("Second reload stays ended");
    expect(await title()).not.toContain("Reloaded");
  });

  it("puts the completion check where the pending mark was without replacing the unread bell", async () => {
    await page.setViewportSize({ width: 320, height: 600 });
    await page.addStyleTag({
      content:
        ":root { --vscode-descriptionForeground: rgb(1, 2, 3); --vscode-testing-iconPassed: rgb(4, 5, 6); --vscode-editorWarning-foreground: rgb(7, 8, 9); }",
    });
    const waiting = { state: "waiting-user", hasUnread: true, publishDelayed: true } as const;
    await receiveCurrentSession({ ...waiting, reloadPending: true });
    await expectLoaded();
    const row = page.locator(`[data-row-session="${sessionId}"]`);
    const button = row.locator(".session-button");
    const slot = row.locator(".session-status");
    const phaseIcon = slot.locator(":scope > svg");
    const reloadIcon = slot.locator(".session-reload-mark > svg");
    const pendingBounds = await reloadIcon.boundingBox();
    const bellMarkup = await phaseIcon.innerHTML();
    expect(pendingBounds).toMatchObject({ width: 8, height: 8 });
    const layoutSelectors = [
      ".session-button",
      ".session-status",
      ".session-status > svg",
      ".session-name",
      ".session-delay-dot",
      ".session-timestamp",
      ".deactivate",
    ];
    const dimensions = () =>
      Promise.all(layoutSelectors.map((selector) => row.locator(selector).boundingBox()));
    const before = await dimensions();

    await receiveCurrentSession({ ...waiting, reloadedAt: 100 });
    await expect.poll(() => slot.getAttribute("data-reloaded")).toBe("true");
    expect(await button.getAttribute("title")).toBe(
      `Atlas current\n${sessionId}\nWaiting for user\nState update delayed\nReloaded\nUnread`,
    );
    expect(await slot.getAttribute("data-unread")).toBe("true");
    expect(await dimensions()).toEqual(before);
    expect(await phaseIcon.innerHTML()).toBe(bellMarkup);
    expect(await phaseIcon.evaluate((svg) => getComputedStyle(svg).color)).toBe("rgb(7, 8, 9)");
    expect(await reloadIcon.count()).toBe(1);
    expect(await reloadIcon.boundingBox()).toEqual(pendingBounds);
    expect(await reloadIcon.locator("path").getAttribute("d")).toBe("m5 12 4 4L19 6");
    expect(
      await reloadIcon.evaluate((svg) => {
        const style = getComputedStyle(svg);
        return [
          style.color,
          style.animationName,
          svg.getAttribute("stroke-width"),
          svg.getAttribute("stroke-linecap"),
          svg.getAttribute("stroke-linejoin"),
        ];
      }),
    ).toEqual(["rgb(4, 5, 6)", "none", "2", "round", "round"]);
    await receiveCurrentSession({
      ...waiting,
      state: "running",
      hasUnread: false,
      reloadedAt: 100,
    });
    await expect.poll(() => button.getAttribute("title")).toContain("Running");
    expect(await phaseIcon.evaluate((svg) => getComputedStyle(svg).animationName)).toBe(
      "session-spin",
    );
    expect(await reloadIcon.evaluate((svg) => getComputedStyle(svg).animationName)).toBe("none");
  });

  it("offers Reload Pi Session only while the row is not reloading", async () => {
    const [current, inactive] = state.groups[0].sessions;
    const live = { ...current, isLive: true };
    const stateWith = (session: typeof live): WebviewState => ({
      ...state,
      groups: [{ ...state.groups[0], sessions: [session, inactive] }],
    });
    await receive({ type: "sessions", state: stateWith(live) });
    await expectLoaded();
    const menu = page.getByRole("menu", { name: "Session actions" });
    const items = menu.getByRole("menuitem");
    await page.locator(`[data-row-session="${sessionId}"]`).click({ button: "right" });
    await expect
      .poll(() => items.allTextContents())
      .toEqual(["Reload Pi Session", "Deactivate", "Copy Session ID"]);
    await receive({ type: "sessions", state: stateWith({ ...live, reloading: true }) });
    const reload = menu.getByRole("menuitem", { name: "Reload Pi Session" });
    await expect.poll(() => reload.isEnabled()).toBe(false);
    await reload.press("Enter");
    expect(await menu.isVisible()).toBe(true);
    await page.keyboard.press("Escape");
    await expect.poll(() => menu.isVisible()).toBe(false);
    await page.locator(`[data-row-session="${sessionId}"]`).click({ button: "right" });
    await expect.poll(() => items.allTextContents()).toEqual(["Deactivate", "Copy Session ID"]);

    const requests = await page.evaluate(() =>
      (Reflect.get(window, "__requests") as { type: string }[]).map(({ type }) => type),
    );
    expect(requests).not.toContain("reloadSession");
  });

  it("keeps keyboard focus on Reload Pi Session when the open menu's row becomes reloading", async () => {
    const [current, inactive] = state.groups[0].sessions;
    const live = { ...current, isLive: true };
    const stateWith = (session: typeof live): WebviewState => ({
      ...state,
      groups: [{ ...state.groups[0], sessions: [session, inactive] }],
    });
    await receive({ type: "sessions", state: stateWith(live) });
    await expectLoaded();
    const menu = page.getByRole("menu", { name: "Session actions" });
    await page.locator(`[data-session="${sessionId}"]`).press("Shift+F10");
    await expect.poll(() => page.locator(":focus").textContent()).toBe("Reload Pi Session");
    await receive({ type: "sessions", state: stateWith({ ...live, reloading: true }) });
    const reload = menu.getByRole("menuitem", { name: "Reload Pi Session" });
    await expect.poll(() => reload.isEnabled()).toBe(false);
    expect(await page.locator(":focus").textContent()).toBe("Reload Pi Session");
    await page.keyboard.press("Enter");
    expect(await menu.isVisible()).toBe(true);

    const requests = await page.evaluate(() =>
      (Reflect.get(window, "__requests") as { type: string }[]).map(({ type }) => type),
    );
    expect(requests).not.toContain("reloadSession");
  });

  it("supports keyboard navigation and keeps the session menu usable in a short viewport", async () => {
    await page.setViewportSize({ width: 320, height: 95 });
    await receive({
      type: "sessions",
      state: {
        ...state,
        groups: [
          { ...state.groups[0], sessions: [{ ...state.groups[0].sessions[0], isLive: true }] },
        ],
      },
    });
    const row = page.locator(`[data-session="${sessionId}"]`);
    const menu = page.getByRole("menu", { name: "Session actions" });
    const focus = () => page.locator(":focus").textContent();

    await row.press("Shift+F10");
    await expect.poll(focus).toBe("Reload Pi Session");
    const bounds = await menu.boundingBox();
    expect(bounds?.y).toBeGreaterThanOrEqual(4);
    expect((bounds?.y ?? 0) + (bounds?.height ?? 0)).toBeLessThanOrEqual(91);
    await page.keyboard.press("End");
    await expect.poll(focus).toBe("Copy Session ID");
    expect(await menu.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    await page.keyboard.press("Escape");
    await expect.poll(() => menu.isVisible()).toBe(false);
    expect(await row.evaluate((element) => document.activeElement === element)).toBe(true);
  });

  it("places connection feedback above the list while retaining operation feedback in the footer", async () => {
    await receive({ type: "sessions", state });
    await expectLoaded();
    await receive({ type: "loading", manual: true });
    await page.clock.runFor(15000);
    await receive({ type: "error", message: "Operation failed" });
    const connection = page.locator("#connection-status");
    expect(await connection.count()).toBe(1);
    await expect.poll(() => connection.textContent()).toBe("Connection lost. Retrying…");
    expect(await connection.getAttribute("role")).toBe("status");
    expect(await connection.getAttribute("aria-live")).toBe("polite");
    expect(await page.locator("#status").textContent()).toBe(
      "Refreshing sessions…\nOperation failed",
    );
    const positions = await page.evaluate(() => {
      const connection = document.querySelector("#connection-status")!;
      const sessions = document.querySelector("#sessions")!;
      const operation = document.querySelector("#status")!;
      return {
        precedesList: Boolean(
          connection.compareDocumentPosition(sessions) & Node.DOCUMENT_POSITION_FOLLOWING,
        ),
        aboveList:
          connection.getBoundingClientRect().bottom <= sessions.getBoundingClientRect().top,
        operationInFooter: operation.closest("footer") !== null,
        operationFollowsList: Boolean(
          sessions.compareDocumentPosition(operation) & Node.DOCUMENT_POSITION_FOLLOWING,
        ),
      };
    });
    expect(positions).toEqual({
      precedesList: true,
      aboveList: true,
      operationInFooter: true,
      operationFollowsList: true,
    });
    await receive({ type: "loading", manual: true, requestId: await connectionRequest() });
    await expect.poll(() => connection.textContent()).toBe("");
    expect(await connection.isVisible()).toBe(false);
    expect(await page.locator("#status").textContent()).toBe(
      "Refreshing sessions…\nOperation failed",
    );
  });

  it("shows a connection error only after ten seconds and recovers without losing the list", async () => {
    await receive({ type: "sessions", state });
    await expectLoaded();
    await page.locator('[data-mode-toggle="/workspace/atlas"]').click();
    await page.locator('[data-toggle-group="/workspace/empty"]').first().click();
    await page.clock.runFor(5000);
    const requestId = await connectionRequest();
    await page.clock.runFor(9999);
    expect(await page.locator("#connection-status").textContent()).toBe("");
    await page.clock.runFor(1);
    await expect
      .poll(() => page.locator("#connection-status").textContent())
      .toContain("Connection lost");
    expect(await page.locator("#connection-status").getAttribute("class")).toBe("error");
    expect(await page.locator(".session-row").count()).toBe(2);
    await page.screenshot({ path: "/tmp/work/vscode-agent-kit/connection-error.png" });
    const updated = structuredClone(state);
    updated.groups[0].sessions[0].displayName = "Recovered session";
    await receive({ type: "sessions", state: updated, requestId });
    await expect.poll(() => page.locator("#connection-status").textContent()).toBe("");
    expect(await page.locator(".selected .session-name").textContent()).toBe("Recovered session");
    await page.screenshot({ path: "/tmp/work/vscode-agent-kit/connection-recovered.png" });
    expect(await page.locator(".session-row").count()).toBe(2);
    expect(
      await page
        .locator('[data-toggle-group="/workspace/empty"]')
        .first()
        .getAttribute("aria-expanded"),
    ).toBe("false");
  });

  it("detects initial connection loss and retries without receiving any list", async () => {
    await page.clock.runFor(10000);
    await expect
      .poll(() => page.locator("#connection-status").textContent())
      .toContain("Connection lost");
    await expectLoading();
    const expired = await connectionRequest();
    await page.clock.runFor(5000);
    const requestId = await connectionRequest();
    expect(requestId).not.toBe(expired);
    await receive({ type: "sessions", state, requestId: expired });
    expect(await page.locator(".session-row").count()).toBe(0);
    await receive({ type: "sessions", state, requestId });
    await expectLoaded();
  });

  it("keeps long acquisitions healthy through connection replies after operation errors expire", async () => {
    await receive({ type: "sessions", state });
    await expectLoaded();
    await receive({ type: "loading", manual: true });
    await receive({ type: "error", message: "Operation failed" });
    for (let index = 0; index < 4; index += 1) {
      await page.clock.runFor(5000);
      await receive({ type: "loading", manual: true, requestId: await connectionRequest() });
    }
    await expect.poll(() => page.locator("#status").textContent()).toBe("Refreshing sessions…");
    await page.clock.runFor(15000);
    await expect
      .poll(() => page.locator("#connection-status").textContent())
      .toContain("Connection lost");
    await receive({ type: "error", message: "Operation failed" });
    await receive({ type: "sessionsError", requestId: await connectionRequest() });
    await expect.poll(() => page.locator("#status").textContent()).toBe("Operation failed");
    expect(await page.locator(".session-row").count()).toBe(1);
  });

  it("preserves the two-second operation error deadline through connection replay and normal pushes", async () => {
    await receive({ type: "sessions", state });
    await expectLoaded();
    await page.clock.runFor(5000);
    await receive({ type: "error", message: "Operation failed" });
    await page.clock.runFor(1000);
    await receive({ type: "sessions", state, requestId: await connectionRequest() });
    await expectLoaded("Operation failed");
    await page.clock.runFor(999);
    await receive({ type: "sessions", state });
    await expectLoaded("Operation failed");
    await page.clock.runFor(1);
    await expectLoaded();
  });

  it.each([
    { message: { type: "loading", manual: false }, remainingStatus: "" },
    { message: { type: "loading", manual: true }, remainingStatus: "Refreshing sessions…" },
    { message: { type: "sessions", state }, remainingStatus: "" },
    { message: { type: "sessionsError" }, remainingStatus: "" },
  ] satisfies { message: ExtensionMessage; remainingStatus: string }[])(
    "keeps the two-second deadline through a list update: $message",
    async ({ message, remainingStatus }) => {
      await receive({ type: "sessions", state });
      await expectLoaded();
      await failWorkspaceAddition();
      await page.clock.runFor(1000);
      await receive(message);
      const status = page.locator("#status");
      const duringError = [remainingStatus, "Invalid workspace path"].filter(Boolean).join("\n");
      await expect.poll(() => status.textContent()).toBe(duringError);
      await page.clock.runFor(999);
      expect(await status.textContent()).toBe(duringError);
      expect(await status.getAttribute("class")).toBe("error");
      await page.clock.runFor(1);
      await expect.poll(() => status.textContent()).toBe(remainingStatus);
      expect(await status.getAttribute("class")).toBe("");
      expect(await page.locator(".selected .session-name").textContent()).toBe("Atlas current");
      expect(await page.locator("#workspace-form").isVisible()).toBe(true);
      expect(await page.locator("#workspace-path").inputValue()).toBe("/missing/workspace");
    },
  );

  it.each(["Operation failed", "Another operation failed"])(
    "restarts the two-second deadline when a new error arrives: %s",
    async (nextMessage) => {
      await receive({ type: "sessions", state });
      await expectLoaded();
      await receive({ type: "error", message: "Operation failed" });
      await page.clock.runFor(1000);
      await receive({ type: "error", message: nextMessage });
      await expectLoaded(nextMessage);
      await page.clock.runFor(1000);
      await expectLoaded(nextMessage);
      await page.clock.runFor(999);
      await expectLoaded(nextMessage);
      await page.clock.runFor(1);
      await expectLoaded();
      expect(await page.locator("#status").getAttribute("class")).toBe("");
    },
  );

  it.each([
    { message: { type: "loading", manual: false }, guidance: "Loading sessions…" },
    { message: { type: "sessions", state: { groups: [] } }, guidance: "No sessions yet" },
    { message: { type: "sessionsError" }, guidance: "Failed to load sessions. Retrying…" },
  ] satisfies { message: ExtensionMessage; guidance: string }[])(
    "expires only the two-second operation error while preserving empty-list guidance: $guidance",
    async ({ message, guidance }) => {
      await receive(message);
      await failWorkspaceAddition();
      await page.clock.runFor(1999);
      expect(await page.locator("#status").textContent()).toBe("Invalid workspace path");
      expect(await page.locator("#sessions").textContent()).toBe(guidance);
      await page.clock.runFor(1);
      await expect.poll(() => page.locator("#status").textContent()).toBe("");
      expect(await page.locator("#sessions").textContent()).toBe(guidance);
      expect(await page.locator("#workspace-form").isVisible()).toBe(true);
      expect(await page.locator("#workspace-path").inputValue()).toBe("/missing/workspace");
    },
  );

  it.each([
    { type: "loading", manual: false },
    { type: "sessions", state: { groups: [] } },
    { type: "sessionsError" },
  ] satisfies ExtensionMessage[])(
    "keeps the two-second deadline through a connection response: $type",
    async (message) => {
      const requestId = await connectionRequest();
      await receive({ type: "error", message: "Operation failed" });
      await page.clock.runFor(1000);
      await receive({ ...message, requestId });
      await expect.poll(() => page.locator("#status").textContent()).toBe("Operation failed");
      await page.clock.runFor(999);
      expect(await page.locator("#status").textContent()).toBe("Operation failed");
      await page.clock.runFor(1);
      await expect.poll(() => page.locator("#status").textContent()).toBe("");
      expect(await page.locator("#connection-status").textContent()).toBe("");
    },
  );

  it.each([
    { message: { type: "loading", manual: false }, guidance: "Loading sessions…" },
    { message: { type: "sessionsError" }, guidance: "Failed to load sessions. Retrying…" },
  ] satisfies { message: ExtensionMessage; guidance: string }[])(
    "applies pruned rows without converting $message.type into a successful fetch",
    async ({ message, guidance }) => {
      await receive({ type: "sessions", state });
      await expectLoaded();
      await receive({ ...message, state: { groups: [] } });
      await expect.poll(() => page.locator("#sessions").textContent()).toBe(guidance);
      expect(await page.locator(".session-row").count()).toBe(0);
    },
  );

  it("ignores stale connection replies after a normal push", async () => {
    const requestId = await connectionRequest();
    await receive({ type: "sessions", state });
    await expectLoaded();
    await receive({ type: "loading", manual: true, requestId });
    expect(await page.locator("#status").textContent()).toBe("");
    await page.clock.runFor(15000);
    await expect
      .poll(() => page.locator("#connection-status").textContent())
      .toContain("Connection lost");
    await receive({ type: "sessions", state });
    await expectLoaded();
  });

  it("restarts the connection deadline after hidden time", async () => {
    await page.clock.runFor(9000);
    await page.evaluate(() => {
      Object.defineProperty(document, "hidden", { configurable: true, value: true });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    const previous = await connectionRequest();
    await page.clock.runFor(60000);
    expect(await connectionRequest()).toBe(previous);
    expect(await page.locator("#connection-status").textContent()).toBe("");
    await page.evaluate(() => {
      Object.defineProperty(document, "hidden", { configurable: true, value: false });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(await connectionRequest()).not.toBe(previous);
    await page.clock.runFor(9999);
    expect(await page.locator("#connection-status").textContent()).toBe("");
    await page.clock.runFor(1);
    await expect
      .poll(() => page.locator("#connection-status").textContent())
      .toContain("Connection lost");
  });

  it.each(["click", "Enter", "Space"])(
    "shows the spinner immediately on %s and clears only on completion",
    async (activation) => {
      await receive({ type: "sessions", state });
      await expectLoaded();
      const button = page.locator('[data-new-session="/workspace/atlas"]');
      const before = await button.boundingBox();
      if (activation === "click") await button.click();
      else await button.press(activation);
      await expect.poll(() => button.getAttribute("aria-busy")).toBe("true");
      expect(await button.isEnabled()).toBe(true);
      expect(await button.locator("path").getAttribute("d")).toBe("M21 12a9 9 0 1 1-6.219-8.56");
      expect(await button.boundingBox()).toEqual(before);
      const animation = await button.locator("svg").evaluate((svg) => {
        const style = getComputedStyle(svg);
        return {
          name: style.animationName,
          duration: style.animationDuration,
          timing: style.animationTimingFunction,
        };
      });
      expect(animation).toEqual({ name: "session-spin", duration: "1s", timing: "linear" });
      await receive({ type: "loading", manual: false });
      await receive({ type: "sessions", state });
      await receive({ type: "error", message: "Unrelated operation failed" });
      expect(await button.getAttribute("aria-busy")).toBe("true");
      const [request] = await newSessionRequests();
      await receive({ type: "newSessionFinished", requestId: request.requestId });
      await expect.poll(() => button.getAttribute("aria-busy")).toBe("false");
      expect(await button.locator("path").first().getAttribute("d")).toBe("M5 12h14");
      expect(await button.boundingBox()).toEqual(before);
    },
  );

  it("keeps all same-cwd requests pending and treats other cwds independently", async () => {
    await receive({ type: "sessions", state });
    await expectLoaded();
    const atlas = page.locator('[data-new-session="/workspace/atlas"]');
    const empty = page.locator('[data-new-session="/workspace/empty"]');
    await atlas.click();
    await atlas.click();
    await empty.click();
    const requests = await newSessionRequests();
    expect(requests.map(({ cwd }) => cwd)).toEqual([
      "/workspace/atlas",
      "/workspace/atlas",
      "/workspace/empty",
    ]);
    expect(new Set(requests.map(({ requestId }) => requestId)).size).toBe(3);
    await receive({ type: "newSessionFinished", requestId: requests[0].requestId });
    expect(await atlas.getAttribute("aria-busy")).toBe("true");
    await receive({ type: "newSessionFinished", requestId: requests[2].requestId });
    await expect.poll(() => empty.getAttribute("aria-busy")).toBe("false");
    expect(await atlas.getAttribute("aria-busy")).toBe("true");
    await receive({ type: "newSessionFinished", requestId: requests[0].requestId });
    await receive({ type: "newSessionFinished", requestId: "old-view-request" });
    expect(await atlas.getAttribute("aria-busy")).toBe("true");
    await receive({ type: "newSessionFinished", requestId: requests[1].requestId });
    await expect.poll(() => atlas.getAttribute("aria-busy")).toBe("false");
  });

  it("keeps the new-session spinner static under reduced motion", async () => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await receive({ type: "sessions", state });
    await expectLoaded();
    const button = page.locator('[data-new-session="/workspace/atlas"]');
    await button.click();
    await expect.poll(() => button.getAttribute("aria-busy")).toBe("true");
    const animation = await button
      .locator("svg")
      .evaluate((svg) => getComputedStyle(svg).animationName);
    expect(animation).toBe("none");
    expect(await button.locator("path").getAttribute("d")).toBe("M21 12a9 9 0 1 1-6.219-8.56");
  });

  it.each([
    { action: "deactivate", rowSessionId: sessionId, done: "deactivateFinished" },
    { action: "activate", rowSessionId: "inactive-1", done: "activateFinished" },
  ] as const)(
    "shows the $action spinner immediately on click and clears only on completion",
    async ({ action, rowSessionId, done }) => {
      await receive({ type: "sessions", state });
      await expectLoaded();
      if (action === "activate") {
        await page.locator('[data-mode-toggle="/workspace/atlas"]').click();
        await expect.poll(() => page.locator(".session-row.inactive").count()).toBe(1);
      }
      const button = page.locator(`[data-${action}="${rowSessionId}"]`);
      const before = await button.boundingBox();
      await button.click();
      await expect.poll(() => button.getAttribute("aria-busy")).toBe("true");
      expect(await button.isEnabled()).toBe(action === "deactivate");
      expect(await button.locator("path").getAttribute("d")).toBe("M21 12a9 9 0 1 1-6.219-8.56");
      expect(await button.boundingBox()).toEqual(before);
      const animation = await button.locator("svg").evaluate((svg) => {
        const style = getComputedStyle(svg);
        return {
          name: style.animationName,
          duration: style.animationDuration,
          timing: style.animationTimingFunction,
        };
      });
      expect(animation).toEqual({ name: "session-spin", duration: "1s", timing: "linear" });
      await receive({ type: "loading", manual: false });
      await receive({ type: "sessions", state });
      await receive({ type: "error", message: "Unrelated operation failed" });
      expect(await button.getAttribute("aria-busy")).toBe("true");
      const [request] = await sessionActivationRequests();
      await receive({ type: done, requestId: request.requestId });
      await expect.poll(() => button.getAttribute("aria-busy")).toBe("false");
      expect(await button.boundingBox()).toEqual(before);
    },
  );

  it("ignores repeated Activate activation only for the pending row", async () => {
    const group = state.groups[0];
    const inactive = group.sessions[1];
    const otherInactive = { ...inactive, sessionId: "inactive-2", displayName: "Other inactive" };
    await receive({
      type: "sessions",
      state: { ...state, groups: [{ ...group, sessions: [...group.sessions, otherInactive] }] },
    });
    await page.locator('[data-mode-toggle="/workspace/atlas"]').click();
    const button = page.locator('[data-activate="inactive-1"]');
    await button.dblclick();
    await expect.poll(() => button.isEnabled()).toBe(false);
    await button.click({ force: true });
    await button.press("Enter");
    await page.locator('[data-row-session="inactive-1"]').click({ button: "right" });
    const menuItem = page.getByRole("menuitem", { name: "Activate", exact: true });
    await expect.poll(() => menuItem.isEnabled()).toBe(false);
    await menuItem.press("Enter");
    expect(await menuItem.isVisible()).toBe(true);
    await page.locator('[data-activate="inactive-2"]').click();

    const requests = await sessionActivationRequests();
    expect(requests.map(({ type, sessionId }) => ({ type, sessionId }))).toEqual([
      { type: "activateSession", sessionId: inactive.sessionId },
      { type: "activateSession", sessionId: otherInactive.sessionId },
    ]);
  });

  it("allows Activate to be retried after a failed request finishes", async () => {
    await receive({ type: "sessions", state });
    await page.locator('[data-mode-toggle="/workspace/atlas"]').click();
    const button = page.locator('[data-activate="inactive-1"]');
    await button.click();
    const [failedRequest] = await sessionActivationRequests();

    await receive({ type: "error", message: "Could not restore session" });
    await receive({ type: "activateFinished", requestId: failedRequest.requestId });
    await expect.poll(() => button.isEnabled()).toBe(true);
    await button.press("Enter");

    const requests = await sessionActivationRequests();
    expect(requests).toHaveLength(2);
    expect(requests[1].sessionId).toBe(failedRequest.sessionId);
    expect(requests[1].requestId).not.toBe(failedRequest.requestId);
  });

  it("keeps all same-row deactivate requests pending and treats other rows independently", async () => {
    await receive({ type: "sessions", state });
    await expectLoaded();
    await page.locator('[data-mode-toggle="/workspace/atlas"]').click();
    await expect.poll(() => page.locator(".session-row.inactive").count()).toBe(1);
    const deactivate = page.locator(`[data-deactivate="${sessionId}"]`);
    const activate = page.locator('[data-activate="inactive-1"]');
    await deactivate.click();
    await deactivate.click();
    await activate.click();
    const requests = await sessionActivationRequests();
    expect(
      requests.map(({ type, sessionId: rowSessionId }) => ({ type, sessionId: rowSessionId })),
    ).toEqual([
      { type: "deactivateSession", sessionId },
      { type: "deactivateSession", sessionId },
      { type: "activateSession", sessionId: "inactive-1" },
    ]);
    expect(new Set(requests.map(({ requestId }) => requestId)).size).toBe(3);
    await receive({ type: "deactivateFinished", requestId: requests[0].requestId });
    expect(await deactivate.getAttribute("aria-busy")).toBe("true");
    await receive({ type: "activateFinished", requestId: requests[2].requestId });
    await expect.poll(() => activate.getAttribute("aria-busy")).toBe("false");
    expect(await deactivate.getAttribute("aria-busy")).toBe("true");
    await receive({ type: "deactivateFinished", requestId: requests[0].requestId });
    await receive({ type: "activateFinished", requestId: "old-view-request" });
    expect(await deactivate.getAttribute("aria-busy")).toBe("true");
    await receive({ type: "deactivateFinished", requestId: requests[1].requestId });
    await expect.poll(() => deactivate.getAttribute("aria-busy")).toBe("false");
  });

  it("keeps the deactivate spinner static under reduced motion", async () => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await receive({ type: "sessions", state });
    await expectLoaded();
    const button = page.locator(`[data-deactivate="${sessionId}"]`);
    await button.click();
    await expect.poll(() => button.getAttribute("aria-busy")).toBe("true");
    const animation = await button
      .locator("svg")
      .evaluate((svg) => getComputedStyle(svg).animationName);
    expect(animation).toBe("none");
    expect(await button.locator("path").getAttribute("d")).toBe("M21 12a9 9 0 1 1-6.219-8.56");
  });

  const slideState: WebviewState = {
    groups: [
      {
        cwd: "/workspace/atlas",
        label: "atlas",
        sessions: [
          { sessionId, displayName: "Atlas current", updatedAtMs: null, isInactive: false },
          {
            sessionId: "slide-2",
            displayName: "Atlas second",
            updatedAtMs: null,
            isInactive: false,
          },
          {
            sessionId: "inactive-1",
            displayName: "Atlas inactive",
            updatedAtMs: null,
            isInactive: true,
          },
        ],
      },
    ],
    displayedSessionId: sessionId,
  };

  const afterSlideState: WebviewState = {
    groups: [
      {
        cwd: "/workspace/atlas",
        label: "atlas",
        sessions: [
          {
            sessionId: "slide-2",
            displayName: "Atlas second",
            updatedAtMs: null,
            isInactive: false,
          },
          {
            sessionId: "inactive-1",
            displayName: "Atlas inactive",
            updatedAtMs: null,
            isInactive: true,
          },
        ],
      },
    ],
    displayedSessionId: sessionId,
  };

  it("slides the moved rows of a pending deactivate update and snaps otherwise", async () => {
    await receive({ type: "sessions", state: slideState });
    await expect.poll(() => page.locator(".session-row").count()).toBe(2);
    await page.locator(`[data-deactivate="${sessionId}"]`).click();
    const [request] = await sessionActivationRequests();
    await receive({ type: "sessions", state: afterSlideState });
    const moving = page.locator('[data-row-session="slide-2"]');
    await expect.poll(() => animationCount(moving)).toBe(1);
    await receive({ type: "deactivateFinished", requestId: request.requestId });
    await receive({ type: "sessions", state: afterSlideState });
    await expect.poll(() => animationCount(moving)).toBe(0);
  });

  it("skips the pending-deactivate slide under reduced motion", async () => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await receive({ type: "sessions", state: slideState });
    await expect.poll(() => page.locator(".session-row").count()).toBe(2);
    await page.locator(`[data-deactivate="${sessionId}"]`).click();
    await receive({ type: "sessions", state: afterSlideState });
    await expect.poll(() => page.locator(".session-row").count()).toBe(1);
    const moving = page.locator('[data-row-session="slide-2"]');
    expect(await animationCount(moving)).toBe(0);
  });

  const addedSession = {
    sessionId: "added-1",
    displayName: "Atlas added",
    updatedAtMs: null,
    isInactive: false,
  };
  const atlas = slideState.groups[0];
  const afterAddState: WebviewState = {
    ...slideState,
    groups: [{ ...atlas, sessions: [addedSession, ...atlas.sessions] }],
  };

  it("slides the rows below an added session row and snaps the initial list", async () => {
    await receive({ type: "sessions", state: slideState });
    await expect.poll(() => page.locator(".session-row").count()).toBe(2);
    const existing = page.locator('[data-row-session="slide-2"]');
    expect(await animationCount(existing)).toBe(0);
    await receive({ type: "sessions", state: afterAddState });
    await expect.poll(() => page.locator(".session-row").count()).toBe(3);
    await expect.poll(() => animationCount(existing)).toBe(1);
    const added = page.locator('[data-row-session="added-1"]');
    expect(await animationCount(added)).toBe(0);
    await expect.poll(() => animationCount(existing)).toBe(0);
  });

  it("starts an overlapping slide from the row's current on-screen position", async () => {
    await receive({ type: "sessions", state: slideState });
    await expect.poll(() => page.locator(".session-row").count()).toBe(2);
    await receive({ type: "sessions", state: afterAddState });
    const existing = page.locator('[data-row-session="slide-2"]');
    await expect.poll(() => animationCount(existing)).toBe(1);
    const before = await pauseSlideAt(existing, 280);

    const groupAfterAdd = afterAddState.groups[0];
    const secondAddition = { ...addedSession, sessionId: "added-2" };
    await receive({
      type: "sessions",
      state: {
        ...slideState,
        groups: [{ ...groupAfterAdd, sessions: [secondAddition, ...groupAfterAdd.sessions] }],
      },
    });
    await page.locator('[data-row-session="added-2"]').waitFor();
    const after = await pauseSlideAt(existing, 0);
    expect(after).toBeCloseTo(before);
  });

  it("does not move an unchanged row when a later update adds a row at the end", async () => {
    await receive({ type: "sessions", state: slideState });
    await expect.poll(() => page.locator(".session-row").count()).toBe(2);
    await receive({ type: "sessions", state: afterAddState });
    const existing = page.locator('[data-row-session="slide-2"]');
    await expect.poll(() => animationCount(existing)).toBe(1);
    await pauseSlideAt(existing, 280);

    const groupAfterAdd = afterAddState.groups[0];
    const renamedGroup = {
      ...groupAfterAdd,
      sessions: groupAfterAdd.sessions.map((session) =>
        session.sessionId === "slide-2" ? { ...session, displayName: "Renamed" } : session,
      ),
    };
    await receive({ type: "sessions", state: { ...slideState, groups: [renamedGroup] } });
    await existing.getByText("Renamed", { exact: true }).waitFor();
    await existing.evaluate((row) => row.getAnimations()[0].finish());
    await expect.poll(() => animationCount(existing)).toBe(0);
    const before = await existing.evaluate((row) => row.getBoundingClientRect().top);

    const tail = { ...addedSession, sessionId: "tail" };
    await receive({
      type: "sessions",
      state: {
        ...slideState,
        groups: [{ ...renamedGroup, sessions: [...renamedGroup.sessions, tail] }],
      },
    });
    await page.locator('[data-row-session="tail"]').waitFor();
    const after = await existing.evaluate((row) => row.getBoundingClientRect().top);
    expect(after).toBeCloseTo(before);
  });

  it("skips the added-session slide under reduced motion", async () => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await receive({ type: "sessions", state: slideState });
    await expect.poll(() => page.locator(".session-row").count()).toBe(2);
    await receive({ type: "sessions", state: afterAddState });
    await expect.poll(() => page.locator(".session-row").count()).toBe(3);
    expect(await animationCount(page.locator('[data-row-session="slide-2"]'))).toBe(0);
  });

  it("snaps a list update that only adds a hidden session row", async () => {
    await receive({ type: "sessions", state: slideState });
    await expect.poll(() => page.locator(".session-row").count()).toBe(2);
    const [first, second, inactive] = atlas.sessions;
    const reorderedState: WebviewState = {
      ...slideState,
      groups: [
        {
          ...atlas,
          sessions: [second, first, inactive, { ...addedSession, isInactive: true }],
        },
      ],
    };
    await receive({ type: "sessions", state: reorderedState });
    const rows = page.locator(".session-row");
    await expect.poll(() => rows.first().getAttribute("data-row-session")).toBe("slide-2");
    expect(
      await rows.evaluateAll((elements) => elements.map((row) => row.getAnimations().length)),
    ).toEqual([0, 0]);
  });

  it("slides when an added row replaces a removed one at the same count", async () => {
    await receive({ type: "sessions", state: slideState });
    await expect.poll(() => page.locator(".session-row").count()).toBe(2);
    const replacedState: WebviewState = {
      ...slideState,
      groups: [{ ...atlas, sessions: [addedSession, atlas.sessions[0]] }],
    };
    await receive({ type: "sessions", state: replacedState });
    await expect.poll(() => page.locator(".session-row").count()).toBe(2);
    const shifted = page.locator(`[data-row-session="${sessionId}"]`);
    await expect.poll(() => animationCount(shifted)).toBe(1);
    const added = page.locator('[data-row-session="added-1"]');
    expect(await animationCount(added)).toBe(0);
  });

  const betaGroup: WebviewState["groups"][number] = {
    cwd: "/workspace/beta",
    label: "beta",
    sessions: [{ ...addedSession, sessionId: "beta-1", displayName: "Beta row" }],
  };

  it("does not move a new row even if its workspace header moves", async () => {
    await receive({
      type: "sessions",
      state: { ...slideState, groups: [atlas, betaGroup] },
    });
    await expect.poll(() => page.locator(".session-row").count()).toBe(3);
    const secondAddition = { ...addedSession, sessionId: "added-beta" };
    await receive({
      type: "sessions",
      state: {
        ...slideState,
        groups: [
          afterAddState.groups[0],
          { ...betaGroup, sessions: [secondAddition, ...betaGroup.sessions] },
        ],
      },
    });

    const added = page.locator('[data-row-session="added-beta"]');
    const positions = await added.evaluate((row) => {
      const startTop = row.getBoundingClientRect().top;
      const workspaceAnimations = row.closest(".group")?.getAnimations({ subtree: true }) ?? [];
      for (const animation of workspaceAnimations) animation.finish();
      return {
        startTop,
        endTop: row.getBoundingClientRect().top,
        slides: workspaceAnimations.length,
      };
    });
    expect(positions.slides).toBeGreaterThan(0);
    expect(positions.startTop).toBeCloseTo(positions.endTop);
  });

  it("slides a previously visible session when it moves to a different workspace", async () => {
    await receive({
      type: "sessions",
      state: { ...slideState, groups: [atlas, betaGroup] },
    });
    await expect.poll(() => page.locator(".session-row").count()).toBe(3);
    const [first, movedSession] = atlas.sessions;
    await receive({
      type: "sessions",
      state: {
        ...slideState,
        groups: [
          { ...atlas, sessions: [addedSession, first] },
          { ...betaGroup, sessions: [movedSession, ...betaGroup.sessions] },
        ],
      },
    });

    const moved = page.locator('[data-group-cwd="/workspace/beta"] [data-row-session="slide-2"]');
    await expect.poll(() => animationCount(moved)).toBe(1);
  });

  it("does not slide a collapse-only change after an animated deactivate update", async () => {
    await receive({
      type: "sessions",
      state: { ...slideState, groups: [...slideState.groups, betaGroup] },
    });
    await expect.poll(() => page.locator(".session-row").count()).toBe(3);
    await page.locator(`[data-deactivate="${sessionId}"]`).click();
    const [request] = await sessionActivationRequests();
    await receive({
      type: "sessions",
      state: { ...afterSlideState, groups: [...afterSlideState.groups, betaGroup] },
    });
    const moving = page.locator('[data-group-cwd="/workspace/beta"] .group-header');
    await expect.poll(() => animationCount(moving)).toBe(1);
    await expect.poll(() => animationCount(moving)).toBe(0);
    await receive({ type: "deactivateFinished", requestId: request.requestId });
    await page.getByRole("button", { name: "atlas", exact: true }).click();
    await expect.poll(() => page.locator(".session-row").count()).toBe(1);
    expect(await animationCount(moving)).toBe(0);
  });

  it("keeps workspace input across automatic snapshots until the add acknowledgement", async () => {
    await receive({ type: "sessions", state });
    await expectLoaded();
    await page.locator('[data-action="toggleWorkspaceForm"]').click();
    const input = page.locator("#workspace-path");
    await input.fill("/new/workspace");
    await input.press("Enter");
    await receive({ type: "sessions", state });
    expect(await page.locator("#workspace-form").isVisible()).toBe(true);
    expect(await input.inputValue()).toBe("/new/workspace");
    await receive({ type: "error", message: "Invalid workspace path" });
    await receive({ type: "sessions", state });
    expect(await page.locator("#workspace-form").isVisible()).toBe(true);
    await input.press("Enter");
    await receive({ type: "workspaceAdded" });
    expect(await page.locator("#workspace-form").isHidden()).toBe(true);
    expect(await input.inputValue()).toBe("");
  });

  it("keeps initial loading visible after an unrelated operation error", async () => {
    await expectLoading();
    await failWorkspaceAddition();
    await expectLoading();
    await receive({ type: "sessions", state: { groups: [] } });
    await expect.poll(() => page.locator("#sessions").textContent()).toBe("No sessions yet");
    await expect.poll(() => page.locator("#status").textContent()).toBe("Invalid workspace path");
    expect(await page.locator("#status").getAttribute("class")).toBe("error");
  });

  it("shows the refreshing status only for a manual refresh", async () => {
    await receive({ type: "sessions", state });
    await expectLoaded();

    await receive({ type: "loading", manual: false, displayedSessionId: sessionId });
    await expect.poll(() => page.locator("#status").textContent()).toBe("");
    expect(await page.locator(".session-row").count()).toBe(1);
    expect(await page.locator(".selected .session-name").textContent()).toBe("Atlas current");

    await receive({ type: "loading", manual: true, displayedSessionId: sessionId });
    await expect.poll(() => page.locator("#status").textContent()).toBe("Refreshing sessions…");
  });

  it("shows only the operation error during an automatic refresh", async () => {
    await receive({ type: "sessions", state });
    await expectLoaded();

    await receive({ type: "loading", manual: false, displayedSessionId: sessionId });
    await failWorkspaceAddition();

    expect(await page.locator("#status").textContent()).toBe("Invalid workspace path");
    expect(await page.locator(".selected .session-name").textContent()).toBe("Atlas current");
    await receive({ type: "sessions", state });
    await expectLoaded("Invalid workspace path");
  });

  it("keeps refreshing and the existing list visible alongside an operation error", async () => {
    await receive({ type: "sessions", state });
    await expectLoaded();
    await receive({ type: "loading", manual: true });
    await expect.poll(() => page.locator("#status").textContent()).toBe("Refreshing sessions…");
    await failWorkspaceAddition();
    expect(await page.locator("#status").textContent()).toContain("Refreshing sessions…");
    expect(await page.locator(".selected .session-name").textContent()).toBe("Atlas current");
    expect(await page.locator(".session-row").count()).toBe(1);
    await receive({ type: "sessions", state });
    await expectLoaded("Invalid workspace path");
    expect(await page.locator("#status").getAttribute("class")).toBe("error");
  });

  it("keeps a successful empty list visible after an unrelated operation error", async () => {
    await receive({ type: "sessions", state: { groups: [] } });
    await expect.poll(() => page.locator("#sessions").textContent()).toBe("No sessions yet");
    await failWorkspaceAddition();
    expect(await page.locator("#sessions").textContent()).toBe("No sessions yet");
    await receive({ type: "loading", manual: false });
    await expectLoading();
    await receive({ type: "sessions", state });
    await expectLoaded("Invalid workspace path");
    expect(await page.locator("#status").getAttribute("class")).toBe("error");
  });

  it("shows loading until the first successful empty response", async () => {
    await expectLoading();
    await receive({ type: "sessions", state: { groups: [] } });
    await expect.poll(() => page.locator("#sessions").textContent()).toBe("No sessions yet");
    expect(await page.locator("#status").textContent()).toBe("");
  });

  it("replaces initial loading with returned sessions and registered empty groups", async () => {
    await expectLoading();
    await receive({ type: "sessions", state });
    await expectLoaded();
    expect(await page.locator(".group-title").allTextContents()).toEqual(["atlas", "empty"]);
    expect(await page.locator(".selected .session-name").textContent()).toBe("Atlas current");
    expect(await page.locator(".empty").count()).toBe(0);
  });

  it("sends an open request whenever the displayed unread session is clicked again", async () => {
    const unreadState = structuredClone(state);
    unreadState.groups[0].sessions[0].state = "waiting-user";
    unreadState.groups[0].sessions[0].hasUnread = true;
    await receive({ type: "sessions", state: unreadState });
    await expectLoaded();
    const sessionButton = page.locator(`.selected [data-session="${sessionId}"]`);
    expect(await sessionButton.getAttribute("title")).toContain("Unread");

    await sessionButton.click();
    await receive({ type: "sessions", state: unreadState });
    await sessionButton.click();

    const openRequests = await page.evaluate(() =>
      (Reflect.get(window, "__requests") as { type: string }[]).filter(
        (request) => request.type === "openSession",
      ),
    );
    expect(openRequests).toEqual([
      { type: "openSession", sessionId },
      { type: "openSession", sessionId },
    ]);
  });

  function unreadState(): WebviewState {
    const next = structuredClone(state);
    Object.assign(next.groups[0].sessions[0], { state: "waiting-user", hasUnread: true });
    return next;
  }

  async function showUnread(): Promise<void> {
    await receive({ type: "sessions", state: unreadState() });
    await expect.poll(() => page.locator(".session-status svg").count()).toBe(1);
  }

  async function startPausedFade(reloadedAt?: number): Promise<void> {
    await receiveCurrentSession({ state: "waiting-user", hasUnread: false, reloadedAt });
    await page.waitForFunction(() => {
      const animation = document.querySelector(".session-status svg")?.getAnimations()[0];
      if (!animation) return false;
      animation.pause();
      animation.currentTime = 100;
      return true;
    });
  }

  it("fades the acknowledged bell for 200ms without shifting the row", async () => {
    await showUnread();
    const status = page.locator(".session-status");
    const before = await status.boundingBox();
    const nameBefore = await page.locator(".session-name").first().boundingBox();
    await page.locator(`[data-session="${sessionId}"]`).click();
    expect(await status.getAttribute("data-fading")).toBe("false");
    await startPausedFade();
    const halfway = await status.locator("svg").evaluate((svg) => {
      const animation = svg.getAnimations()[0];
      const timing = animation.effect?.getTiming();
      const style = getComputedStyle(svg);
      return { opacity: Number(style.opacity), easing: style.animationTimingFunction, timing };
    });
    expect(halfway.timing).toMatchObject({ duration: 200 });
    expect(halfway.easing).toBe("ease-out");
    expect(halfway.opacity).toBeGreaterThan(0);
    expect(halfway.opacity).toBeLessThan(1);
    expect(await status.boundingBox()).toEqual(before);
    expect(await page.locator(".session-name").first().boundingBox()).toEqual(nameBefore);
    expect(await page.locator(`[data-session="${sessionId}"]`).getAttribute("title")).not.toContain(
      "Unread",
    );
    await status.locator("svg").evaluate((svg) => svg.getAnimations()[0].finish());
    await expect.poll(() => status.locator("svg").count()).toBe(0);
    expect(await status.boundingBox()).toEqual(before);
    expect(await page.locator(".session-name").first().boundingBox()).toEqual(nameBefore);
  });

  it("fades the acknowledged bell without removing the completion check", async () => {
    const reloadedAt = 100;
    await receiveCurrentSession({ state: "waiting-user", hasUnread: true, reloadedAt });
    const status = page.locator(".session-status");
    const check = status.locator(".session-reload-mark > svg");
    const bell = status.locator(":scope > svg");
    await expect.poll(() => check.count()).toBe(1);
    await startPausedFade(reloadedAt);
    expect(await status.getAttribute("data-fading")).toBe("true");
    expect(await check.evaluate((svg) => getComputedStyle(svg).animationName)).toBe("none");
    await bell.evaluate((svg) => svg.getAnimations()[0].finish());
    await expect.poll(() => bell.count()).toBe(0);
    expect(await check.count()).toBe(1);
  });

  it("lets a bell already fading finish without removing the reload spinner", async () => {
    await showUnread();
    await startPausedFade();
    const status = page.locator(".session-status");
    const bell = status.locator(":scope > svg");
    const opacity = () => bell.evaluate((svg) => getComputedStyle(svg).opacity);
    const midway = await opacity();

    await receiveCurrentSession({ reloading: true });
    await expect.poll(() => status.getAttribute("data-reloading")).toBe("true");
    expect(await opacity()).toBe(midway);
    const spinner = status.locator(".session-reload-mark > svg");
    expect(await animationCount(spinner)).toBe(1);
    await bell.evaluate((svg) => svg.getAnimations()[0].finish());
    await expect.poll(() => bell.count()).toBe(0);
    expect(await animationCount(spinner)).toBe(1);
  });

  it("removes the acknowledged bell immediately with reduced motion", async () => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await showUnread();
    const next = unreadState();
    next.groups[0].sessions[0].hasUnread = false;
    await receive({ type: "sessions", state: next });
    await expect.poll(() => page.locator(".session-status svg").count()).toBe(0);
    expect(await page.locator(".session-status").getAttribute("data-fading")).toBe("false");
  });

  it("removes an in-flight fade when reduced motion is enabled", async () => {
    await showUnread();
    await startPausedFade();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect.poll(() => page.locator(".session-status svg").count()).toBe(0);
  });

  it("keeps the bell visible when opening fails", async () => {
    await showUnread();
    await page.locator(`[data-session="${sessionId}"]`).click();
    await receive({ type: "error", message: "Failed to open session" });
    expect(await page.locator(".session-status svg").count()).toBe(1);
    expect(await page.locator(".session-status").getAttribute("data-fading")).toBe("false");
    expect(await page.locator(`[data-session="${sessionId}"]`).getAttribute("title")).toContain(
      "Unread",
    );
  });

  it.each([
    { state: "running", hasUnread: false, isInactive: false, icons: 1 },
    { state: "waiting-approval", hasUnread: false, isInactive: false, icons: 1 },
    { state: undefined, hasUnread: false, isInactive: false, icons: 0 },
    { state: "waiting-user", hasUnread: false, isInactive: true, icons: 0 },
    { state: "waiting-user", hasUnread: true, isInactive: false, icons: 1 },
  ] as const)("prioritizes the latest state over a fading bell: %j", async (update) => {
    await showUnread();
    await page.locator('[data-mode-toggle="/workspace/atlas"]').click();
    await startPausedFade();
    const next = unreadState();
    const { icons, ...sessionUpdate } = update;
    Object.assign(next.groups[0].sessions[0], sessionUpdate);
    await receive({ type: "sessions", state: next });
    const status = page.locator(`[data-session="${sessionId}"] .session-status`);
    await expect.poll(() => status.getAttribute("data-fading")).toBe("false");
    expect(await status.locator("svg").count()).toBe(icons);
    expect(await status.getAttribute("data-state")).toBe(update.state ?? null);
  });

  it.each(["running", "waiting-approval", undefined, "inactive"] as const)(
    "replaces an unread bell immediately for %s rather than fading",
    async (phase) => {
      await showUnread();
      await page.locator('[data-mode-toggle="/workspace/atlas"]').click();
      const next = unreadState();
      Object.assign(next.groups[0].sessions[0], {
        state: phase === "inactive" ? "waiting-user" : phase,
        hasUnread: false,
        isInactive: phase === "inactive",
      });
      await receive({ type: "sessions", state: next });
      const status = page.locator(`[data-session="${sessionId}"] .session-status`);
      await expect.poll(() => status.getAttribute("data-unread")).toBe("false");
      expect(await status.getAttribute("data-fading")).toBe("false");
      expect(await status.locator("svg").count()).toBe(
        phase === "running" || phase === "waiting-approval" ? 1 : 0,
      );
    },
  );

  it("toggles All using the acquired rows without requesting more data", async () => {
    await receive({ type: "sessions", state });
    await expectLoaded();
    await page.locator('[data-mode-toggle="/workspace/atlas"]').click();
    await expect.poll(() => page.locator(".session-row").count()).toBe(2);
    await page.locator('[data-mode-toggle="/workspace/atlas"]').click();
    await expectLoaded();
    const requests = await page.evaluate(() =>
      (Reflect.get(window, "__requests") as { type: string }[]).filter(
        ({ type }) => type !== "ready",
      ),
    );
    expect(requests).toEqual([]);
  });

  it("updates inactive row fields after a cloned snapshot and retains current action targets", async () => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await receive({ type: "sessions", state });
    await expectLoaded();
    await page.locator('[data-mode-toggle="/workspace/atlas"]').click();
    const updated = structuredClone(state);
    const session = updated.groups[0].sessions[0];
    Object.assign(session, {
      displayName: "Renamed current session",
      updatedAtMs: Date.UTC(2026, 0, 1, 12),
      state: undefined,
      hasUnread: false,
      isInactive: true,
    });
    updated.displayedSessionId = updated.groups[0].sessions[1].sessionId;
    await receive({ type: "sessions", state: updated });
    const row = page.locator(".session-row").first();
    await expect.poll(() => row.locator(".session-name").textContent()).toBe(session.displayName);
    expect(await row.getAttribute("class")).toBe("session-row inactive");
    expect(await row.locator(".session-timestamp").textContent()).not.toBe("");
    expect(await row.locator(".session-status").getAttribute("data-state")).toBeNull();
    expect(await row.locator(".session-status").getAttribute("data-unread")).toBe("false");
    expect(await row.locator(".session-button").getAttribute("title")).toBe(
      `${session.displayName}\n${session.sessionId}`,
    );
    expect(await page.locator(".selected .session-name").textContent()).toBe("Atlas inactive");
    await row.locator(".activate").click();
    expect(
      await page.evaluate(() => (Reflect.get(window, "__requests") as unknown[]).at(-1)),
    ).toEqual({
      type: "activateSession",
      sessionId: session.sessionId,
      requestId: expect.any(String),
    });
    await row.locator(".session-button").click();
    expect(
      await page.evaluate(() => (Reflect.get(window, "__requests") as unknown[]).at(-1)),
    ).toEqual({
      type: "openSession",
      sessionId: session.sessionId,
    });
  });

  it("advances a row timestamp across midnight and up to 24 hours without new snapshots", async () => {
    const beforeMidnightMs = await page.evaluate(() => new Date(2026, 0, 1, 23, 59).getTime());
    await page.clock.install({ time: beforeMidnightMs - 1_000 });
    await page.clock.pauseAt(beforeMidnightMs);
    const dated = structuredClone(state);
    dated.groups[0].sessions[0].updatedAtMs = beforeMidnightMs;
    await receive({ type: "sessions", state: dated });

    const timestamp = page.locator(".session-timestamp");
    const minuteMs = 60_000;
    const hourMs = 60 * minuteMs;
    await expect.poll(() => timestamp.textContent()).toBe("0m");
    await page.clock.fastForward(minuteMs);
    await expect.poll(() => timestamp.textContent()).toBe("1m");
    await page.clock.fastForward(hourMs - minuteMs);
    await expect.poll(() => timestamp.textContent()).toBe("60m");
    await page.clock.fastForward(hourMs - minuteMs);
    await expect.poll(() => timestamp.textContent()).toBe("119m");
    await page.clock.fastForward(minuteMs);
    await expect.poll(() => timestamp.textContent()).toBe("2h");
    await page.clock.fastForward(22 * hourMs);
    await expect.poll(() => timestamp.textContent()).toBe("01/01");
  });

  it("shows the retrieval guidance in the list area without a status error", async () => {
    await expectLoading();
    await receive({ type: "sessionsError" });
    await expect
      .poll(() => page.locator("#sessions").textContent())
      .toBe("Failed to load sessions. Retrying…");
    expect(await page.locator("#status").textContent()).toBe("");
    expect(await page.locator("#status").getAttribute("class")).toBe("");
  });

  it("keeps rows, selection, modes, and collapsed groups through a manual refresh", async () => {
    await receive({ type: "sessions", state });
    await expectLoaded();
    await page.locator('[data-mode-toggle="/workspace/atlas"]').click();
    await page.locator('[data-toggle-group="/workspace/empty"]').first().click();
    await receive({ type: "loading", manual: true });
    await expect.poll(() => page.locator("#status").textContent()).toBe("Refreshing sessions…");
    expect(await page.locator(".session-row").count()).toBe(2);
    expect(await page.locator(".selected .session-name").textContent()).toBe("Atlas current");
    await receive({ type: "loading", manual: true });
    const updatedState = structuredClone(state);
    updatedState.groups[0].sessions[0].displayName = "Atlas updated";
    await receive({ type: "sessions", state: updatedState });
    await expect.poll(() => page.locator("#status").textContent()).toBe("");
    expect(await page.locator(".selected .session-name").textContent()).toBe("Atlas updated");
    expect(await page.locator(".session-row").count()).toBe(2);
    expect(
      await page
        .locator('[data-toggle-group="/workspace/empty"]')
        .first()
        .getAttribute("aria-expanded"),
    ).toBe("false");
  });

  it("syncs the displayed session before a scan completes and retains it on failure", async () => {
    await receive({ type: "sessions", state });
    await expectLoaded();
    await receive({ type: "loading", manual: false, displayedSessionId: "unsaved-session" });

    await expect.poll(() => page.locator(".selected").count()).toBe(0);
    expect(await page.locator(".session-row").count()).toBe(1);
    expect(await page.locator("#status").textContent()).toBe("");
    await receive({ type: "sessionsError" });
    await expect.poll(() => page.locator("#status").textContent()).toBe("");
    expect(await page.locator(".selected").count()).toBe(0);
    expect(await page.locator(".session-row").count()).toBe(1);
  });

  it("clears selection when loading reports no displayed session", async () => {
    await receive({ type: "sessions", state });
    await expectLoaded();
    await receive({ type: "loading", manual: false, displayedSessionId: null });

    await expect.poll(() => page.locator(".selected").count()).toBe(0);
    expect(await page.locator(".session-row").count()).toBe(1);
    expect(await page.locator("#status").textContent()).toBe("");
  });

  it("keeps the last list and selected row when a manual refresh fails", async () => {
    await receive({ type: "sessions", state });
    await expectLoaded();
    await receive({ type: "loading", manual: true });
    await expect.poll(() => page.locator("#status").textContent()).toBe("Refreshing sessions…");
    await receive({ type: "sessionsError" });
    await expect.poll(() => page.locator("#status").textContent()).toBe("");
    expect(await page.locator(".selected .session-name").textContent()).toBe("Atlas current");
    expect(await page.locator(".session-row").count()).toBe(1);
  });

  it("replaces a successful empty list with loading during another fetch", async () => {
    await receive({ type: "sessions", state: { groups: [] } });
    await expect.poll(() => page.locator("#sessions").textContent()).toBe("No sessions yet");
    await receive({ type: "loading", manual: false });
    await expectLoading();
    await receive({ type: "sessionsError" });
    await expect
      .poll(() => page.locator("#sessions").textContent())
      .toBe("Failed to load sessions. Retrying…");
    await receive({ type: "loading", manual: false });
    await expectLoading();
    await receive({ type: "sessions", state: { groups: [] } });
    await expect.poll(() => page.locator("#sessions").textContent()).toBe("No sessions yet");
    await expect.poll(() => page.locator("#status").textContent()).toBe("");
  });

  it("keeps registered empty groups through a quiet host reload", async () => {
    await receive({ type: "sessions", state: { groups: [state.groups[1]] } });
    await expect.poll(() => page.locator(".group-title").allTextContents()).toEqual(["empty"]);
    await receive({ type: "loading", manual: false });
    await expect.poll(() => page.locator("#status").textContent()).toBe("");
    expect(await page.locator(".group-title").allTextContents()).toEqual(["empty"]);
    expect(await page.locator(".empty").count()).toBe(0);
    await receive({ type: "sessions", state });
    await expectLoaded();
  });
});
