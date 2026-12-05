import assert from "node:assert/strict";
import type { LookupAddress, LookupAllOptions } from "node:dns";
import dns from "node:dns/promises";
import { EventEmitter } from "node:events";
import { IncomingMessage, type ClientRequest } from "node:http";
import https from "node:https";
import { Socket } from "node:net";
import os from "node:os";
import { afterEach, beforeEach, describe, it, mock, spyOn } from "bun:test";
import { fetchRemoteImage, remoteImageOrigins } from "./remote-image.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j5HkAAAAASUVORK5CYII=",
  "base64",
);
const resolver: { lookup(hostname: string, options: LookupAllOptions): Promise<LookupAddress[]> } =
  dns;
const publicIp = "93.184.216.34";
const source = "https://images.example.org/view/pic.png?q=2#fragment";
const origins = remoteImageOrigins(
  "https://images.example.org https://cdn.example.org https://[2606:4700:4700::1111]",
);

function fetchImage(url: string, signal?: AbortSignal) {
  return fetchRemoteImage(url, new Set([...origins, new URL(url).origin]), signal);
}

function response(
  status = 200,
  headers: IncomingMessage["headers"] = {},
  chunks: Buffer[] = [png],
) {
  const message = new IncomingMessage(new Socket());
  message.statusCode = status;
  message.headers = headers;
  for (const chunk of chunks) message.push(chunk);
  message.push(null);
  return message;
}

function transport(...responses: IncomingMessage[]): https.RequestOptions[] {
  const calls: https.RequestOptions[] = [];
  const get = (options: https.RequestOptions, receive: (message: IncomingMessage) => void) => {
    calls.push(options);
    const next = responses.shift();
    if (!next) throw new Error("Unexpected connection");
    queueMicrotask(() => receive(next));
    return new EventEmitter() as ClientRequest;
  };
  spyOn(https, "get").mockImplementation(get as typeof https.get);
  return calls;
}

const proxyKeys = ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"];
const savedProxy = new Map(proxyKeys.map((key) => [key, process.env[key]]));
beforeEach(() => {
  for (const key of proxyKeys) delete process.env[key];
});
afterEach(() => {
  mock.restore();
  for (const [key, value] of savedProxy) {
    if (value !== undefined) process.env[key] = value;
    else delete process.env[key];
  }
});

