import { dlopen, read, type Pointer } from "bun:ffi";
import { win32 } from "node:path";

const DIRECTORY = 0x10;
const REPARSE_POINT = 0x400;
const INVALID_ATTRIBUTES = 0xffff_ffff;
const FIXED_DRIVE = 3;
const DOS_DEVICE_NAME_CHARS = 32_768;
const VOLUME_NAME_CHARS = 50;
const VOLUME_GUID_PATH =
  /^\\\\\?\\(Volume\{[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\})\\$/i;
const LOCAL_VOLUME_DEVICE = /^\\Device\\HarddiskVolume[0-9]+$/i;
const FILE_OBJECT = 1;
const OWNER_AND_DACL = 0x5;
const PROTECTED_DACL = 0x1000;
const FULL_CONTROL = 0x1f01ff;
const INHERIT_CHILDREN = 3;
const INHERITED = 0x10;
const INHERIT_ONLY = 0x08;
const ALLOW = 0;
const DENY = 1;
const ANCESTOR_MUTATION = 0x500d0150;
const TOKEN_QUERY = 0x0008;
const TOKEN_USER = 1;
const TOKEN_USER_BUFFER_BYTES = 128;
const ALREADY_EXISTS = 183;
const LOCAL_APP_DATA_GUID = Buffer.from("8527b3f1ba6fcf4f9d557b8e7f157091", "hex");
const DONT_VERIFY_KNOWN_FOLDER = 0x4000;
const TRUSTED_SYSTEM_OWNERS = [
  "S-1-5-18",
  "S-1-5-32-544",
  "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464",
];

export function windowsQueryStatePath(): string {
  return win32.join(localAppData(), "usage-ipc-v2");
}

export function openWindowsQueryDirectory(override?: string): string {
  const path = override ?? windowsQueryStatePath();
  const directory = win32.normalize(path);
  const { root } = win32.parse(directory);
  const { kernel, userSid } = windowsSecurity();
  if (
    directory === root ||
    directory.includes("\0") ||
    !isPhysicalWindowsDriveRoot(root, {
      driveType: (path) => kernel.GetDriveTypeW(wide(path)),
      volumeName: windowsVolumeName,
      deviceTarget: windowsDeviceTarget,
    })
  ) {
    throw new Error("Query directory is not on a local fixed drive.");
  }
  const trustedOwners = new Set([userSid, ...TRUSTED_SYSTEM_OWNERS]);
  let ancestor = root;
  const parents = win32.dirname(directory).slice(root.length).split("\\").filter(Boolean);
  for (const component of ["", ...parents]) {
    ancestor = win32.join(ancestor, component);
    assertPlainPath(ancestor, true);
    const security = readSecurity(ancestor);
    if (
      !trustedOwners.has(security.owner) ||
      security.rules.some(
        (rule) =>
          (rule.flags & INHERIT_ONLY) === 0 &&
          rule.type === ALLOW &&
          (rule.rights & ANCESTOR_MUTATION) !== 0 &&
          !trustedOwners.has(rule.sid),
      )
    ) {
      throw new Error("Untrusted Windows query directory ancestor.");
    }
  }
  if (kernel.GetFileAttributesW(wide(directory)) === INVALID_ATTRIBUTES)
    createPrivateDirectory(directory);
  verifyPrivatePath(directory, true);
  return directory;
}

interface WindowsVolumeLookup {
  driveType(root: string): number;
  volumeName(root: string): string | undefined;
  deviceTarget(name: string): string | undefined;
}

export function isPhysicalWindowsDriveRoot(root: string, lookup: WindowsVolumeLookup): boolean {
  if (!/^[a-z]:\\$/i.test(root) || lookup.driveType(root) !== FIXED_DRIVE) return false;
  const driveDevice = lookup.deviceTarget(root.slice(0, -1));
  if (!driveDevice || !LOCAL_VOLUME_DEVICE.test(driveDevice)) return false;
  const volumePath = lookup.volumeName(root);
  const volumeName = volumePath && VOLUME_GUID_PATH.exec(volumePath)?.[1];
  const volumeDevice = volumeName ? lookup.deviceTarget(volumeName) : undefined;
  return volumeDevice?.toLowerCase() === driveDevice.toLowerCase();
}

function windowsVolumeName(root: string): string | undefined {
  const buffer = Buffer.alloc(VOLUME_NAME_CHARS * 2);
  const { kernel } = windowsSecurity();
  if (!kernel.GetVolumeNameForVolumeMountPointW(wide(root), buffer, VOLUME_NAME_CHARS))
    return undefined;
  return buffer.toString("utf16le").split("\0", 1)[0];
}

function windowsDeviceTarget(name: string): string | undefined {
  const buffer = Buffer.alloc(DOS_DEVICE_NAME_CHARS * 2);
  const { kernel } = windowsSecurity();
  const chars = kernel.QueryDosDeviceW(wide(name), buffer, DOS_DEVICE_NAME_CHARS);
  if (!chars || chars >= DOS_DEVICE_NAME_CHARS) return undefined;
  return buffer.toString("utf16le", 0, chars * 2).split("\0", 1)[0];
}

export function verifyWindowsQueryFile(path: string): void {
  verifyPrivatePath(path, false);
}

function verifyPrivatePath(path: string, directory: boolean): void {
  assertPlainPath(path, directory);
  const { userSid } = windowsSecurity();
  const { owner, rules, control } = readSecurity(path);
  const rule = rules[0];
  const flagsMatch = directory
    ? rule?.flags === INHERIT_CHILDREN
    : ((rule?.flags ?? -1) & ~INHERITED) === 0;
  if (
    owner !== userSid ||
    rules.length !== 1 ||
    rule?.sid !== userSid ||
    rule.type !== ALLOW ||
    rule.rights !== FULL_CONTROL ||
    !flagsMatch ||
    (directory && (control & PROTECTED_DACL) === 0)
  ) {
    throw new Error("Untrusted Windows query file permissions.");
  }
}

function assertPlainPath(path: string, isDirectory: boolean): void {
  const attributes = windowsSecurity().kernel.GetFileAttributesW(wide(path));
  if (attributes === INVALID_ATTRIBUTES) {
    const error = windowsSecurity().kernel.GetLastError();
    if (error === 2 || error === 3) throw missingPath();
  }
  if (
    attributes === INVALID_ATTRIBUTES ||
    (attributes & REPARSE_POINT) !== 0 ||
    ((attributes & DIRECTORY) !== 0) !== isDirectory
  ) {
    throw new Error("Unexpected Windows query path type.");
  }
}

function readSecurity(path: string) {
  const { security, kernel } = windowsSecurity();
  const ownerOut = Buffer.alloc(8);
  const aclOut = Buffer.alloc(8);
  const objectOut = Buffer.alloc(8);
  const status = security.GetNamedSecurityInfoW(
    wide(path),
    FILE_OBJECT,
    OWNER_AND_DACL,
    ownerOut,
    null,
    aclOut,
    null,
    objectOut,
  );
  if (status !== 0) {
    if (status === 2 || status === 3) throw missingPath();
    throw new Error("Cannot read Windows query security descriptor.");
  }
  const descriptor = pointerFrom(objectOut);
  try {
    const owner = pointerFrom(ownerOut);
    const acl = pointerFrom(aclOut);
    const control = Buffer.alloc(2);
    if (!security.GetSecurityDescriptorControl(descriptor, control, Buffer.alloc(4))) {
      throw new Error("Cannot read Windows query descriptor control.");
    }
    const aceCount = read.u16(acl, 4);
    const aceOut = Buffer.alloc(8);
    const rules = Array.from({ length: aceCount }, (_, index) => {
      if (!security.GetAce(acl, index, aceOut))
        throw new Error("Cannot read Windows query access rule.");
      const ace = pointerFrom(aceOut);
      const flags = read.u8(ace, 1);
      const type = read.u8(ace, 0);
      if (type !== ALLOW && type !== DENY) throw new Error("Unknown Windows query access rule.");
      return { flags, type, rights: read.u32(ace, 4), sid: sidString(ace + 8) };
    });
    return { owner: sidString(owner), control: control.readUInt16LE(), rules };
  } finally {
    kernel.LocalFree(descriptor);
  }
}

function missingPath(): Error {
  return Object.assign(new Error("Windows query path is missing."), { code: "ENOENT" });
}

function createPrivateDirectory(directory: string): void {
  const { kernel, security, userSid } = windowsSecurity();
  const descriptorOut = Buffer.alloc(8);
  const sddl = `O:${userSid}D:P(A;OICI;FA;;;${userSid})`;
  if (
    !security.ConvertStringSecurityDescriptorToSecurityDescriptorW(
      wide(sddl),
      1,
      descriptorOut,
      null,
    )
  ) {
    throw new Error("Cannot prepare private Windows query permissions.");
  }
  const descriptor = pointerFrom(descriptorOut);
  try {
    const attributes = Buffer.alloc(24);
    attributes.writeUInt32LE(attributes.length);
    attributes.writeBigUInt64LE(BigInt(descriptor), 8);
    if (
      !kernel.CreateDirectoryW(wide(directory), attributes) &&
      kernel.GetLastError() !== ALREADY_EXISTS
    ) {
      throw new Error("Cannot create the private Windows query directory.");
    }
  } finally {
    kernel.LocalFree(descriptor);
  }
}

function localAppData(): string {
  const shell = dlopen("shell32.dll", {
    SHGetKnownFolderPath: { args: ["ptr", "u32", "ptr", "ptr"], returns: "i32" },
  });
  const ole = dlopen("ole32.dll", { CoTaskMemFree: { args: ["ptr"], returns: "void" } });
  try {
    const pathOut = Buffer.alloc(8);
    if (
      shell.symbols.SHGetKnownFolderPath(
        LOCAL_APP_DATA_GUID,
        DONT_VERIFY_KNOWN_FOLDER,
        null,
        pathOut,
      ) !== 0
    ) {
      throw new Error("Cannot locate the local Windows app data directory.");
    }
    const path = pointerFrom(pathOut);
    try {
      const units: number[] = [];
      for (let i = 0; i < 32_768; i += 1) {
        const unit = read.u16(path, i * 2);
        if (unit === 0) return Buffer.from(new Uint16Array(units).buffer).toString("utf16le");
        units.push(unit);
      }
      throw new Error("Invalid Windows app data path.");
    } finally {
      ole.symbols.CoTaskMemFree(path);
    }
  } finally {
    ole.close();
    shell.close();
  }
}

function pointerFrom(buffer: Buffer): Pointer {
  const address = buffer.readBigUInt64LE();
  if (address === 0n) throw new Error("Missing Windows query security information.");
  return Number(address) as Pointer;
}

function sidString(sid: number): string {
  let authority = 0;
  for (let i = 0; i < 6; i += 1) authority = authority * 256 + read.u8(sid, 2 + i);
  const parts = Array.from({ length: read.u8(sid, 1) }, (_, i) => read.u32(sid, 8 + 4 * i));
  return ["S", read.u8(sid), authority, ...parts].join("-");
}

function wide(text: string): Buffer {
  return Buffer.from(`${text}\0`, "utf16le");
}

let cachedSecurity: ReturnType<typeof openSecurity> | undefined;
function windowsSecurity() {
  return (cachedSecurity ??= openSecurity());
}

function openSecurity() {
  const kernel = dlopen("kernel32.dll", {
    GetCurrentProcess: { args: [], returns: "ptr" },
    CloseHandle: { args: ["ptr"], returns: "i32" },
    GetLastError: { args: [], returns: "u32" },
    GetDriveTypeW: { args: ["ptr"], returns: "u32" },
    GetVolumeNameForVolumeMountPointW: { args: ["ptr", "ptr", "u32"], returns: "i32" },
    QueryDosDeviceW: { args: ["ptr", "ptr", "u32"], returns: "u32" },
    GetFileAttributesW: { args: ["ptr"], returns: "u32" },
    CreateDirectoryW: { args: ["ptr", "ptr"], returns: "i32" },
    LocalFree: { args: ["ptr"], returns: "ptr" },
  }).symbols;
  const security = dlopen("advapi32.dll", {
    OpenProcessToken: { args: ["ptr", "u32", "ptr"], returns: "i32" },
    GetTokenInformation: { args: ["ptr", "u32", "ptr", "u32", "ptr"], returns: "i32" },
    GetNamedSecurityInfoW: {
      args: ["ptr", "u32", "u32", "ptr", "ptr", "ptr", "ptr", "ptr"],
      returns: "u32",
    },
    GetSecurityDescriptorControl: { args: ["ptr", "ptr", "ptr"], returns: "i32" },
    GetAce: { args: ["ptr", "u32", "ptr"], returns: "i32" },
    ConvertStringSecurityDescriptorToSecurityDescriptorW: {
      args: ["ptr", "u32", "ptr", "ptr"],
      returns: "i32",
    },
  }).symbols;
  const tokenOut = Buffer.alloc(8);
  if (!security.OpenProcessToken(kernel.GetCurrentProcess(), TOKEN_QUERY, tokenOut)) {
    throw new Error("Cannot read the Windows query account token.");
  }
  const token = pointerFrom(tokenOut);
  try {
    const user = Buffer.alloc(TOKEN_USER_BUFFER_BYTES);
    if (!security.GetTokenInformation(token, TOKEN_USER, user, user.length, Buffer.alloc(4))) {
      throw new Error("Cannot read the Windows query account SID.");
    }
    return { kernel, security, userSid: sidString(pointerFrom(user)) };
  } finally {
    kernel.CloseHandle(token);
  }
}
