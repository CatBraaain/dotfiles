import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "bun:test";
import {
  applyStandaloneWindowsSettings,
  hasWslDistro,
  transformStandaloneWindowsSettings,
} from "./settings.windows-build.ts";

const defaultProfileKey = "terminal.integrated.defaultProfile.windows";
const profilesKey = "terminal.integrated.profiles.windows";
const formattersKey = "customLocalFormatters.formatters";
const wslOnlyKeys = [
  "powershell.powerShellAdditionalExePaths",
  "powershell.powerShellDefaultVersion",
  "vscode-just.lspPath",
];
const linuxMarkdownCommand =
  "prettier --parser markdown --plugin=$HOME/.bun/install/global/node_modules/prettier-markdown-table/index.js";
const windowsMarkdownCommand = String.raw`prettier --parser markdown --plugin="%APPDATA%\npm\node_modules\prettier-markdown-table\index.js"`;
const windowsProfilesBlock = [
  `  "${profilesKey}": {`,
  `    "pwsh": {`,
  `      "path": "pwsh.exe",`,
  `      "icon": "terminal-powershell"`,
  `    }`,
  `  },`,
].join("\n");

type Settings = Record<string, unknown>;
type Formatter = { command: string; languages: string[] };
type Edit = (content: string) => string;
type Transform = (path: string, edit: Edit) => Promise<void>;
type WslListOptions = {
  timeoutMs?: number;
  command: { executable: string; arguments: string[] };
};

const sampleProperties = {
  [defaultProfileKey]: `  "${defaultProfileKey}": "Ubuntu (WSL)"`,
  "powershell.powerShellAdditionalExePaths": [
    `  "powershell.powerShellAdditionalExePaths": {`,
    `    "PowerShell 7 (WSL)": "/home/linuxbrew/.linuxbrew/bin/pwsh"`,
    `  }`,
  ].join("\n"),
  "powershell.powerShellDefaultVersion": `  "powershell.powerShellDefaultVersion": "PowerShell 7 (WSL)"`,
  [formattersKey]: [
    `  "${formattersKey}": [`,
    `    {`,
    `      "command": "${linuxMarkdownCommand}",`,
    `      "languages": ["markdown"]`,
    `    },`,
    `    {`,
    `      "command": "oxfmt --stdin-filepath file.yaml",`,
    `      "languages": ["yaml"]`,
    `    }`,
    `  ]`,
  ].join("\n"),
  "vscode-just.lspPath": `  "vscode-just.lspPath": "/home/linuxbrew/.linuxbrew/bin/just-lsp"`,
  "window.titleBarStyle": `  "window.titleBarStyle": "custom"`,
};
type SampleKey = keyof typeof sampleProperties;

const sampleKeyOrder: SampleKey[] = [
  defaultProfileKey,
  "powershell.powerShellAdditionalExePaths",
  "powershell.powerShellDefaultVersion",
  formattersKey,
  "vscode-just.lspPath",
  "window.titleBarStyle",
];

const original = await readFile(join(import.meta.dir, "settings.json"), "utf8");
const transformed = transformStandaloneWindowsSettings(original);

describe("transformStandaloneWindowsSettings on settings.json", () => {
  it("changes only the standalone Windows settings", () => {
    assert.deepEqual(parseJsonc(transformed), standaloneWindowsSettings());
  });

  it("keeps every comment", () => {
    assert.deepEqual(splitComments(transformed).comments, splitComments(original).comments);
  });

  it("inserts the pwsh profiles right after the default profile line", () => {
    assert.ok(
      transformed.includes(
        [
          `  "${defaultProfileKey}": "pwsh",`,
          windowsProfilesBlock,
          `  "terminal.integrated.enableImages": true,`,
        ].join("\n"),
      ),
    );
  });

  it("removes the WSL-only properties together with their lines and commas", () => {
    assert.ok(
      transformed.includes(
        `  "powershell.integratedConsole.startInBackground": true,\n` +
          `  "powershell.promptToUpdatePowerShell": false,`,
      ),
    );
    assert.ok(transformed.includes(`  "update.mode": "start",\n  "window.commandCenter": false,`));
  });
});

