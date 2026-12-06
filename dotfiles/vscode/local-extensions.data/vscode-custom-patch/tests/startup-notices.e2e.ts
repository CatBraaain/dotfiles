import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  _electron,
  errors,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from "playwright/test";
import { ensureWorkbenchBundle } from "../src/workbench-bundle.ts";

const cachedInstall = join(
  homedir(),
  ".cache/agent-kit-screenshots/vscode-1.138.0/VSCode-linux-x64",
);
const startupNotice =
  /using the installed Custom Patch|Custom scripts patch (?:updated|removed)\. Restart/i;

async function runCommand(page: Page, title: string) {
  await page.keyboard.press("F1");
  const palette = page.locator(".quick-input-widget input").describe("Command Palette");
  await palette.fill(`>${title}`);
  await page.getByRole("option", { name: title }).click();
}

async function notificationCenter(page: Page) {
  await page.locator('[id="status.notifications"]').describe("Show notifications").click();
  const center = page.locator(".notifications-center").describe("Notification Center");
  await expect(center).toBeVisible();
  return center;
}

async function fileState(path: string) {
  const { ino, mtimeNs } = await stat(path, { bigint: true });
  return {
    path,
    ino,
    mtimeNs,
    sha256: createHash("sha256")
      .update(await readFile(path))
      .digest("hex"),
  };
}

test("REQUIREMENTS.md: a pre-applied patch works without restart notices from the first launch", async () => {
  const info = test.info();
  expect(process.platform).toBe("linux");
  const directory = await mkdtemp(join(tmpdir(), "custom-patch-e2e-"));
  const install = join(directory, "VSCode-linux-x64");
  const appRoot = join(install, "resources/app");
  const code = join(install, "code");
  const appOut = join(appRoot, "out");
  const workbenchFiles = [
    join(appOut, "vs/workbench/workbench.desktop.main.js"),
    join(appOut, "vs/code/electron-browser/workbench/workbench.html"),
  ];
  const workspace = join(directory, "workspace");
  const profile = join(directory, "profile");
  const home = join(directory, "home");
  const args = [
    `--user-data-dir=${profile}`,
    `--extensions-dir=${join(directory, "extensions")}`,
    "--locale=en",
  ];
  const env = {
    HOME: home,
    PATH: process.env.PATH!,
    DISPLAY: process.env.DISPLAY!,
    XAUTHORITY: process.env.XAUTHORITY!,
  };

  async function withWorkbench(observe: (page: Page, app: ElectronApplication) => Promise<void>) {
    const app = await _electron.launch({
      executablePath: code,
      cwd: home,
      env,
      args: [
        ...args,
        "--no-sandbox",
        "--skip-welcome",
        "--skip-release-notes",
        "--disable-workspace-trust",
        "--new-window",
        workspace,
      ],
    });
    let appClosed = false;
    app.once("close", () => {
      appClosed = true;
    });
    try {
      const page = await app.firstWindow();
      await page.locator(".monaco-workbench").waitFor();
      try {
        await observe(page, app);
      } catch (error) {
        if (!page.isClosed()) {
          await info.attach("failed-workbench", {
            body: await page.locator("body").ariaSnapshot(),
            contentType: "text/plain",
          });
        }
        throw error;
      }
    } finally {
      if (!appClosed) await app.close();
    }
  }

  try {
    await test.step("Install the built extension in a private copy of VS Code 1.138.0", async () => {
      await cp(cachedInstall, install, { recursive: true, dereference: true });
      expect(JSON.parse(await readFile(join(appRoot, "package.json"), "utf8")).version).toBe(
        "1.138.0",
      );
      await mkdir(workspace);
      await Promise.all(["aaa.md", "index.md"].map((name) => writeFile(join(workspace, name), "")));
      await mkdir(home);
      await mkdir(join(profile, "User"), { recursive: true });
      await writeFile(
        join(profile, "User/settings.json"),
        JSON.stringify({
          "update.mode": "none",
          "extensions.autoUpdate": false,
          "workbench.startupEditor": "none",
        }),
      );
      const vsix = resolve(__dirname, "../dist/extension.vsix");
      execFileSync(code, [join(appRoot, "out/cli.js"), ...args, "--install-extension", vsix], {
        env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
        cwd: home,
      });
    });

    const preApplied =
      await test.step("Apply the bundled patch to the copied workbench before launching VS Code", async () => {
        const cli = resolve(__dirname, "../dist/cli.js");
        const applied = execFileSync("bun", [cli, "ensure", "--app-out", appOut], {
          env,
          cwd: home,
          encoding: "utf8",
        });
        expect(applied.trim()).toBe("custom scripts patched into workbench");
        return Promise.all(workbenchFiles.map(fileState));
      });

    for (const launch of ["first launch", "first restart", "second restart"]) {
      await test.step(`Check the active patch and startup notices on the ${launch}`, async () => {
        await withWorkbench(async (page) => {
          const names = page
            .locator(".explorer-folders-view .monaco-list-row .label-name")
            .describe("Files in Explorer order");
          await expect(names).toHaveText(["index.md", "aaa.md"]);
          await runCommand(page, "Developer: Show Running Extensions");
          const extension = page
            .locator(".runtime-extensions-editor .extension")
            .filter({ hasText: /VSCode Custom Patch|catbraaain\.vscode-custom-patch/i });
          await expect(
            extension.locator(".activation-time").describe("Completed Custom Patch activation"),
          ).toHaveText(/Activation: \d+ms/);
          const center = await notificationCenter(page);
          const notice = center
            .getByText(startupNotice)
            .describe("Extension reopen or restart notice");
          const noticeObservationMs = 5_000;
          await expect(
            notice.waitFor({ state: "attached", timeout: noticeObservationMs }),
          ).rejects.toThrow(errors.TimeoutError);
          await expect(center).toBeVisible();
          await info.attach(`${launch} notifications`, {
            body: await center.screenshot(),
            contentType: "image/png",
          });
        });
        expect(await Promise.all(workbenchFiles.map(fileState))).toEqual(preApplied);
      });
    }

    await test.step("Relaunch VS Code from the stale workbench notice", async () => {
      expect(ensureWorkbenchBundle(appOut, { sortExplorer: true })).toBe("patched");
      const relaunchMarker = join(directory, "relaunch");
      await withWorkbench(async (page, app) => {
        await app.evaluate(({ app }, marker) => {
          app.relaunch = () =>
            process.getBuiltinModule("node:fs")!.writeFileSync(marker, "relaunch");
        }, relaunchMarker);
        const announcement = page
          .getByRole("alert")
          .filter({ hasText: "This window is not using the installed Custom Patch." })
          .describe("Stale workbench announcement");
        await expect(announcement).toHaveCount(1);
        const center = await notificationCenter(page);
        const restart = center
          .getByRole("button", { name: "Relaunch VS Code" })
          .describe("Relaunch action");
        await expect(restart).toBeVisible();
        await info.attach("stale-workbench notice", {
          body: await center.screenshot(),
          contentType: "image/png",
        });
        const closed = app.waitForEvent("close");
        await restart.click();
        await closed;
        expect(await readFile(relaunchMarker, "utf8")).toBe("relaunch");
      });
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
