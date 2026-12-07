import { execFileSync } from "node:child_process";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Page } from "playwright/test";
import { expect, test } from "../support/vscode";
import { UNTITLED_TITLE_TEMPLATE } from "../../src/folder-sync";

function fixtureGit(host: { directory: string }, cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: join(host.directory, "home"),
      GIT_CONFIG_NOSYSTEM: "1",
    },
  }).trim();
}

test(
  "本体リポジトリの worktree を作成・削除すると workspaceFolders に反映する",
  { annotation: { type: "spec", description: "E2E-17" } },
  async ({ host }, testInfo) => {
    const main = host.sessions.A.cwd;
    const external = join(host.directory, "external");
    const worktree = join(host.directory, "wt-fixture-new");
    const agentsWorkspace = join(host.directory, "home", ".agents", "workspace");
    const baseline = [agentsWorkspace, main, host.sessions.B.cwd, external];

    await test.step("Show the Explorer to observe workspaceFolders", async () => {
      await host.page.keyboard.press("Control+Shift+E");
      await expect(host.page.locator(".explorer-viewlet").describe("Explorer view")).toBeVisible();
    });

    await test.step("Sync the registered workspaces and the existing worktrees into workspaceFolders", async () => {
      await expect.poll(() => host.snapshot().folders).toEqual(baseline);
    });

    await test.step("Scramble the managed folder order and observe the sync restoring it without closing tabs", async () => {
      await host.openTextFile(join("worktree/project-b", "same.txt"));
      await host.swapLastTwoFolders();
      await expect
        .poll(() => host.snapshot().folders.slice(-2))
        .toEqual([external, host.sessions.B.cwd]);
      // The next sync reorders the managed folders back into the pi-mux
      // list order and keeps the editor tab open.
      await expect.poll(() => host.snapshot().folders, { timeout: 20_000 }).toEqual(baseline);
      await expect
        .poll(() => host.snapshot().tabs.some((tab) => tab.uri?.endsWith("same.txt")))
        .toBe(true);
    });

    await test.step("Create a worktree of the main repository and observe the managed folder", async () => {
      const registeredBefore = host
        .listWorkspaces()
        .map(({ cwd }) => cwd)
        .sort();
      fixtureGit(host, main, ["worktree", "add", "-b", "fixture-new", worktree]);
      const row = host.page
        .locator(".explorer-viewlet .monaco-list-row", { hasText: "fixture-new" })
        .describe("Added worktree folder row");
      await expect(row).toBeVisible();
      // The new worktree is not a pi-mux workspace, so it takes the
      // worktree position directly after its main repository, before the
      // registered worktree workspaces at their pi-mux list positions.
      await expect
        .poll(() => host.snapshot().folders)
        .toEqual([agentsWorkspace, main, worktree, host.sessions.B.cwd, external]);
      // The worktree is a workspaceFolders entry only; pi-mux keeps the
      // same registration.
      expect(
        host
          .listWorkspaces()
          .map(({ cwd }) => cwd)
          .sort(),
      ).toEqual(registeredBefore);
      await testInfo.attach("Worktree added", {
        body: await host.page.screenshot({ path: testInfo.outputPath("worktree-added.png") }),
        contentType: "image/png",
      });
    });

    await test.step("Remove the worktree and observe the managed folder removal", async () => {
      fixtureGit(host, main, ["worktree", "remove", worktree]);
      await expect(
        host.page
          .locator(".explorer-viewlet .monaco-list-row", { hasText: "fixture-new" })
          .describe("Removed worktree folder row"),
      ).toBeHidden();
      await expect.poll(() => host.snapshot().folders).toEqual(baseline);
      await testInfo.attach("Worktree removed", {
        body: await host.page.screenshot({ path: testInfo.outputPath("worktree-removed.png") }),
        contentType: "image/png",
      });
    });
  },
);

test.describe("folder-mode startup", () => {
  test.use({ folderMode: true });

  test(
    "Keeping the current window preserves the browsing folder and open tab",
    { annotation: { type: "spec", description: "E2E-18" } },
    async ({ host }) => {
      const openedFolder = dirname(host.browsingFile);
      const browsingFileUri = pathToFileURL(host.browsingFile).href;
      const dialog = reopenDialog(host.page);

      await test.step("Wait for the startup confirmation with the browsing file open", async () => {
        await expect(dialog).toBeVisible();
        await expect.poll(() => host.snapshot().folders).toEqual([openedFolder]);
        await expect.poll(() => host.snapshot().activeEditor).toBe(browsingFileUri);
      });

      await test.step("Keep the current window and inspect its Explorer and editor", async () => {
        const titleBefore = await host.page.title();
        const workspaceTitleBefore = host.snapshot().windowTitle?.workspaceValue;
        await dialog.getByRole("button", { name: "Keep Current Window", exact: true }).click();
        await expect(dialog).toBeHidden();
        await host.page.keyboard.press("Control+Shift+E");
        const browsingFileName = basename(host.browsingFile);
        const browsingFileRow = host.page
          .getByRole("tree", { name: "Files Explorer" })
          .getByRole("treeitem", { name: browsingFileName, exact: true })
          .describe("Browsing file in Explorer");
        const browsingTab = host.page
          .getByRole("tab", { name: browsingFileName, exact: true })
          .describe("Open browsing file tab");
        await expect(browsingFileRow).toBeVisible();
        await expect(browsingTab).toBeVisible();
        await expect(host.page).toHaveTitle(titleBefore);
        await expect.poll(() => host.snapshot().folders).toEqual([openedFolder]);
        expect(host.snapshot().workspaceFileScheme).toBeUndefined();
        expect(host.snapshot().windowTitle?.workspaceValue).toBe(workspaceTitleBefore);
      });
    },
  );

  test(
    "Reopening replaces the browsing folder in the same window and starts Agent Kit sync",
    { annotation: { type: "spec", description: "E2E-18" } },
    async ({ host }, testInfo) => {
      const dialog = reopenDialog(host.page);
      const agentsWorkspace = join(host.directory, "home", ".agents", "workspace");
      const syncedFolders = [
        agentsWorkspace,
        host.sessions.A.cwd,
        host.sessions.B.cwd,
        host.sessions.External.cwd,
      ];
      const agentsWindowTitle = "[Extension Development Host] Visual Studio Code";

      await test.step("Accept the startup confirmation while browsing a different folder", async () => {
        await expect(dialog).toBeVisible();
        await expect.poll(() => host.snapshot().folders).toEqual([dirname(host.browsingFile)]);
        await dialog.getByRole("button", { name: "Reopen", exact: true }).click();
      });

      await test.step("Inspect the same window after it opens and syncs the Agent Kit workspace", async () => {
        await expect.poll(() => host.snapshot().folders).toEqual(syncedFolders);
        await expect.poll(() => host.snapshot().workspaceFileScheme).toBe("untitled");
        await expect
          .poll(() => host.snapshot().windowTitle?.workspaceValue)
          .toBe(UNTITLED_TITLE_TEMPLATE);
        expect(host.app.windows()).toEqual([host.page]);
        await expect(host.page).toHaveTitle(agentsWindowTitle);
        await testInfo.attach("After promotion", {
          body: await host.page.screenshot({ path: testInfo.outputPath("after-promotion.png") }),
          contentType: "image/png",
        });
      });
    },
  );
});

function reopenDialog(page: Page) {
  return page
    .getByRole("dialog")
    .filter({ hasText: "Reopen this window as the Agent Kit workspace?" })
    .describe("Agent Kit workspace startup confirmation");
}
