import { describe, it, afterEach } from "bun:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { goExecutable, goToolPath, packageName } from "./packages.ts";
import { parseConfig, run, type Runtime } from "./linux.ts";
import type { InstallProfile } from "./marking.ts";

const layeredConfig = `
personal:
  - custom: blender
work:
  - apt: work-only-deb
  - run: work-marker
dev:
  - brew: formula-one
  - apt: installed-deb
  - brew: formula-two
  - run: marker
  - flatpak: installed-app
  - flatpak: missing-app
  - apt: missing-deb
  - brew-cask: cask-one
`;

const legacyConfig = `
work:
  - bun: work-tool
  - apt: missing-deb
personal:
  - bun: personal-tool
`;

const stateReads = [
  "brew info --json=v2 --installed",
  "bun pm ls -g",
  "cargo install --list",
  "flatpak list --user --app --columns=application",
  "npm prefix --global",
  "npm ls -g --prefix /prefix --depth=0 --json",
  "uv tool list",
];
const blenderLinkLookup = "readlink /usr/local/bin/blender";
const blenderDirLookup =
  "bash -c find /opt -maxdepth 1 -type d -regex '.*/blender-[0-9]+\\.[0-9]+\\.[0-9]+-linux-x64'";
const blenderTarget = "/opt/blender-4.5.0-linux-x64/blender";

const brewCaskRemoval = "env HOMEBREW_NO_AUTOREMOVE=1 brew uninstall --cask extra-cask";
const brewRemoval = "env HOMEBREW_NO_AUTOREMOVE=1 brew uninstall --formula extra-formula";

function formula(name: string, ...dependencies: string[]) {
  return {
    name,
    installed: [{ runtime_dependencies: dependencies.map((full_name) => ({ full_name })) }],
  };
}

function mockRuntime(execute: Runtime["execute"] = () => {}) {
  const calls: string[] = [];
  const logs: string[] = [];
  const errors: string[] = [];
  const listings = new Map([
    [
      "brew info --json=v2 --installed",
      JSON.stringify({
        formulae: [formula("extra-formula")],
        casks: [{ token: "extra-cask", depends_on: {} }],
      }),
    ],
    ["bun pm ls -g", "/bun/global node_modules (0 installed)"],
    ["npm prefix --global", "/prefix"],
    ["npm ls -g --prefix /prefix --depth=0 --json", "{}"],
  ]);
  const runtime: Runtime = {
    hasStore: () => true,
    which(command) {
      if (command === "go" && !listings.has("go env -json GOPATH GOBIN")) return null;
      return `/bin/${command}`;
    },
    query(command) {
      const line = command.join(" ");
      calls.push(line);
      const name = command.at(-1);
      if (command[0] === "dpkg-query") {
        if (name === "installed-deb") return { status: 0, stdout: "installed", stderr: "" };
        return { status: 1, stdout: "", stderr: `dpkg-query: no packages found matching ${name}` };
      }
      if (command[0] === "flatpak") {
        if (name === "installed-app")
          return { status: 0, stdout: "app/installed-app/x86_64/stable", stderr: "" };
        return { status: 1, stdout: "", stderr: `error: ${name} not installed` };
      }
      const output = listings.get(line);
      if (output) return { status: 0, stdout: output, stderr: "" };
      return { status: 1, stdout: "", stderr: `${name}: not a Go executable` };
    },
    execute(command, options) {
      calls.push(command.join(" "));
      execute(command, options);
    },
    output(command) {
      const line = command.join(" ");
      calls.push(line);
      return listings.get(line) ?? "";
    },
    outputAllowFailure(command) {
      const line = command.join(" ");
      calls.push(line);
      if (line === blenderLinkLookup) return blenderTarget;
      return "";
    },
    succeeds(command) {
      const line = command.join(" ");
      calls.push(line);
      return false;
    },
    log: (message) => logs.push(message),
    error: (message) => errors.push(message),
  };
  return { runtime, calls, logs, errors, listings };
}

function invoke(
  command: "diff" | "sync",
  profile: InstallProfile,
  source: string,
  runtime: Runtime,
) {
  return run(
    [command],
    async () => source,
    runtime,
    async () => `INSTALL_PROFILE=${profile}`,
  );
}

