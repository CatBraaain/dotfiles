import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "../support/vscode";

test.use({ withTicketCli: true });

test(
  "Controls the single ticket dispatcher from the Sessions body",
  { annotation: { type: "spec", description: "E2E-19" } },
  async ({ host }, testInfo) => {
    const ticket = join(host.directory, "bin/ticket");
    const home = host.env.HOME;
    const store = join(home, ".agents/tickets/alpha");
    mkdirSync(store, { recursive: true });
    mkdirSync(join(home, ".agents/tickets/beta"), { recursive: true });
    mkdirSync(join(home, "projects/alpha"), { recursive: true });
    writeFileSync(join(store, "existing.md"), "---\nstatus: open\n---\n# Existing\n");
    mkdirSync(dirname(host.tmuxSocket), { recursive: true });
    host.tmux([
      "new-session",
      "-d",
      "-s",
      "handle_existing",
      "-e",
      "TICKET_DISPATCH_PROJECT=alpha",
      "-e",
      "TICKET_DISPATCH_ROLE=pi",
      "-e",
      "TICKET_DISPATCH_ID=existing",
      "sleep 600",
    ]);
    const listTmuxSessions = () =>
      host.tmux(["list-sessions", "-F", "#{session_name}"]).trim().split("\n");
    const ticketDispatch = (...args: string[]) =>
      execFileSync(ticket, ["dispatch", ...args], { cwd: home, env: host.env, encoding: "utf8" });
    const status = () => JSON.parse(ticketDispatch("status", "--json"));
    const dispatcherId = () =>
      host.tmux(["display-message", "-p", "-t", "ticket_dispatch_all", "#{session_id}"]).trim();

    const frame = await host.sessionFrame();
    const start = frame
      .getByRole("button", { name: "Start Ticket Dispatch", exact: true })
      .describe("Start dispatch");
    const stop = frame
      .getByRole("button", {
        name: "Stop New Ticket Dispatch (Running Agents Continue)",
        exact: true,
      })
      .describe("Stop dispatch");
    const settings = frame
      .getByRole("dialog", { name: "Ticket Dispatch settings" })
      .describe("Dispatch settings");
    const concurrent = settings
      .getByRole("slider", { name: "Concurrent tickets" })
      .describe("Concurrent tickets slider");
    const reload = frame
      .getByRole("button", { name: "Reload All Pi Sessions", exact: true })
      .describe("Reload all sessions");
    const color = (element: Element) => getComputedStyle(element).color;

    async function capture(name: string, filename: string): Promise<void> {
      const path = testInfo.outputPath(filename);
      await host.page.locator(".part.sidebar").screenshot({ path });
      await testInfo.attach(name, { path, contentType: "image/png" });
    }

    const piMux = join(host.directory, "bin/pi-mux");
    renameSync(piMux, `${piMux}.real`);
    writeFileSync(
      piMux,
      `#!/bin/sh
case "$1:$2" in
  inspect:--create-dispatch-worker|inspect:--stop-dispatch-worker)
    pause="$0.$2.pause"
    if [ -f "$pause" ]; then
      : > "$pause.waiting"
      polls=0
      while [ -f "$pause" ] && [ "$polls" -lt 300 ]; do
        sleep 0.1
        polls=$((polls + 1))
      done
      [ ! -f "$pause" ] || exit 1
    fi
    ;;
esac
exec "$0.real" "$@"
`,
      { mode: 0o700 },
    );
    const updating = frame
      .getByRole("button", { name: "Updating Ticket Dispatch…", exact: true })
      .describe("Ticket Dispatch in progress");
    const startError = host.page.getByRole("dialog", { name: /Could not start ticket dispatch/ });

    async function pauseWorkerOperation(
      operation: "create" | "stop",
      trigger: () => Promise<void>,
    ) {
      const pause = `${piMux}.--${operation}-dispatch-worker.pause`;
      const beyondPreviousTimeoutMs = 16_000;
      writeFileSync(pause, "");
      try {
        await trigger();
        await expect.poll(() => existsSync(`${pause}.waiting`)).toBe(true);
        await delay(beyondPreviousTimeoutMs);
        await expect(updating).toBeDisabled({ timeout: 1_000 });
        await expect(startError).toHaveCount(0);
      } finally {
        rmSync(pause, { force: true });
      }
    }

    await test.step("Keep the view title free of actions and place reload right of dispatch", async () => {
      const title = host.page.locator(".part.sidebar .composite.title");
      await expect(
        title.getByRole("button", { name: "Reload All Pi Sessions", exact: true }),
      ).toHaveCount(0);
      await expect(title.getByRole("button", { name: /Ticket Dispatch/ })).toHaveCount(0);
      await expect(reload).toBeEnabled();
      await expect(start).toBeEnabled();
      const startBox = await start.boundingBox();
      const reloadBox = await reload.boundingBox();
      expect(startBox).not.toBeNull();
      expect(reloadBox).not.toBeNull();
      expect(reloadBox!.x).toBeGreaterThanOrEqual(startBox!.x + startBox!.width);
      expect(Math.abs(reloadBox!.y - startBox!.y)).toBeLessThan(2);
      expect(await start.evaluate(color)).not.toBe(await reload.evaluate(color));
      await capture("Dispatch stopped", "dispatch-stopped.png");
    });

    await test.step("Wait for dispatcher creation when starting with the keyboard", async () => {
      await pauseWorkerOperation("create", () => start.press("Enter"));
      await expect(stop).toBeEnabled();
      await expect(startError).toHaveCount(0);
      expect(await stop.evaluate(color)).toBe(await reload.evaluate(color));
      await expect.poll(listTmuxSessions).toContain("ticket_dispatch_all");
      await capture("Dispatch running", "dispatch-running.png");
    });

    await test.step("Stop with the keyboard without stopping an active ticket", async () => {
      await stop.press("Enter");
      await expect(start).toBeEnabled();
      expect(listTmuxSessions()).not.toContain("ticket_dispatch_all");
      expect(listTmuxSessions()).toContain("handle_existing");
    });

    await test.step("Open and close settings with right-click without starting dispatch", async () => {
      await start.click({ button: "right" });
      await expect(concurrent).toHaveValue("5");
      await expect(start).toHaveAttribute("aria-expanded", "true");
      await start.click({ button: "right" });
      await expect(settings).toBeHidden();
      await expect(start).toHaveAttribute("aria-expanded", "false");
      await expect(start).toBeFocused();
      expect(status().running).toBe(false);
    });

    await test.step("Read external settings, adjust the slider and preserve other values", async () => {
      ticketDispatch(
        "start",
        "--max",
        "4",
        "--include",
        "alpha",
        "--exclude",
        "beta",
        "--status",
        "locked",
      );
      const original = dispatcherId();
      expect(original).toMatch(/^\$\d+$/);
      await start.click();
      await expect(stop).toBeEnabled();
      expect(dispatcherId()).toBe(original);
      await stop.click({ button: "right" });
      await expect(concurrent).toHaveValue("4");
      await expect(settings.getByText(/Include rule.*Included/)).toBeVisible();
      await expect(settings.getByText(/Exclude rule.*Excluded/)).toBeVisible();
      await pauseWorkerOperation("stop", () => concurrent.press("ArrowRight"));
      await expect.poll(status).toMatchObject({
        running: true,
        max: 5,
        include: ["alpha"],
        exclude: ["beta"],
        statuses: ["locked"],
      });
      expect(dispatcherId()).not.toBe(original);
      expect(listTmuxSessions()).toContain("handle_existing");
      await expect(stop).toBeEnabled();
      await expect(startError).toHaveCount(0);
      await concurrent.press("Escape");
      await expect(settings).toBeHidden();
      await expect(stop).toBeFocused();
    });

    await test.step("Changing folders while stopped starts dispatch with the new scope", async () => {
      await stop.click();
      await expect(start).toBeEnabled();
      await start.click({ button: "right" });
      await expect(concurrent).toHaveValue("5");
      await settings.getByRole("combobox", { name: "Folders" }).selectOption("exclude");
      await expect
        .poll(status)
        .toMatchObject({ running: true, max: 5, include: [], exclude: ["beta"] });
      await expect(settings.getByRole("checkbox", { name: "beta" })).toBeChecked();
      await expect(stop).toBeEnabled();
      await capture("Dispatch settings", "dispatch-settings.png");
      await settings.press("Escape");
      await stop.click();
      await expect(start).toBeEnabled();
    });

    await test.step("Distinguish an unavailable status and retry without starting", async () => {
      const savedTicket = `${ticket}.real`;
      renameSync(ticket, savedTicket);
      try {
        writeFileSync(ticket, "#!/bin/sh\necho 'Fixture status unavailable' >&2\nexit 1\n", {
          mode: 0o700,
        });
        await start.click({ button: "right" });
        await expect(concurrent).toBeDisabled();
        await expect(frame.getByRole("button", { name: /status unavailable/ })).toBeDisabled();
        await expect(
          host.page.getByRole("dialog", { name: /Fixture status unavailable/ }),
        ).toBeVisible();
        expect(listTmuxSessions()).not.toContain("ticket_dispatch_all");
      } finally {
        renameSync(savedTicket, ticket);
      }
    });
  },
);