describe("anonymous remote images", () => {
  it("takes only explicit HTTPS origins, without broadening a malformed entry", () => {
    assert.deepEqual(
      [
        ...remoteImageOrigins(
          "https://images.example.org  https://cdn.example.org:8443/\nhttp://example.org https://example.org/path https://user@example.org https://*.example.org",
        ),
      ],
      ["https://images.example.org", "https://cdn.example.org:8443"],
    );
  });

  it("denies unlisted origins before DNS at the initial URL and on redirect", async () => {
    const lookup = spyOn(resolver, "lookup").mockResolvedValue([{ address: publicIp, family: 4 }]);
    const calls = transport(response(302, { location: "https://cdn.example.org/redirect" }));
    const imageOrigins = remoteImageOrigins("https://images.example.org");
    for (const url of ["https://cdn.example.org/item", "https://images.example.org:8443/item"]) {
      assert.equal(await fetchRemoteImage(url, imageOrigins), undefined);
    }
    assert.equal(await fetchRemoteImage(source, remoteImageOrigins()), undefined);
    assert.equal(lookup.mock.calls.length, 0);
    assert.equal(await fetchRemoteImage(source, imageOrigins), undefined);
    assert.equal(calls.length, 1);
    assert.equal(lookup.mock.calls.length, 1);
  });
  it("uses the checked address for the socket, the original host for TLS and HTTP, and returns typed bytes", async () => {
    const lookup = spyOn(resolver, "lookup").mockResolvedValue([{ address: publicIp, family: 4 }]);
    const calls = transport(response(200, { "content-type": "image/png" }));
    assert.deepEqual(await fetchImage(source), { bytes: png, mimeType: "image/png" });
    assert.deepEqual(lookup.mock.calls, [["images.example.org.", { all: true }]]);
    assert.equal(calls.length, 1);
    const [request] = calls;
    assert.equal(request!.hostname, publicIp);
    assert.equal(request!.servername, "images.example.org");
    assert.equal(request!.path, "/view/pic.png?q=2");
    assert.equal(request!.agent, false);
    assert.equal(request!.rejectUnauthorized, true);
    assert.deepEqual(request!.headers, {
      Host: "images.example.org",
      Accept: "image/png, image/jpeg, image/gif, image/webp",
    });
  });

  it("rejects private, non-HTTPS, local-name and authenticated targets before any connection", async () => {
    const lookup = spyOn(resolver, "lookup").mockResolvedValue([]);
    const calls = transport();
    for (const url of [
      "http://8.8.8.8/img",
      "file:///tmp/test.png",
      "https://user:pass@8.8.8.8/",
      "https://localhost./",
      "https://printer.local/",
      "https://intranet/",
      "https://2130706433/",
      "https://10.1.2.3/",
      "https://100.100.100.200/",
      "https://169.254.169.254/",
      "https://224.0.0.1/",
      "https://[::1]/",
      "https://[fc00::1]/",
      "https://[::ffff:127.0.0.1]/",
      "https://[2002:7f00:1::1]/",
      "https://[64:ff9b::a00:1]/",
    ]) {
      assert.equal(await fetchImage(url), undefined, url);
    }
    assert.equal(calls.length, 0);
    assert.equal(lookup.mock.calls.length, 0);
  });

  it("rejects neighbors on directly connected networks even with globally routed addresses", async () => {
    spyOn(os, "networkInterfaces").mockReturnValue({
      ethernet: [
        {
          family: "IPv4",
          address: "93.184.216.1",
          netmask: "255.255.255.0",
          cidr: "93.184.216.1/24",
          internal: false,
          mac: "00:00:00:00:00:00",
        },
      ],
    });
    const calls = transport();
    assert.equal(await fetchImage(`https://${publicIp}/image`), undefined);
    assert.equal(calls.length, 0);
  });

  it("accepts a public IPv6 literal without consulting DNS", async () => {
    const calls = transport(response());
    const lookup = spyOn(resolver, "lookup").mockResolvedValue([]);
    assert.deepEqual(await fetchImage("https://[2606:4700:4700::1111]/image"), {
      bytes: png,
      mimeType: "image/png",
    });
    assert.equal(calls[0]?.hostname, "2606:4700:4700::1111");
    assert.equal(lookup.mock.calls.length, 0);
  });

  it("rejects mixed public and private DNS answers without connecting", async () => {
    spyOn(resolver, "lookup").mockResolvedValue([
      { address: publicIp, family: 4 },
      { address: "fd00::1", family: 6 },
    ]);
    const calls = transport();
    assert.equal(await fetchImage(source), undefined);
    assert.equal(calls.length, 0);
  });

  it("follows a public redirect without sending cookies, credentials or a referrer", async () => {
    spyOn(resolver, "lookup").mockResolvedValue([{ address: publicIp, family: 4 }]);
    const calls = transport(
      response(302, { location: "https://cdn.example.org/item", "set-cookie": ["id=secret"] }),
      response(),
    );
    assert.deepEqual(await fetchImage(source), { bytes: png, mimeType: "image/png" });
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1]!.headers, {
      Host: "cdn.example.org",
      Accept: "image/png, image/jpeg, image/gif, image/webp",
    });
    assert.equal(calls[1]!.path, "/item");
  });

  it("checks DNS again on a same-host redirect and rejects a changed private answer", async () => {
    const lookup = spyOn(resolver, "lookup")
      .mockResolvedValueOnce([{ address: publicIp, family: 4 }])
      .mockResolvedValueOnce([{ address: "192.168.0.2", family: 4 }]);
    const calls = transport(response(307, { location: "../moved" }));
    assert.equal(await fetchImage(source), undefined);
    assert.equal(calls.length, 1);
    assert.equal(lookup.mock.calls.length, 2);
  });

  it("limits redirects and rejects a redirect with credentials or a protocol downgrade", async () => {
    spyOn(resolver, "lookup").mockResolvedValue([{ address: publicIp, family: 4 }]);
    for (const location of ["https://user@cdn.example.org/", "http://cdn.example.org/"]) {
      const calls = transport(response(301, { location }));
      assert.equal(await fetchImage(source), undefined);
      assert.equal(calls.length, 1);
    }
    const calls = transport(
      ...Array.from({ length: 4 }, () => response(302, { location: "/loop" })),
    );
    assert.equal(await fetchImage(source), undefined);
    assert.equal(calls.length, 4);
  });

  it("rejects errors, unsupported or mislabeled bytes, large dimensions and an excessive declared or streamed size", async () => {
    spyOn(resolver, "lookup").mockResolvedValue([{ address: publicIp, family: 4 }]);
    const huge = Buffer.from(png);
    huge.writeUInt32BE(100000, 16);
    huge.writeUInt32BE(100000, 20);
    for (const message of [
      response(403),
      response(200, { "content-type": "image/jpeg" }),
      response(200, { "content-type": "image/png" }, [Buffer.from("not a PNG")]),
      response(200, {}, [Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>")]),
      response(200, {}, [huge]),
      response(200, { "content-encoding": "gzip" }),
      response(200, { "content-length": "99999999" }),
      response(200, {}, [png, Buffer.alloc(5 * 1024 * 1024)]),
    ]) {
      transport(message);
      assert.equal(await fetchImage(source), undefined);
      assert.equal(message.destroyed, true);
    }
  });

  it("honors cancellation before DNS and a total deadline during DNS, without a late connection", async () => {
    let finish!: (value: { address: string; family: number }[]) => void;
    const lookup = spyOn(resolver, "lookup").mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const calls = transport();
    assert.equal(await fetchImage(source, AbortSignal.abort()), undefined);
    assert.equal(lookup.mock.calls.length, 0);
    const deadline = new AbortController();
    const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const pending = fetchImage(source);
    assert.equal(timeout.mock.calls[0]?.[0], 8000);
    deadline.abort();
    assert.equal(await pending, undefined);
    finish([{ address: publicIp, family: 4 }]);
    await Promise.resolve();
    assert.equal(calls.length, 0);
  });

  it("does not use a direct connection when an HTTPS proxy is configured", async () => {
    process.env.HTTPS_PROXY = "http://proxy.invalid:8080";
    const calls = transport();
    assert.equal(await fetchImage("https://8.8.8.8/"), undefined);
    assert.equal(calls.length, 0);
  });
});