describe("Linux install profile configuration", () => {
  it("defines 75 dev entries, 19 work additions and three personal additions", async () => {
    const { dev, work, personal } = parseConfig(
      await Bun.file(new URL("./linux.install.yaml", import.meta.url)).text(),
    );
    assert.equal(dev.length, 75);
    assert.equal(work.length, 19);
    assert.ok(dev.some((entry) => entry.key === "brew" && entry.value === "gh"));
    assert.deepEqual(personal, [
      { key: "custom", value: "blender" },
      { key: "custom", value: "musescore" },
      { key: "custom", value: "surge-xt" },
    ]);
  });

  it("accepts a config with only a dev list", async () => {
    const { runtime, calls, logs } = mockRuntime();
    assert.equal(await invoke("diff", "dev", "dev: [{ bun: dev-tool }]", runtime), 0);
    assert.deepEqual(calls, stateReads);
    assert.deepEqual(logs, [
      "install profile: dev",
      "remove brew-cask: extra-cask",
      "remove brew: extra-formula",
      "install / update bun: dev-tool",
    ]);
  });

  it.each([
    ["legacy", legacyConfig],
    ["empty dev list", "dev: []\nwork: [{ apt: work-only-deb }]"],
    ["all lists empty", "dev: []\nwork: []\npersonal: []"],
    ["malformed YAML", "dev: [{ apt:"],
    ["non-list dev value", "dev: { apt: one }"],
    ["multiple entry keys", "dev: [{ apt: one, brew: two }]"],
    ["unknown manager", "dev: [{ unknown: one }]"],
    ["nested dev wrapper", "dev: [{ apt: one }]\nwork: [{ dev: { apt: two } }]"],
  ])("rejects %s dev configuration before host operations", async (_name, source) => {
    for (const command of ["sync", "diff"] as const) {
      const { runtime, calls, errors } = mockRuntime();
      assert.equal(await invoke(command, "dev", source, runtime), 1);
      assert.deepEqual(calls, []);
      assert.match(errors[0] ?? "", /^config error:/);
    }
  });
});

describe("Linux OpenDesign install", () => {
  it("makes the installed vp available to subsequent commands", async () => {
    const { dev, work } = parseConfig(
      await Bun.file(new URL("./linux.install.yaml", import.meta.url)).text(),
    );
    const entries = [...dev, ...work];
    const vitePlus = entries.findIndex(
      (entry) => entry.key === "custom" && entry.value === "vite-plus",
    );
    assert.ok(
      vitePlus >= 0 && vitePlus < entries.findIndex((entry) => entry.value === "opendesign"),
    );

    const path = process.env.PATH;
    const home = process.env.VP_HOME || `${process.env.HOME}/.vite-plus`;
    let nextPath: string | undefined;
    const { runtime, calls } = mockRuntime((command) => {
      if (command.at(-1)?.endsWith("vp --version")) nextPath = process.env.PATH;
    });
    try {
      process.env.PATH = "/usr/bin";
      const source = "dev: [{ custom: vite-plus }, { run: vp --version }]";
      assert.equal(await invoke("sync", "dev", source, runtime), 0);
      assert.ok(calls.some((call) => call.endsWith("curl -fsSL https://vite.plus | bash")));
      assert.equal(nextPath, `${home}/bin:/usr/bin`);
    } finally {
      process.env.PATH = path;
    }
  });

  it("uses Node 24's Corepack for both builds and the launcher", async () => {
    const { runtime, calls } = mockRuntime();
    assert.equal(await invoke("sync", "dev", "dev: [{ custom: opendesign }]", runtime), 0);

    const pnpm = "vp env exec --node 24 -- corepack pnpm";
    assert.ok(calls.some((call) => call.endsWith(`${pnpm} install`)));
    assert.ok(calls.some((call) => call.endsWith(`${pnpm} --filter @open-design/web build`)));
    assert.ok(calls.some((call) => call.includes(`exec ${pnpm} exec od "$@"`)));
  });
});

describe("Linux Playwright browser install", () => {
  it.each(["dev", "work", "personal"] as const)(
    "keeps stealthweb installed and only enables browser cache protection in dev (%s)",
    async (profile) => {
      const source = await Bun.file(new URL("./linux.install.yaml", import.meta.url)).text();
      const { runtime, logs } = mockRuntime();
      const output = runtime.output;
      runtime.output = (command) =>
        command.join(" ") === "uv tool list"
          ? "stealthweb v0.1.0\n- stealthweb\n- sweb"
          : output(command);
      assert.equal(await invoke("diff", profile, source, runtime), 0);
      assert.ok(!logs.includes("remove uv: stealthweb"));
      assert.deepEqual(
        logs.filter((line) => line.startsWith("install / update bun: @playwright/cli")),
        [],
      );
      const browserInstall = "uvx playwright install chrome-for-testing";
      const pythonInstall =
        "uv python install 3.15 --default --preview-features python-install-default && uv python upgrade";
      const uvInstall = logs.indexOf("install / update brew: uv");
      const stealthwebInstall = logs.indexOf(
        "install / update uv: stealthweb @ git+https://github.com/CatBraaain/stealthweb",
      );
      assert.ok(uvInstall >= 0 && uvInstall < stealthwebInstall);
      assert.ok(
        uvInstall >= 0 && uvInstall < logs.findIndex((line) => line.endsWith(browserInstall)),
      );
      const runCalls = logs.filter((line) => line.startsWith("run: "));
      assert.deepEqual(
        runCalls,
        [
          "rustup update stable",
          pythonInstall,
          "rustup target add x86_64-pc-windows-gnu",
          browserInstall,
        ].map((command) =>
          profile === "dev"
            ? `run: export PLAYWRIGHT_SKIP_BROWSER_GC=1; ${command}`
            : `run: ${command}`,
        ),
      );
    },
  );
});

