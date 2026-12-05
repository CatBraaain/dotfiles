import dns from "node:dns/promises";
import type { IncomingMessage } from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import os from "node:os";
import { getImageDimensions } from "@earendil-works/pi-tui";
import type { WASMagic } from "wasmagic";

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_PIXELS = 16 * 1024 * 1024;
const MAX_DIMENSION = 16384;
const supported = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
const TIMEOUT_MS = 8000;
const MAX_REDIRECTS = 3;
const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");

const reserved = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["168.63.129.16", 32],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.31.196.0", 24],
  ["192.52.193.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["192.175.48.0", 24],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["2620:4f:8000::", 48],
  ["3fff::", 20],
] as const)
  reserved.addSubnet(address, prefix, isIP(address) === 4 ? "ipv4" : "ipv6");

function localNetworks(): BlockList {
  const networks = new BlockList();
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (!entry.cidr) throw new Error("Unknown local network");
      networks.addSubnet(
        entry.address.split("%")[0]!,
        Number(entry.cidr.split("/")[1]),
        entry.family === "IPv4" ? "ipv4" : "ipv6",
      );
    }
  }
  return networks;
}

function isPublic(address: string, local: BlockList): boolean {
  const version = isIP(address);
  if (version !== 4 && (version !== 6 || !globalV6.check(address, "ipv6"))) return false;
  const family = version === 4 ? "ipv4" : "ipv6";
  return !reserved.check(address, family) && !local.check(address, family);
}

const localName = /(?:^|\.)(?:localhost|local|internal|home\.arpa|onion)$/i;

async function requestImage(url: URL, signal: AbortSignal): Promise<IncomingMessage> {
  if (url.protocol !== "https:" || url.username || url.password)
    throw new Error("Not an anonymous HTTPS URL");
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const ipLiteral = isIP(host) !== 0;
  if (!ipLiteral && (!host.includes(".") || localName.test(host)))
    throw new Error("Local hostname");
  const addresses = ipLiteral ? [{ address: host }] : await dns.lookup(`${host}.`, { all: true });
  signal.throwIfAborted();
  const local = localNetworks();
  const first = addresses[0];
  if (!first || !addresses.every(({ address }) => isPublic(address, local)))
    throw new Error("Non-public destination");
  return new Promise((resolve, reject) => {
    https
      .get(
        {
          hostname: first.address,
          port: url.port || 443,
          path: url.pathname + url.search,
          servername: ipLiteral ? "" : host,
          headers: { Host: url.host, Accept: supported.join(", ") },
          agent: false,
          rejectUnauthorized: true,
          signal,
        },
        resolve,
      )
      .once("error", reject);
  });
}

let detector: Promise<WASMagic> | undefined;
type ImageMime = (typeof supported)[number];
export type RemoteImage = { bytes: Buffer; mimeType: ImageMime };

async function readImage(
  response: IncomingMessage,
  signal: AbortSignal,
): Promise<RemoteImage | undefined> {
  if (response.statusCode !== 200 || Number(response.headers["content-length"]) > MAX_BYTES) return;
  if (response.headers["content-encoding"] && response.headers["content-encoding"] !== "identity")
    return;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > MAX_BYTES) return;
    chunks.push(chunk);
  }
  if (!size) return;
  const bytes = Buffer.concat(chunks, size);
  const magic = await (detector ??= import("wasmagic").then(({ WASMagic }) => WASMagic.create()));
  signal.throwIfAborted();
  const detected = magic.detect(bytes);
  const mimeType = supported.find((type) => type === detected);
  if (!mimeType) return;
  const header = response.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  if (header && header !== "application/octet-stream" && header !== mimeType) return;
  const dimensions = getImageDimensions(bytes.toString("base64"), mimeType);
  if (
    !dimensions ||
    dimensions.widthPx <= 0 ||
    dimensions.heightPx <= 0 ||
    Math.max(dimensions.widthPx, dimensions.heightPx) > MAX_DIMENSION ||
    dimensions.widthPx * dimensions.heightPx > MAX_PIXELS
  )
    return;
  return { bytes, mimeType };
}

export function remoteImageOrigins(setting = ""): ReadonlySet<string> {
  const origins = new Set<string>();
  for (const value of setting.split(/\s+/)) {
    if (!/^https:\/\/[^\\/?#@*]+\/?$/i.test(value)) continue;
    try {
      const url = new URL(value);
      if (
        url.protocol === "https:" &&
        !url.username &&
        !url.password &&
        url.href === `${url.origin}/`
      )
        origins.add(url.origin);
    } catch {}
  }
  return origins;
}

async function followRedirects(
  source: string,
  origins: ReadonlySet<string>,
  signal: AbortSignal,
): Promise<RemoteImage | undefined> {
  let url = new URL(source);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!origins.has(url.origin)) return;
    const response = await requestImage(url, signal);
    try {
      if (!redirectStatuses.has(response.statusCode ?? 0)) return await readImage(response, signal);
      if (!response.headers.location) return;
      url = new URL(response.headers.location, url);
    } finally {
      response.destroy();
    }
  }
}

export async function fetchRemoteImage(
  source: string,
  origins: ReadonlySet<string>,
  callerSignal?: AbortSignal,
): Promise<RemoteImage | undefined> {
  if (!origins.size) return;
  if (
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.ALL_PROXY ||
    process.env.all_proxy
  )
    return;
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const signal = callerSignal ? AbortSignal.any([timeout, callerSignal]) : timeout;
  if (signal.aborted) return;
  let onAbort: (() => void) | undefined;
  try {
    const aborted = new Promise<undefined>((resolve) => {
      onAbort = () => resolve(undefined);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    return await Promise.race([aborted, followRedirects(source, origins, signal)]);
  } catch {
    return undefined;
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}
