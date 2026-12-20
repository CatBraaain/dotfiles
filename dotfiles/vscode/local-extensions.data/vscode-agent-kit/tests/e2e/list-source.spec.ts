import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "../support/vscode";

test(
  "Tracks public list membership and title for running Pi",
  { annotation: { type: "spec", description: "E2E-16" } },
  async ({ host }) => {
    let registeredCwds: string[] = [];
    const agentsFolder = join(host.directory, "home", ".agents", "workspace");
    await test.step("Show registered workspace headers without starting Pi", async () => {
      const frame = await host.sessionFrame();
      registeredCwds = host.listWorkspaces().map(({ cwd }) => cwd);
      for (const cwd of registeredCwds)
        await expect(frame.locator(`.group-header[title="${cwd}"]`)).toBeVisible();
      expect(host.piProcesses()).toHaveLength(0);
    });
    await test.step("Apply a public title and observe automatic list updates with and without a phase", async () => {
      await host.activateSession("A");
      host.setSessionPhase("A", "waiting-user", undefined, "Published running title");
      const frame = await host.sessionFrame();
      const row = frame
        .locator(`[data-session="${host.sessions.A.id}"]`)
        .describe("Published running title row");
      await expect(row.locator(".session-name")).toHaveText("Published running title");
      host.setSessionPhase("A", null);
      await expect(row.locator(".session-name")).toHaveText("Fixture A");
      const listed = host
        .listWorkspaces()
        .flatMap(({ sessions }) => sessions)
        .find(({ id }) => id === host.sessions.A.id);
      expect(listed).toMatchObject({ state: null, title: "Fixture A" });
      expect(host.listWorkspaces().map(({ cwd }) => cwd)).toEqual(registeredCwds);
    });
    await test.step("Register a workspace while Sessions is hidden", async () => {
      await host.page
        .getByRole("tab", { name: /Source Control/ })
        .describe("SCM sidebar")
        .click();
      const cwd = join(host.directory, "hidden-workspace");
      mkdirSync(cwd);
      execFileSync(join(host.directory, "bin/pi-mux"), ["workspace", "register", cwd], {
        env: host.env,
      });
      await expect.poll(() => host.snapshot().folders).toContain(cwd);
      const frame = await host.sessionFrame();
      await expect(
        frame.locator(`.group-header[title="${cwd}"]`).describe("Background registered workspace"),
      ).toBeVisible();
      const group = frame
        .locator("section.group")
        .filter({ has: frame.locator(`.group-header[title="${cwd}"]`) });
      await expect(group.locator(".session-row")).toHaveCount(0);
      expect(host.piProcesses().filter((process) => process.cwd === cwd)).toHaveLength(0);
    });
    await test.step("Remove all public registrations and retain headers without stale rows", async () => {
      for (const { cwd } of host.listWorkspaces()) host.piMux(["workspace", "unregister", cwd]);
      const frame = await host.sessionFrame();
      await expect(frame.locator(".session-row").describe("Rows after empty list")).toHaveCount(0);
      for (const cwd of registeredCwds) {
        await expect(
          frame.locator(`.group-header[title="${cwd}"]`).describe("Retained workspace header"),
        ).toBeVisible();
      }
      expect(host.listWorkspaces()).toEqual([]);
      expect(host.piProcesses()).toHaveLength(0);
    });
    await test.step("Restart the extension host and restore headers", async () => {
      await host.restartExtensionHost();
      const frame = await host.sessionFrame();
      for (const cwd of registeredCwds) {
        await expect(
          frame.locator(`.group-header[title="${cwd}"]`).describe("Restored workspace header"),
        ).toBeVisible();
      }
      await expect(frame.locator(".session-row").describe("Restored empty groups")).toHaveCount(0);
      expect(host.listWorkspaces()).toEqual([]);
      expect(host.piProcesses()).toHaveLength(0);
    });
    await test.step("Unregister a retained-only workspace and keep its header removed after restart", async () => {
      const frame = await host.sessionFrame();
      const group = frame
        .locator(`.group-header[title="${host.sessions.A.cwd}"]`)
        .describe("Retained workspace actions");
      await group.click({ button: "right" });
      await frame
        .getByRole("menuitem", { name: "Unregister workspace", exact: true })
        .describe("Remove retained workspace")
        .click();
      await expect(group).toHaveCount(0);
      await host.restartExtensionHost();
      const restored = await host.sessionFrame();
      await expect(
        restored
          .locator(`.group-header[title="${host.sessions.A.cwd}"]`)
          .describe("Removed header"),
      ).toHaveCount(0);
    });
    await test.step("Register the removed cwd again and rediscover its header", async () => {
      host.piMux(["workspace", "register", host.sessions.A.cwd]);
      const frame = await host.sessionFrame();
      await expect(
        frame
          .locator(`.group-header[title="${host.sessions.A.cwd}"]`)
          .describe("Rediscovered header"),
      ).toBeVisible();
      expect(host.piProcesses().filter(({ cwd }) => cwd === host.sessions.A.cwd)).toHaveLength(0);
      await expect
        .poll(() => host.snapshot().folders)
        .toEqual([
          agentsFolder,
          host.sessions.A.cwd,
          host.sessions.B.cwd,
          host.sessions.External.cwd,
        ]);
    });
  },
);