describe.each(["work", "personal"] as const)("Linux %s layered profile", (profile) => {
  it("runs all selected APT entries first, then processes the selected lists in order", async () => {
    const source = `
personal:
  - run: personal-marker
work:
  - apt: work-only-deb
  - run: work-marker
dev:
  - run: dev-marker
  - apt: missing-deb
`;
    const { runtime, calls } = mockRuntime();
    assert.equal(await invoke("sync", profile, source, runtime), 0);
    assert.deepEqual(calls, [
      "sudo -v",
      "dpkg-query -W -f=${db:Status-Status} missing-deb",
      "dpkg-query -W -f=${db:Status-Status} work-only-deb",
      "sudo apt update",
      "sudo apt install -y missing-deb work-only-deb",
      "bash -c dev-marker",
      "bash -c work-marker",
      ...(profile === "personal" ? ["bash -c personal-marker"] : []),
      ...stateReads,
      brewCaskRemoval,
      brewRemoval,
      ...(profile === "work"
        ? [blenderLinkLookup, "sudo rm /usr/local/bin/blender", blenderDirLookup]
        : []),
    ]);
  });

  it("shows only the selected lists in order", async () => {
    const { runtime, logs } = mockRuntime();
    assert.equal(await invoke("diff", profile, layeredConfig, runtime), 0);
    assert.deepEqual(logs, [
      `install profile: ${profile}`,
      "remove brew-cask: extra-cask",
      "remove brew: extra-formula",
      "install / update brew: formula-one",
      "install / update brew: formula-two",
      "run: marker",
      "install / update flatpak: missing-app",
      "install / update apt: missing-deb",
      "install / update brew-cask: cask-one",
      "install / update apt: work-only-deb",
      "run: work-marker",
      profile === "personal" ? "custom: blender" : "remove custom: blender",
    ]);
  });
});

describe("Linux dev profile", () => {
  it("installs selected entries before removing undeclared packages", async () => {
    const { runtime, calls, errors } = mockRuntime();
    assert.equal(await invoke("sync", "dev", layeredConfig, runtime), 0);
    assert.deepEqual(errors, []);
    assert.deepEqual(calls, [
      "sudo -v",
      "dpkg-query -W -f=${db:Status-Status} installed-deb",
      "dpkg-query -W -f=${db:Status-Status} missing-deb",
      "sudo apt update",
      "sudo apt install -y --no-remove -- missing-deb",
      "env HOMEBREW_NO_ENV_HINTS=1 HOMEBREW_NO_INSTALL_CLEANUP=1 brew install --quiet formula-one formula-two",
      "bash -c export PLAYWRIGHT_SKIP_BROWSER_GC=1; marker",
      "flatpak info --user --show-ref installed-app",
      "flatpak info --user --show-ref missing-app",
      "flatpak remote-add --if-not-exists --user flathub https://dl.flathub.org/repo/flathub.flatpakrepo",
      "flatpak install -y --user --app flathub missing-app",
      "env HOMEBREW_NO_ENV_HINTS=1 HOMEBREW_NO_INSTALL_CLEANUP=1 brew install --quiet --cask cask-one",
      ...stateReads,
      brewCaskRemoval,
      brewRemoval,
    ]);
  });

  it("continues after APT rejects an install requiring removal", async () => {
    const { runtime, calls, errors } = mockRuntime((command) => {
      if (command[0] === "sudo" && command[2] === "install") {
        assert.ok(command.includes("--no-remove"));
        throw new Error("packages need to be removed");
      }
    });
    assert.equal(await invoke("sync", "dev", layeredConfig, runtime), 1);
    assert.deepEqual(errors, [
      "install apt: installed-deb missing-deb: packages need to be removed",
    ]);
    assert.ok(calls.includes("bash -c export PLAYWRIGHT_SKIP_BROWSER_GC=1; marker"));
  });

  it("reports removals before selected install, update and run plans", async () => {
    const { runtime, calls, logs } = mockRuntime();
    assert.equal(await invoke("diff", "dev", layeredConfig, runtime), 0);
    assert.deepEqual(calls, [
      ...stateReads,
      "dpkg-query -W -f=${db:Status-Status} installed-deb",
      "flatpak info --user --show-ref installed-app",
      "flatpak info --user --show-ref missing-app",
      "dpkg-query -W -f=${db:Status-Status} missing-deb",
    ]);
    assert.deepEqual(logs, [
      "install profile: dev",
      "remove brew-cask: extra-cask",
      "remove brew: extra-formula",
      "install / update brew: formula-one",
      "install / update brew: formula-two",
      "run: export PLAYWRIGHT_SKIP_BROWSER_GC=1; marker",
      "install / update flatpak: missing-app",
      "install / update apt: missing-deb",
      "install / update brew-cask: cask-one",
    ]);
  });

  it.each(["diff", "sync"] as const)(
    "rejects a selected personal-only handler in %s",
    async (command) => {
      const { runtime, calls, logs, errors } = mockRuntime();
      const source = "dev: [{ custom: blender }]";
      assert.equal(await invoke(command, "dev", source, runtime), 1);
      assert.deepEqual(
        calls,
        command === "sync" ? ["sudo -v", ...stateReads, brewCaskRemoval, brewRemoval] : stateReads,
      );
      assert.deepEqual(
        logs,
        command === "sync"
          ? ["install profile: dev"]
          : ["install profile: dev", "remove brew-cask: extra-cask", "remove brew: extra-formula"],
      );
      assert.deepEqual(errors, ["personal-only custom handler in dev config: blender"]);
    },
  );
});

