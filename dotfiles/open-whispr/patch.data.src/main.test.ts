import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "bun:test";
import { parseArguments } from "./main";
import { DEFAULT_MOCK_PORT } from "./mock-stt";

const linux = { platform: "linux", env: { XDG_DATA_HOME: "/xdg" } } as const;
const windows = {
  platform: "win32",
  env: { LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" },
} as const;

describe("open-whispr patch arguments", () => {
  it("uses the platform default asar and the default mock port when options are absent", () => {
    assert.deepEqual(parseArguments(["status"], linux), {
      command: "status",
      asarPath: join("/xdg", "openwhispr", "app", "resources", "app.asar"),
      port: DEFAULT_MOCK_PORT,
    });
    assert.deepEqual(parseArguments(["status"], windows), {
      command: "status",
      asarPath: join(
        windows.env.LOCALAPPDATA,
        "Programs",
        "OpenWhispr",
        "resources",
        "app.asar",
      ),
      port: DEFAULT_MOCK_PORT,
    });
  });

  it("uses the home directory when XDG_DATA_HOME is not absolute", () => {
    const home = join("/home", "example");
    const args = parseArguments(["status"], {
      platform: "linux",
      env: { HOME: home, XDG_DATA_HOME: "relative" },
    });
    assert.equal(
      args.asarPath,
      join(
        home,
        ".local",
        "share",
        "openwhispr",
        "app",
        "resources",
        "app.asar",
      ),
    );
  });

  it("takes the asar path and the mock port from options", () => {
    assert.equal(
      parseArguments(["apply", "--asar", "/x/app.asar"], linux).asarPath,
      "/x/app.asar",
    );
    assert.equal(parseArguments(["mock", "--port", "9000"], linux).port, 9000);
  });

  it("rejects an unknown command, a missing option value, and an out-of-range port", () => {
    assert.throws(() => parseArguments([], linux), /usage/);
    assert.throws(() => parseArguments(["install"], linux), /usage/);
    assert.throws(() => parseArguments(["status", "--asar"], linux), /usage/);
    assert.throws(
      () => parseArguments(["mock", "--port", "70000"], linux),
      /invalid --port/,
    );
  });
});