describe("transformStandaloneWindowsSettings edge cases", () => {
  it("removes a last property without leaving a trailing comma or blank line", () => {
    const keys = sampleKeyOrder.filter((key) => key !== "window.titleBarStyle");

    const result = transformStandaloneWindowsSettings(sampleSettings(...keys));

    assert.ok(result.endsWith(`    }\n  ]\n}\n`), result);
  });

  it("keeps the comment line before the closing brace when removing a last property", () => {
    const keys = sampleKeyOrder.filter((key) => key !== "window.titleBarStyle");
    const source = sampleSettings(...keys).replace(/\n\}\n$/, "\n  // keep-sorted end\n}\n");

    const result = transformStandaloneWindowsSettings(source);

    assert.ok(result.endsWith(`  ]\n  // keep-sorted end\n}\n`), result);
  });

  it("keeps a comment line placed right before a removed property", () => {
    const source = sampleSettings(...sampleKeyOrder).replace(
      `  "vscode-just.lspPath": "/home/linuxbrew/.linuxbrew/bin/just-lsp",`,
      `  // explained below\n${sampleProperties["vscode-just.lspPath"]},`,
    );

    const result = transformStandaloneWindowsSettings(source);

    assert.ok(
      result.endsWith(`  // explained below\n  "window.titleBarStyle": "custom"\n}\n`),
      result,
    );
  });

  it("adds the comma itself when the default profile is the last property", () => {
    const source = sampleSettings(
      ...sampleKeyOrder.filter((key) => key !== defaultProfileKey),
      defaultProfileKey,
    );

    const result = transformStandaloneWindowsSettings(source);

    assert.ok(
      result.endsWith(
        `  "window.titleBarStyle": "custom",\n  "${defaultProfileKey}": "pwsh",\n` +
          `${windowsProfilesBlock.replace(/,$/, "")}\n}\n`,
      ),
      result,
    );
  });

  it("ignores punctuation and commented-out lookalikes inside string literals", () => {
    const source = String.raw`{
  "${defaultProfileKey}": "a//b /* c */ {d} \"e\" [f] :,",
  "powershell.powerShellAdditionalExePaths": {},
  "powershell.powerShellDefaultVersion": "PowerShell 7 (WSL)",
  "${formattersKey}": [
    {
      "command": "${linuxMarkdownCommand}",
      "languages": ["markdown"]
    },
    {
      "command": "{\"vscode-just.lspPath\": \"not a property\"} // not a comment",
      "languages": ["json"]
    }
  ],
  "vscode-just.lspPath": "/x // not a comment",
  "window.titleBarStyle": "custom"
}
`;

    const result = transformStandaloneWindowsSettings(source);

    assert.deepEqual(parseJsonc(result), {
      [defaultProfileKey]: "pwsh",
      [profilesKey]: { pwsh: { path: "pwsh.exe", icon: "terminal-powershell" } },
      [formattersKey]: [
        { command: windowsMarkdownCommand, languages: ["markdown"] },
        {
          command: '{"vscode-just.lspPath": "not a property"} // not a comment',
          languages: ["json"],
        },
      ],
      "window.titleBarStyle": "custom",
    });
  });

  it("throws and names a missing WSL-only property", () => {
    const source = sampleSettings(...sampleKeyOrder.filter((key) => key !== "vscode-just.lspPath"));

    assert.throws(() => transformStandaloneWindowsSettings(source), /vscode-just\.lspPath/);
  });

  it("throws and lists every missing entry at once", () => {
    const missingEntries = [
      defaultProfileKey,
      ...wslOnlyKeys,
      `${formattersKey} entry for "markdown"`,
    ];

    assert.throws(
      () => transformStandaloneWindowsSettings(sampleSettings("window.titleBarStyle")),
      (error: unknown) =>
        error instanceof Error && missingEntries.every((entry) => error.message.includes(entry)),
    );
  });

  it("throws when the profiles property already exists", () => {
    const source = sampleSettings(...sampleKeyOrder).replace(
      "\n}\n",
      `,\n  "${profilesKey}": {}\n}\n`,
    );

    assert.throws(() => transformStandaloneWindowsSettings(source), /already exists/);
  });

  it("throws when the markdown formatter does not reference the Linux plugin path", () => {
    const source = sampleSettings(...sampleKeyOrder).replace(
      linuxMarkdownCommand,
      "prettier --parser markdown",
    );

    assert.throws(
      () => transformStandaloneWindowsSettings(source),
      /customLocalFormatters\.formatters entry for "markdown"/,
    );
  });

  it("throws when the default profile is not a string", () => {
    const source = sampleSettings(...sampleKeyOrder).replace(
      `"${defaultProfileKey}": "Ubuntu (WSL)"`,
      `"${defaultProfileKey}": null`,
    );

    assert.throws(() => transformStandaloneWindowsSettings(source), /must be a string/);
  });

  it("throws on input that is not a top-level object", () => {
    assert.throws(() => transformStandaloneWindowsSettings("[]\n"), /top-level object/);
  });

  it("throws on malformed JSONC", () => {
    assert.throws(
      () => transformStandaloneWindowsSettings('{ "a": "unterminated\n}\n'),
      /unterminated string/,
    );
  });
});

describe("applyStandaloneWindowsSettings", () => {
  it("leaves settings.json untouched when a WSL distro exists", async () => {
    const transformCalls: string[] = [];

    await applyStandaloneWindowsSettings({
      hasWsl: true,
      loadTransform: async () => async (path) => {
        transformCalls.push(path);
      },
    });

    assert.deepEqual(transformCalls, []);
  });

  it("rewrites settings.json through transform when no WSL distro exists", async () => {
    const transformCalls: { path: string; content: string }[] = [];

    await applyStandaloneWindowsSettings({
      hasWsl: false,
      loadTransform: async () => async (path, edit) => {
        transformCalls.push({ path, content: await edit(original) });
      },
    });

    assert.deepEqual(transformCalls, [{ path: "settings.json", content: transformed }]);
  });
});