describe.each(["work", "personal"] as const)("Linux legacy %s profile", (profile) => {
  it("keeps install and removal phases in order", async () => {
    const { runtime, calls } = mockRuntime();
    assert.equal(await invoke("sync", profile, legacyConfig, runtime), 0);
    const bunPackages = profile === "personal" ? "work-tool personal-tool" : "work-tool";
    assert.deepEqual(calls, [
      "sudo -v",
      "dpkg-query -W -f=${db:Status-Status} missing-deb",
      "sudo apt update",
      "sudo apt install -y missing-deb",
      `bun add -g --silent ${bunPackages}`,
      ...stateReads,
      brewCaskRemoval,
      brewRemoval,
      ...(profile === "work"
        ? [blenderLinkLookup, "sudo rm /usr/local/bin/blender", blenderDirLookup]
        : []),
    ]);
  });

  it("keeps removal, install and personal handler plans in order", async () => {
    const { runtime, calls, logs } = mockRuntime();
    assert.equal(await invoke("diff", profile, legacyConfig, runtime), 0);
    assert.deepEqual(calls, [
      ...stateReads,
      "dpkg-query -W -f=${db:Status-Status} missing-deb",
      ...(profile === "work" ? [blenderLinkLookup] : []),
    ]);
    assert.deepEqual(logs, [
      `install profile: ${profile}`,
      "remove brew-cask: extra-cask",
      "remove brew: extra-formula",
      "install / update bun: work-tool",
      "install / update apt: missing-deb",
      profile === "work" ? "remove custom: blender" : "install / update bun: personal-tool",
    ]);
  });
});

