import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  statSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { getCACertificates } from "node:tls";

const FETCH_ENVIRONMENT_KEYS = [
  "http_proxy",
  "HTTP_PROXY",
  "https_proxy",
  "HTTPS_PROXY",
  "no_proxy",
  "NO_PROXY",
  "NODE_TLS_REJECT_UNAUTHORIZED",
  "NODE_USE_SYSTEM_CA",
  "BUN_CONFIG_HTTP_IDLE_TIMEOUT",
  "BUN_CONFIG_MAX_HTTP_REQUESTS",
  "BUN_FEATURE_FLAG_EXPERIMENTAL_HTTP2_CLIENT",
  "RES_OPTIONS",
  "LOCALDOMAIN",
  "TZ",
  "TZDIR",
];
const TRUST_STORE_PATH_KEYS = ["NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR"];
const BUN_NETWORK_FLAG =
  /^--(?:use-(?:system|openssl|bundled)-ca|tls-min-v1\.[0-3]|tls-max-v1\.[23]|experimental-http2-fetch|dns-result-order=(?:verbatim|ipv4first|ipv6first))$/;
const CA_SCAN_TIMEOUT_MS = 2_500;
const CA_CHUNK_BYTES = 32 * 1024;

export function isCompiled(): boolean {
  return Bun.main.startsWith("/$bunfs/") || /^[a-z]:[\\/]~BUN[\\/]/i.test(Bun.main);
}

export function networkFlags(): string[] {
  return process.execArgv.flatMap((arg, index, args) => {
    const flag = arg === "--dns-result-order" ? `${arg}=${args[index + 1]}` : arg;
    return BUN_NETWORK_FLAG.test(flag) ? [flag] : [];
  });
}

export function runtimeContext(): string {
  const entry = isCompiled() ? process.execPath : Bun.main;
  const builtAt = statSync(entry).mtimeMs;
  const trustSources = trustStoreContext();
  const trustRoots = createHash("sha256");
  for (const certificate of getCACertificates("default")) trustRoots.update(certificate);
  return JSON.stringify([
    "usage-ipc-v3",
    Bun.version,
    entry,
    builtAt,
    linuxLoopbackScope(),
    Intl.DateTimeFormat().resolvedOptions().timeZone,
    networkFlags(),
    FETCH_ENVIRONMENT_KEYS.map((name) => process.env[name]),
    trustSources,
    trustRoots.digest("hex"),
  ]);
}

function linuxLoopbackScope(): [bootId: string, networkNamespace: string] | null {
  if (process.platform !== "linux") return null;
  return [
    readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
    readlinkSync("/proc/self/ns/net"),
  ];
}

function trustStoreContext() {
  const deadlineMs = performance.now() + CA_SCAN_TIMEOUT_MS;
  const chunk = Buffer.alloc(CA_CHUNK_BYTES);
  function digestFile(path: string, isExplicitFile = false): string | null {
    if (performance.now() >= deadlineMs) throw new Error("CA verification deadline expired.");
    const expected = statSync(path, { throwIfNoEntry: false });
    if (!expected) return null;
    if (!expected.isFile()) {
      if (isExplicitFile) throw new Error("Cannot verify a non-file CA source.");
      return null;
    }
    const mode = constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NONBLOCK);
    const fd = openSync(path, mode);
    try {
      const before = fstatSync(fd);
      if (!before.isFile()) throw new Error("Cannot verify a non-file CA source.");
      const hash = createHash("sha256");
      for (;;) {
        const length = readSync(fd, chunk, 0, chunk.length, null);
        if (length === 0) break;
        if (performance.now() >= deadlineMs) throw new Error("CA verification deadline expired.");
        hash.update(chunk.subarray(0, length));
      }
      const after = fstatSync(fd);
      if (
        before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs ||
        before.ctimeMs !== after.ctimeMs
      ) {
        throw new Error("CA configuration changed while it was read.");
      }
      return hash.digest("hex");
    } finally {
      closeSync(fd);
    }
  }
  return TRUST_STORE_PATH_KEYS.map((key) => {
    const setting = process.env[key];
    if (!setting) return null;
    if (key !== "SSL_CERT_DIR") {
      const path = resolve(setting);
      return [path, digestFile(path, true)];
    }
    const separator = process.platform === "win32" ? /;|:(?![\\/])/ : ":";
    return setting
      .split(separator)
      .filter(Boolean)
      .map((source) => {
        const directory = resolve(source);
        const entry = statSync(directory, { throwIfNoEntry: false });
        if (!entry?.isDirectory()) return [directory, null];
        const files = readdirSync(directory).sort();
        return [directory, files.map((name) => [name, digestFile(join(directory, name))])];
      });
  });
}
