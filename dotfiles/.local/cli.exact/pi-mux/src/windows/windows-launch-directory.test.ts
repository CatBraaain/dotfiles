import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  hasPlainLocalWindowsDirectory,
  isPrivateWindowsLaunchAcl,
} from "./windows-launch-directory";
test("rejects UNC, device, and drive-relative paths before checking Windows file attributes", () => {
  for (const path of [
    String.raw`\\server\share\launch`,
    String.raw`\\?\UNC\server\share\launch`,
    String.raw`\\.\C:\launch`,
    String.raw`C:launch`,
    String.raw`\launch`,
  ]) {
    assert.equal(hasPlainLocalWindowsDirectory(path), false, path);
  }
});

test("Windows ACL decision requires the current SID to own a protected, private and inheritable DACL", () => {
  const user = "S-1-5-21-100-200-300-500";
  const rule = { sid: user, rights: 0x1f01ff, flags: 3, allow: true };
  const acl = { user, owner: user, protected: true, rules: [rule] };
  assert.equal(isPrivateWindowsLaunchAcl(acl), true);
  for (const rejected of [
    { ...acl, protected: false },
    { ...acl, owner: "S-1-5-18" },
    { ...acl, rules: null },
    { ...acl, rules: [] },
    { ...acl, rules: [rule, { ...rule, sid: "S-1-1-0" }] },
    { ...acl, rules: [{ ...rule, allow: false }] },
    { ...acl, rules: [{ ...rule, flags: 1 }] },
    { ...acl, rules: [{ ...rule, flags: 11 }] },
    { ...acl, rules: [{ ...rule, rights: 0x120089 }] },
  ])
    assert.equal(isPrivateWindowsLaunchAcl(rejected), false);
});