describe("Linux declarative managers", () => {
  it("leaves a fresh home and custom Bun directories unchanged in diff", () => {
    const base = "/tmp/work/dotfiles";
    mkdirSync(base, { recursive: true });
    const home = mkdtempSync(join(base, "linux-bun-"));
    try {
      const bin = join(home, "bin");
      const cwd = join(home, "project");
      mkdirSync(cwd);
      mkdirSync(bin);
      symlinkSync(process.execPath, join(bin, "bun"));
      for (const name of ["cargo", "flatpak"])
        writeFileSync(join(bin, name), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      const script = `import {run} from ${JSON.stringify(join(import.meta.dir, "linux.ts"))};
      process.exitCode=await run(["diff"],async()=>"dev: [{bun: demo}]",undefined,async()=>"INSTALL_PROFILE=dev");`;
      for (const options of [
        {},
        { BUN_INSTALL: join(home, "install") },
        { BUN_INSTALL_GLOBAL_DIR: join(home, "custom") },
        { XDG_CACHE_HOME: join(home, "cache") },
        { XDG_CONFIG_HOME: home },
      ]) {
        if (options.XDG_CONFIG_HOME)
          writeFileSync(join(home, ".bunfig.toml"), '[install]\nglobalDir="test-global"\n');
        const before = readdirSync(home, { recursive: true });
        const result = Bun.spawnSync([process.execPath, "-e", script], {
          cwd,
          env: { HOME: home, PATH: bin, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0", ...options },
        });
        assert.equal(result.exitCode, 0, result.stderr.toString());
        assert.match(result.stdout.toString(), /install \/ update bun: demo/);
        assert.deepEqual(readdirSync(home, { recursive: true }), before);
      }
      const global = join(home, "test-global");
      mkdirSync(global);
      rmSync(join(bin, "bun"));
      writeFileSync(
        join(bin, "bun"),
        `#!/bin/sh
printf '%s\\n' '${global} node_modules (1 installed)' '└── stale@1'
`,
        { mode: 0o755 },
      );
      const result = Bun.spawnSync([process.execPath, "-e", script], {
        cwd,
        env: { HOME: home, PATH: bin, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
      });
      assert.equal(result.exitCode, 0, result.stderr.toString());
      assert.match(result.stdout.toString(), /remove bun: stale/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("uses Cargo home and ignores local install roots in the project and its ancestors", () => {
    const base = "/tmp/work/dotfiles";
    mkdirSync(base, { recursive: true });
    const home = mkdtempSync(join(base, "linux-cargo-"));
    try {
      const bin = join(home, "bin");
      const cargoHome = join(home, ".cargo");
      const project = join(home, "project");
      const cwd = join(project, "sub");
      for (const dir of [bin, cargoHome, join(project, ".cargo"), join(cwd, ".cargo")])
        mkdirSync(dir, { recursive: true });
      for (const dir of [project, cwd])
        writeFileSync(join(dir, ".cargo", "config.toml"), '[install]\nroot = "other/"\n');
      writeFileSync(join(bin, "cargo"), "#!/bin/sh\nprintf 'extra v1.0.0:\\n    tool\\n'\n", {
        mode: 0o755,
      });
      const script = `import {run} from ${JSON.stringify(join(import.meta.dir, "linux.ts"))};
      process.exitCode=await run(["diff"],async()=>"dev: [{cargo: demo}]",undefined,async()=>"INSTALL_PROFILE=dev");`;
      for (const root of ["tools/", "user-tools"]) {
        const directory = join(root.endsWith("/") ? home : cwd, root);
        mkdirSync(directory);
        writeFileSync(join(directory, ".crates.toml"), "");
        writeFileSync(join(cargoHome, "config.toml"), `[install]\nroot = "${root}"\n`);
        const result = Bun.spawnSync([process.execPath, "-e", script], {
          cwd,
          env: {
            HOME: home,
            CARGO_HOME: cargoHome,
            PATH: bin,
            BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
          },
        });
        assert.equal(result.exitCode, 0, result.stderr.toString());
        assert.match(result.stdout.toString(), /remove cargo: extra/);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("uses the same removal order for empty declarations in sync and diff", async () => {
    for (const command of ["sync", "diff"] as const) {
      const { runtime, calls, logs, listings } = mockRuntime();
      listings.set(
        "bun pm ls -g",
        "/bun/global node_modules (10 installed)\n├── @scope/pkg@1.0.0\n└── bar@2",
      );
      listings.set(
        "cargo install --list",
        "tool v1.0.0 (https://example.com/tool#abcdef):\n    exe",
      );
      listings.set(
        "flatpak list --user --app --columns=application",
        "org.example.App\norg.example.Other",
      );
      listings.set(
        "npm ls -g --prefix /prefix --depth=0 --json",
        JSON.stringify({
          dependencies: {
            npm: { version: "11" },
            corepack: { version: "1" },
            npx: { version: "2" },
            other: { version: "1" },
          },
        }),
      );
      listings.set("uv tool list", "My_tool v1.0\n- executable");
      const source = "dev: [{run: marker}]\nwork: [{bun: bar}, {npm: other}]";
      assert.equal(await invoke(command, "dev", source, runtime), 0);
      if (command === "sync") {
        assert.deepEqual(calls, [
          "sudo -v",
          "bash -c export PLAYWRIGHT_SKIP_BROWSER_GC=1; marker",
          ...stateReads,
          brewCaskRemoval,
          brewRemoval,
          "bun remove -g @scope/pkg bar",
          "cargo uninstall tool",
          "flatpak uninstall --user --app --no-related -y org.example.App",
          "flatpak uninstall --user --app --no-related -y org.example.Other",
          "npm uninstall -g --prefix /prefix other",
          "uv tool uninstall my-tool",
        ]);
      } else {
        assert.deepEqual(calls, stateReads);
        assert.deepEqual(logs, [
          "install profile: dev",
          "remove brew-cask: extra-cask",
          "remove brew: extra-formula",
          "remove bun: @scope/pkg",
          "remove bun: bar",
          "remove cargo: tool",
          "remove flatpak: org.example.App",
          "remove flatpak: org.example.Other",
          "remove npm: other",
          "remove uv: my-tool",
          "run: export PLAYWRIGHT_SKIP_BROWSER_GC=1; marker",
        ]);
      }
    }
  });

  it("matches installed names only within each manager and passes complete specs for installation", async () => {
    const { runtime, calls, listings } = mockRuntime();
    listings.set("bun pm ls -g", "/bun/global node_modules (10 installed)\n└── @scope/pkg@1.0.0");
    listings.set("cargo install --list", "tool v1.0.0:\n    exe");
    listings.set("flatpak list --user --app --columns=application", "org.example.App");
    listings.set(
      "npm ls -g --prefix /prefix --depth=0 --json",
      JSON.stringify({
        dependencies: { "@scope/pkg": { version: "1" }, "@scope/npm": { version: "1" } },
      }),
    );
    listings.set("uv tool list", "my-tool v1.0 (from git+https://example.org/repo)\n- exe");
    const source = `
dev:
  - bun: "@scope/pkg@1"
  - cargo: tool@2
  - uv: "My_..tool[foo] @ git+https://example.org/repo"
  - flatpak: org.example.App
  - npm: "@scope/npm@3.0.0"
  - npm: bar
`;
    assert.equal(await invoke("sync", "dev", source, runtime), 0);
    assert.deepEqual(calls, [
      "sudo -v",
      "bun add -g --silent @scope/pkg@1",
      "cargo install --quiet tool@2",
      "uv tool install -q My_..tool[foo] @ git+https://example.org/repo",
      "flatpak info --user --show-ref org.example.App",
      "flatpak remote-add --if-not-exists --user flathub https://dl.flathub.org/repo/flathub.flatpakrepo",
      "flatpak install -y --user --app flathub org.example.App",
      "npm install -g @scope/npm@3.0.0 bar",
      ...stateReads,
      brewCaskRemoval,
      brewRemoval,
      "npm uninstall -g --prefix /prefix @scope/pkg",
    ]);
  });

  it("skips missing managers only when there are no declarations", async () => {
    const { runtime, calls, logs, errors } = mockRuntime();
    runtime.which = () => null;
    assert.equal(await invoke("diff", "dev", "dev: [{run: marker}]", runtime), 0);
    assert.equal(
      await invoke("diff", "dev", "dev: [{brew: jq}, {uv: ruff}, {run: marker}]", runtime),
      1,
    );
    assert.deepEqual(errors, [
      "brew state: brew is not installed",
      "uv state: uv is not installed",
    ]);
    assert.deepEqual(calls, []);
    assert.equal(logs.filter((line) => line.startsWith("run: ")).length, 2);
    assert.equal(
      logs.some((line) => line.startsWith("install / update")),
      false,
    );
  });

  it("rejects malformed inventories without presenting partial plans", async () => {
    const { runtime, calls, logs, listings, errors } = mockRuntime();
    listings.set(
      "brew info --json=v2 --installed",
      JSON.stringify({
        formulae: [formula("extra"), { name: "needed", installed: [{}] }],
        casks: [],
      }),
    );
    listings.set(
      "bun pm ls -g",
      "/bun/global node_modules (2 installed)\n├── extra@1\n└── --all@1",
    );
    listings.set("cargo install --list", "crate v1.0.0:\n    exe\nwarning: bad metadata");
    listings.set("uv tool list", "foo v1\n- exe\nerror: failure");
    listings.set("flatpak list --user --app --columns=application", "org.example.App\n--all");
    listings.set("npm prefix --global", "/prefix\n/other");
    const source =
      "dev: [{brew: jq}, {bun: bar}, {cargo: baz}, {uv: ruff}, {flatpak: org.example.App}, {npm: foo}, {run: ok}]";
    assert.equal(await invoke("diff", "dev", source, runtime), 1);
    assert.equal(errors.length, 6);
    assert.deepEqual(logs, [
      "install profile: dev",
      "run: export PLAYWRIGHT_SKIP_BROWSER_GC=1; ok",
    ]);
    assert.equal(
      calls.some((line) => line.includes("uninstall")),
      false,
    );
  });

  it("records lookup errors and continues with other managers", async () => {
    const { runtime, calls, logs, errors, listings } = mockRuntime();
    const which = runtime.which;
    runtime.which = (command) => {
      if (command === "uv") throw new Error("cannot inspect PATH");
      return which(command);
    };
    listings.set(
      "npm ls -g --prefix /prefix --depth=0 --json",
      '{"dependencies":{"--all":{"version":"1"}}}',
    );
    listings.set("flatpak list --user --app --columns=application", "org.example.App");
    runtime.query = () => ({ status: 1, stdout: "", stderr: "permission denied" });
    assert.equal(
      await invoke(
        "diff",
        "dev",
        "dev: [{apt: hello}, {flatpak: org.example.Other}, {npm: foo}, {uv: bar}, {bun: ok}]",
        runtime,
      ),
      1,
    );
    assert.ok(errors.some((line) => line.includes("cannot inspect PATH")));
    assert.equal(errors.filter((line) => line.includes("permission denied")).length, 2);
    assert.ok(logs.includes("install / update bun: ok"));
    assert.ok(!logs.some((line) => / (apt|flatpak|npm|uv):/.test(line)));
    assert.ok(!calls.some((line) => line.startsWith("sudo")));
  });

  it("does not treat a user runtime as the requested application", async () => {
    const { runtime, logs } = mockRuntime();
    runtime.query = () => ({
      status: 0,
      stdout: "runtime/org.example.App/x86_64/stable",
      stderr: "",
    });
    assert.equal(await invoke("diff", "dev", "dev: [{flatpak: org.example.App}]", runtime), 0);
    assert.ok(logs.includes("install / update flatpak: org.example.App"));
  });

  it("keeps all packages of a manager if its listing fails midway", async () => {
    const { runtime, calls, listings, errors } = mockRuntime();
    listings.set("cargo install --list", "tool v1.0.0:\n    tool\nunknown output");
    listings.set("uv tool list", "extra v1.0\n- extra");
    assert.equal(await invoke("sync", "dev", "dev: [{run: marker}]", runtime), 1);
    assert.match(errors[0]!, /cargo state/);
    assert.ok(!calls.some((line) => line.startsWith("cargo uninstall")));
    assert.ok(calls.includes("uv tool uninstall extra"));
  });

  it("does not remove user apps after a failed Flatpak probe", async () => {
    const { runtime, calls, listings } = mockRuntime();
    listings.set("flatpak list --user --app --columns=application", "org.example.App");
    runtime.query = () => ({ status: 1, stdout: "", stderr: "permission denied" });
    assert.equal(
      await invoke("sync", "dev", "dev: [{flatpak: org.example.Other}, {run: next}]", runtime),
      1,
    );
    assert.ok(calls.includes("bash -c export PLAYWRIGHT_SKIP_BROWSER_GC=1; next"));
    assert.ok(!calls.some((line) => line.startsWith("flatpak ")));
  });

  it("continues with the next uv tool when installation fails", async () => {
    const { runtime, calls } = mockRuntime((command) => {
      if (command.at(-1) === "failed") throw new Error("failed");
    });
    assert.equal(await invoke("sync", "dev", "dev: [{uv: failed}, {uv: ok}]", runtime), 1);
    assert.ok(calls.includes("uv tool install -q ok"));
  });
});

describe("Homebrew dependency retention", () => {
  it.each(["sync", "diff"] as const)(
    "reports only unwanted pinned formulae and retains their dependencies in %s",
    async (command) => {
      const { runtime, calls, logs, errors, listings } = mockRuntime();
      listings.set(
        "brew info --json=v2 --installed",
        JSON.stringify({
          formulae: [
            { ...formula("consumer", "lib"), pinned: true },
            formula("lib", "base"),
            formula("base"),
            { ...formula("declared", "required"), pinned: true },
            { ...formula("required"), pinned: true },
            formula("other"),
          ],
          casks: [],
        }),
      );
      assert.equal(await invoke(command, "dev", "dev: [{brew: declared}]", runtime), 1);
      assert.deepEqual(errors, ["remove brew: consumer is pinned"]);
      assert.deepEqual(
        calls.filter((line) => line.includes("brew uninstall")),
        command === "sync" ? ["env HOMEBREW_NO_AUTOREMOVE=1 brew uninstall --formula other"] : [],
      );
      assert.deepEqual(
        logs.filter((line) => line.startsWith("remove brew:")),
        command === "diff" ? ["remove brew: other"] : [],
      );
    },
  );

  it("separates consumers from dependencies and retains dependencies after a pinned keg fails", async () => {
    for (const pinned of [false, true]) {
      const { runtime, listings, calls } = mockRuntime((command) => {
        if (pinned && command.includes("consumer")) throw new Error("consumer is pinned");
      });
      listings.set(
        "brew info --json=v2 --installed",
        JSON.stringify({
          formulae: [
            formula("consumer", "lib"),
            formula("lib", "base"),
            formula("base"),
            formula("other"),
          ],
          casks: [],
        }),
      );
      assert.equal(await invoke("sync", "dev", "dev: [{run: ok}]", runtime), pinned ? 1 : 0);
      const uninstall = calls.filter((line) => line.includes("brew uninstall"));
      assert.deepEqual(
        uninstall,
        (pinned ? ["other", "consumer"] : ["other", "consumer", "lib", "base"]).map(
          (name) => "env HOMEBREW_NO_AUTOREMOVE=1 brew uninstall --formula " + name,
        ),
      );
    }
  });

  it("keeps transitive cask and runtime dependencies and removes consumers first", async () => {
    const { runtime, logs, listings } = mockRuntime();
    const which = runtime.which;
    runtime.which = (command) =>
      command === "bun" ? "/prefix/Cellar/bun/1/bin/bun" : which(command);
    listings.set(
      "brew info --json=v2 --installed",
      JSON.stringify({
        formulae: [
          formula("consumer", "tap/user/lib"),
          formula("lib"),
          formula("bun", "required"),
          formula("required"),
          formula("bridge", "base"),
          formula("base"),
          formula("cli", "retained"),
          formula("retained"),
        ],
        casks: [
          { token: "app", depends_on: { cask: ["other"] } },
          { token: "other", depends_on: { formula: ["bridge"] } },
        ],
      }),
    );
    assert.equal(await invoke("diff", "dev", "dev: [{brew-cask: app}, {brew: cli}]", runtime), 0);
    assert.deepEqual(
      logs.filter((line) => line.startsWith("remove")),
      ["remove brew: consumer", "remove brew: lib"],
    );
  });

  it("keeps dependencies of casks that failed to uninstall", async () => {
    const { runtime, calls, listings } = mockRuntime((command) => {
      if (command.includes("--cask")) throw new Error("blocked");
    });
    listings.set(
      "brew info --json=v2 --installed",
      JSON.stringify({
        formulae: [formula("other"), formula("lib", "base"), formula("base")],
        casks: [{ token: "extra-cask", depends_on: { formula: ["lib"] } }],
      }),
    );
    assert.equal(await invoke("sync", "dev", "dev: [{run: marker}]", runtime), 1);
    assert.deepEqual(calls.slice(-2), [
      brewCaskRemoval,
      "env HOMEBREW_NO_AUTOREMOVE=1 brew uninstall --formula other",
    ]);
  });
});

describe("Go tool reconciliation", () => {
  const temporaryRoot = "/tmp/work/dotfiles";
  const directories: string[] = [];
  afterEach(() => {
    for (const directory of directories.splice(0))
      rmSync(directory, { recursive: true, force: true });
  });
  function mockGo() {
    mkdirSync(temporaryRoot, { recursive: true });
    const root = mkdtempSync(join(temporaryRoot, "linux-go-"));
    directories.push(root);
    const bin = join(root, "bin");
    const mock = mockRuntime();
    mock.listings.set(
      "go env -json GOPATH GOBIN",
      JSON.stringify({ GOPATH: root + ":/other", GOBIN: "" }),
    );
    function executable(name: string, path?: string) {
      const file = join(bin, name);
      writeFileSync(file, "", { mode: 0o755 });
      if (path)
        mock.listings.set(
          "go version -m " + file,
          `${file}: go1.25\n\tpath\t${path}\n\tmod\texample.org\tv1.0.0`,
        );
    }
    return { ...mock, root, bin, executable };
  }

  it("accepts module roots, plus signs and internal double dots but rejects unsafe paths and patterns", () => {
    for (const name of ["example.org", "example.org/cmd/tool++", "example.org/a..b"]) {
      const binary = name.split("/").at(-1)!;
      assert.equal(goExecutable(name, "linux"), binary);
      assert.equal(goToolPath(binary + ": go1.25\n\tpath\t" + name, binary, "linux"), name);
      assert.equal(goExecutable(name, "win32"), binary + ".exe");
    }
    for (const name of [
      "tool",
      "../bin",
      "example.org/../bin",
      "example.org/...",
      "example.org/a...b",
      "-x.org",
      "example.org/NUL",
      "example.org/name~1",
      "example.org/x\\\\y",
    ])
      assert.throws(() => packageName("go", name), /invalid go package/, name);
  });

  it.each(["sync", "diff"] as const)(
    "keeps the entire inventory after a malformed Go result during %s",
    async (command) => {
      for (const output of [
        "corrupt\n\tpath\texample.org/bad",
        "bad: go1.25\n\tpath\texample.org/bad\n\tpath\texample.org/another",
      ]) {
        const { runtime, bin, executable, calls, listings, logs, errors } = mockGo();
        mkdirSync(bin);
        executable("ok", "example.org/ok");
        executable("bad");
        listings.set("go version -m " + join(bin, "bad"), output);
        assert.equal(await invoke(command, "dev", "dev: [{run: marker}]", runtime), 1);
        assert.match(errors[0]!, /invalid Go build/);
        assert.ok(!calls.some((line) => line.startsWith("rm ")));
        assert.ok(!logs.some((line) => line.startsWith("remove go:")));
      }
    },
  );

  it("allows a missing default directory and adds the latest suffix only when absent", async () => {
    const { runtime, calls } = mockGo();
    assert.equal(
      await invoke(
        "sync",
        "dev",
        "dev: [{go: example.org/one}, {go: example.org/two@latest}]",
        runtime,
      ),
      0,
    );
    assert.ok(calls.includes("go install example.org/one@latest example.org/two@latest"));
    assert.ok(!calls.some((line) => line.startsWith("rm ")));
  });

  it.each(["sync", "diff"] as const)(
    "only removes identified tools and blocks conflicting outputs during %s",
    async (command) => {
      const { runtime, logs, calls, bin, errors, executable } = mockGo();
      mkdirSync(bin);
      executable("tool", "example.org/tool/v2");
      executable("tool.bak", "example.org/tool/v2");
      executable("blocked");
      executable("old", "example.org/old/v10");
      executable("kept", "example.org/kept");
      symlinkSync(join(bin, "old"), join(bin, "link"));
      writeFileSync(join(bin, "note"), "");
      const source = `
dev:
  - go: example.org/tool/v2
  - go: example.org/blocked
  - go: example.org/kept@v1.2.3
work:
  - go: other.org/tool
  - go: example.org/link
`;
      assert.equal(await invoke(command, "work", source, runtime), 1);
      assert.equal(errors.length, 3);
      assert.ok(!calls.some((line) => line.endsWith("/link") || line.endsWith("/note")));
      if (command === "sync") {
        assert.deepEqual(
          calls.filter((line) => line.startsWith("go install") || line.startsWith("rm ")),
          ["go install example.org/kept@v1.2.3", `rm -- ${bin}/old`],
        );
      } else {
        assert.deepEqual(
          logs.filter((line) => line.includes(" go: ")),
          ["remove go: example.org/old/v10", "install / update go: example.org/kept@v1.2.3"],
        );
        assert.ok(!calls.some((line) => line.startsWith("rm ")));
      }
    },
  );

  it("does not delete a tool replaced by an earlier removal", async () => {
    const { runtime, bin, executable, calls, listings, errors } = mockGo();
    mkdirSync(bin);
    executable("old", "example.org/old");
    const execute = runtime.execute;
    runtime.execute = (command) => {
      execute(command);
      if (command.includes("--cask")) listings.delete(`go version -m ${bin}/old`);
    };
    assert.equal(await invoke("sync", "dev", "dev: [{run: marker}]", runtime), 1);
    assert.match(errors[0]!, /Go tools changed/);
    assert.ok(!calls.some((line) => line.startsWith("rm ")));
  });

  it.each(["symlink", "custom"] as const)("refuses deletion for a %s directory", async (kind) => {
    const { runtime, logs, calls, bin, root, listings, errors, executable } = mockGo();
    const target = join(root, "other");
    mkdirSync(target);
    symlinkSync(target, bin);
    if (kind === "custom")
      listings.set("go env -json GOPATH GOBIN", JSON.stringify({ GOPATH: root, GOBIN: target }));
    executable("old", "example.org/old");
    assert.equal(await invoke("diff", "dev", "dev: [{run: marker}]", runtime), 1);
    assert.match(errors[0]!, kind === "custom" ? /non-default GOBIN/ : /symbolic link/);
    assert.ok(!logs.some((line) => line.includes("remove go:")));
    assert.ok(!calls.some((line) => line.startsWith("rm ")));
  });
});
