import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "bun:test";
import { applyChromeExtensions } from "../extensions.windows-apply";
import { parseRegistrationPlan, webStoreUpdateUrl } from "../registration";

const managedId = "a".repeat(32);
const unrelatedId = "b".repeat(32);
const foreignUpdateUrl = "https://example.com/update";
const updateValue = "update_url";

test("reads named registration and removal IDs from YAML", () => {
  const yaml = `register:\n  Add me: ${managedId}\nunregister:\n  Remove me: ${unrelatedId}\n`;
  assert.deepEqual(parseRegistrationPlan(yaml), {
    register: [managedId],
    unregister: [unrelatedId],
  });
});

test("rejects an extension ID that is not a YAML string", () => {
  assert.throws(
    () => parseRegistrationPlan("register: { Example: 123 }\nunregister: {}"),
    /ID strings/,
  );
});

test("rejects an unknown YAML section", () => {
  assert.throws(() => parseRegistrationPlan("register: {}\nremove: {}"), /register and unregister/);
});

test("rejects an invalid extension ID before launching PowerShell", async () => {
  await assert.rejects(
    applyChromeExtensions({ register: [`${managedId}\n`], unregister: [] }),
    /Invalid Chrome extension ID/,
  );
});

test("rejects an ID in both lists before launching PowerShell", async () => {
  await assert.rejects(
    applyChromeExtensions({ register: [managedId], unregister: [managedId] }),
    /must appear only once/,
  );
});

describe.skipIf(process.platform !== "win32")("isolated Windows registry", () => {
  let root: string;
  let key: string;

  beforeEach(() => {
    root = `Software\\Dotfiles.ChromeExtensions.Test-${randomUUID()}`;
    key = `HKCU\\${root}`;
    reg("add", key, "/f");
  });

  afterEach(() => {
    reg("delete", key, "/f");
  });

  test("adds a missing Web Store registration as REG_SZ", async () => {
    await applyChromeExtensions({ register: [managedId], unregister: [] }, root);
    assert.match(
      reg("query", `${key}\\${managedId}`, "/v", updateValue),
      /update_url\s+REG_SZ\s+https:\/\/clients2\.google\.com\/service\/update2\/crx/,
    );
  });

  test("leaves an existing Web Store registration unchanged", async () => {
    setString(`${key}\\${managedId}`, updateValue, webStoreUpdateUrl);
    const before = reg("query", key, "/s");
    await applyChromeExtensions({ register: [managedId], unregister: [] }, root);
    assert.equal(reg("query", key, "/s"), before);
  });

  test("removes only the named ID's update_url", async () => {
    const managedKey = `${key}\\${managedId}`;
    const unrelatedKey = `${key}\\${unrelatedId}`;
    setString(managedKey, "kept", "untouched");
    setString(unrelatedKey, updateValue, webStoreUpdateUrl);
    const before = reg("query", key, "/s");
    setString(managedKey, updateValue, webStoreUpdateUrl);

    await applyChromeExtensions({ register: [], unregister: [managedId] }, root);

    assert.equal(reg("query", key, "/s"), before);
  });

  test("does not create a key when unregistering an absent ID", async () => {
    const before = reg("query", key, "/s");
    await applyChromeExtensions({ register: [], unregister: [managedId] }, root);
    assert.equal(reg("query", key, "/s"), before);
  });

  for (const operation of ["register", "unregister"] as const) {
    test(`does not ${operation} an ID with another update URL`, async () => {
      setString(`${key}\\${managedId}`, updateValue, foreignUpdateUrl);
      const before = reg("query", key, "/s");
      const plan = { register: [], unregister: [], [operation]: [managedId] };

      await assert.rejects(applyChromeExtensions(plan, root), /PowerShell exit code/);

      assert.equal(reg("query", key, "/s"), before);
    });
  }

  test("continues with other IDs after reporting a registration conflict", async () => {
    const removedId = "c".repeat(32);
    setString(`${key}\\${managedId}`, updateValue, foreignUpdateUrl);
    setString(`${key}\\${removedId}`, updateValue, webStoreUpdateUrl);

    await assert.rejects(
      applyChromeExtensions({ register: [managedId, unrelatedId], unregister: [removedId] }, root),
      /PowerShell exit code/,
    );

    const registrations = reg("query", key, "/s");
    assert.ok(registrations.includes(foreignUpdateUrl));
    assert.ok(
      reg("query", `${key}\\${unrelatedId}`, "/v", updateValue).includes(webStoreUpdateUrl),
    );
    assert.equal(registrations.split(webStoreUpdateUrl).length - 1, 1);
  });

  test("does not replace a local registration for the same ID", async () => {
    setString(`${key}\\${managedId}`, "path", "C:\\test.crx");
    const before = reg("query", key, "/s");

    await assert.rejects(
      applyChromeExtensions({ register: [managedId], unregister: [] }, root),
      /PowerShell exit code/,
    );

    assert.equal(reg("query", key, "/s"), before);
  });
});

function setString(key: string, name: string, value: string): void {
  reg("add", key, "/v", name, "/t", "REG_SZ", "/d", value, "/f");
}

function reg(...args: string[]): string {
  const result = Bun.spawnSync(["reg.exe", ...args]);
  assert.equal(result.exitCode, 0, result.stderr.toString());
  return result.stdout.toString();
}