describe("hasWslDistro", () => {
  const scenarios = [
    {
      name: "a UTF-8 distro list",
      stdout: () => Buffer.from("Ubuntu\nDebian\n", "utf8"),
      expected: true,
    },
    { name: "an empty list", stdout: () => Buffer.from(""), expected: false },
    { name: "blank lines only", stdout: () => Buffer.from("\r\n  \r\n"), expected: false },
    // wsl.exe lists Docker Desktop internal distros even without user distros (https://github.com/microsoft/vscode/issues/276253).
    {
      name: "docker-desktop distros only",
      stdout: () => Buffer.from("docker-desktop\ndocker-desktop-data\n"),
      expected: false,
    },
    {
      name: "docker-desktop distros mixed with real ones",
      stdout: () => Buffer.from("Ubuntu\ndocker-desktop\nDebian\n"),
      expected: true,
    },
    {
      name: "a UTF-16LE list with BOM and CRLF",
      stdout: () =>
        Buffer.concat([
          Buffer.from([0xff, 0xfe]),
          Buffer.from("Ubuntu\r\ndocker-desktop\r\n", "utf16le"),
        ]),
      expected: true,
    },
    {
      name: "a UTF-16LE list without BOM",
      stdout: () => Buffer.from("Ubuntu\n", "utf16le"),
      expected: true,
    },
    {
      name: "a UTF-16LE list of docker-desktop distros only",
      stdout: () =>
        Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("docker-desktop\r\n", "utf16le")]),
      expected: false,
    },
  ];

  it.each(scenarios)("returns $expected for $name", async ({ stdout, expected }) => {
    assert.strictEqual(await hasWslDistro(fakeWsl([...stdout()])), expected);
  });

  it("returns false when wsl.exe is missing", async () => {
    assert.strictEqual(
      await hasWslDistro({ command: { executable: "missing-wsl-fake-executable", arguments: [] } }),
      false,
    );
  });

  it("returns false when wsl.exe exits with a non-zero code", async () => {
    assert.strictEqual(await hasWslDistro(fakeWsl([85], 1)), false);
  });

  it("passes WSL_UTF8=1 to wsl.exe", async () => {
    const result = await hasWslDistro({
      command: {
        executable: "bun",
        arguments: [
          "-e",
          'if (process.env.WSL_UTF8 !== "1") process.exit(1); await Bun.stdout.write("Ubuntu\\n")',
        ],
      },
    });

    assert.strictEqual(result, true);
  });

  it("throws when wsl.exe does not exit within the timeout", async () => {
    await assert.rejects(
      hasWslDistro({
        timeoutMs: 100,
        command: { executable: "bun", arguments: ["-e", "await Bun.sleep(10_000)"] },
      }),
      /^Error: Timed out after 100ms while running "bun -e await Bun\.sleep\(10_000\)"$/,
    );
  });
});

function fakeWsl(stdout: number[], exitCode = 0): WslListOptions {
  return {
    command: {
      executable: "bun",
      arguments: [
        "-e",
        `await Bun.stdout.write(Buffer.from(${JSON.stringify(stdout)})); process.exit(${exitCode})`,
      ],
    },
  };
}

function sampleSettings(...keys: SampleKey[]): string {
  return `{\n${keys.map((key) => sampleProperties[key]).join(",\n")}\n}\n`;
}

function standaloneWindowsSettings(): Settings {
  const expected = parseJsonc(original);
  expected[defaultProfileKey] = "pwsh";
  expected[profilesKey] = { pwsh: { path: "pwsh.exe", icon: "terminal-powershell" } };
  for (const key of wslOnlyKeys) delete expected[key];
  const markdownFormatter = (expected[formattersKey] as Formatter[]).find((formatter) =>
    formatter.languages.includes("markdown"),
  );
  assert.ok(markdownFormatter);
  markdownFormatter.command = windowsMarkdownCommand;
  return expected;
}

function parseJsonc(text: string): Settings {
  return JSON.parse(splitComments(text).json);
}

function splitComments(text: string): { json: string; comments: string[] } {
  const comments: string[] = [];
  let json = "";
  let index = 0;
  while (index < text.length) {
    if (text.startsWith("//", index)) {
      const lineEnd = text.indexOf("\n", index);
      const commentEnd = lineEnd === -1 ? text.length : lineEnd;
      comments.push(text.slice(index, commentEnd));
      index = commentEnd;
    } else if (text.startsWith("/*", index)) {
      const commentEnd = text.indexOf("*/", index + 2);
      const stop = commentEnd === -1 ? text.length : commentEnd + 2;
      comments.push(text.slice(index, stop));
      index = stop;
    } else if (text[index] === '"') {
      let end = index + 1;
      while (text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      json += text.slice(index, end + 1);
      index = end + 1;
    } else {
      json += text[index];
      index += 1;
    }
  }
  return { json, comments };
}