test(
  "Updates the retained session status icon before the list is shown again",
  { annotation: { type: "spec", description: "実行フェーズの表示・一覧の取得状態" } },
  async ({ host }, testInfo) => {
    await host.activateSession("A");
    const frame = await host.sessionFrame();
    const status = frame
      .locator(`[data-session="${host.sessions.A.id}"] .session-status`)
      .describe("Session A status icon");
    const sessionsTab = host.page
      .getByRole("tab", { name: "Agent Kit", exact: true })
      .describe("Sessions sidebar");

    await test.step("Show a running session", async () => {
      host.setSessionPhase("A", "running");
      await expect(status).toHaveAttribute("data-state", "running");
    });
    await test.step("Hide the list and wait for the retained icon to show that approval is needed", async () => {
      await host.page
        .getByRole("tab", { name: /Source Control/ })
        .describe("SCM sidebar")
        .click();
      await expect(sessionsTab).not.toHaveAttribute("aria-selected", "true");
      host.setSessionPhase("A", "waiting-approval");
      await expect(status).toHaveAttribute("data-state", "waiting-approval");
      await expect(status.locator("svg")).toHaveCount(1);
    });
    await test.step("Show the updated icon without a loading screen", async () => {
      await sessionsTab.click();
      await expect(status).toBeVisible();
      await expect(status).toHaveAttribute("data-state", "waiting-approval");
      await expect(frame.locator("#sessions").describe("Session list")).not.toHaveText(
        "Loading sessions…",
      );
      const image = await host.page.screenshot({
        path: testInfo.outputPath("reopened-status.png"),
      });
      await testInfo.attach("Reopened status", { body: image, contentType: "image/png" });
    });
  },
);

test(
  "Shows a terminal reload once in the visible session list",
  { annotation: { type: "spec", description: "実行フェーズの表示" } },
  async ({ host }, testInfo) => {
    await host.activateSession("A");
    const { id } = host.sessions.A;
    const frame = await host.sessionFrame();
    const row = frame.locator(`[data-session="${id}"]`).describe("Reloaded conversation");
    const check = row.locator(".session-status[data-reloaded]").describe("Reload completion check");
    await test.step("Reload via the public CLI and read the matching row", async () => {
      await expect(row).toBeVisible();
      await expect(check).toHaveCount(0);
      expect(host.piMux(["reload", id])).toContain(`reloaded ${id}`);
      await expect(check).toBeVisible();
      await expect(row).toHaveAccessibleDescription(/\bReloaded\b/);
      const screenshotPath = testInfo.outputPath("reload-completion.png");
      await row.screenshot({ path: screenshotPath });
      await testInfo.attach("Reload completion check", {
        path: screenshotPath,
        contentType: "image/png",
      });
    });
    await test.step("Observe the check disappear while the active list keeps the success time", async () => {
      await expect(check).toHaveCount(0, { timeout: 4_000 });
      const running = host
        .listWorkspaces()
        .flatMap(({ sessions }) => sessions)
        .find((session) => session.id === id);
      expect(running?.reloadedAt).toBeGreaterThan(0);
      await expect(row).not.toHaveAttribute("title", /(?:^|\n)Reloaded(?:\n|$)/);
    });
  },
);
