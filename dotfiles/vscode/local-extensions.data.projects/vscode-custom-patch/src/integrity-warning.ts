import { createHash } from "node:crypto";

const integrityServiceDeclaration =
  /(?<![\w$])([A-Za-z_$][\w$]*)=class(?: [$\w]+)?\{constructor\([^)]*\)\{[^{}]*this\.isPurePromise=this\._isPure\(\),this\._compute\(\)\}isPure\(\)\{return this\.isPurePromise\}/g;
const integrityWarningMethod = new RegExp(
  [
    String.raw`_showNotification\(\)\{(?:let|const) (?<url>[$\w]+)=this\.productService\.checksumFailMoreInfoUrl,`,
    String.raw`(?<message>[$\w]+)=[$\w]+\(\d+,null,this\.productService\.nameShort\);`,
    String.raw`\k<url>\?this\.notificationService\.prompt\([$\w.]+,\k<message>,\[`,
    String.raw`\{label:[$\w]+\(\d+,null\),run:\(\)=>this\.openerService\.open\([$\w]+\.parse\(\k<url>\)\)\},`,
    String.raw`\{label:[$\w]+\(\d+,null\),isSecondary:!0,run:\(\)=>this\.storage\.set\(\{dontShowPrompt:!0,commit:this\.productService\.commit\}\)\}`,
    String.raw`\],\{sticky:!0,priority:\d+\}\):this\.notificationService\.notify\(\{severity:[$\w.]+,message:\k<message>,sticky:!0,priority:\d+\}\)\}`,
  ].join(""),
  "g",
);

export function appendIntegrityWarningPatch(
  original: string,
  patched: string,
  markers: { start: string; end: string },
): string {
  if (original === patched) return patched;
  const services = [...original.matchAll(integrityServiceDeclaration)];
  const methods = [...original.matchAll(integrityWarningMethod)];
  const serviceName = services.length === 1 ? services[0]?.[1] : undefined;
  const warningMethod = methods.length === 1 ? methods[0]?.[0] : undefined;
  if (!serviceName || !warningMethod) return patched;

  const tail = `");${markers.end}`;
  const originalChecksum = checksum(original);
  const checksumSlot = "0".repeat(originalChecksum.length);
  const args = [warningMethod, originalChecksum, checksumSlot, tail].map((value) =>
    JSON.stringify(value),
  );
  const invocation = `;(${watchIntegrityWarningSource})(${serviceName},import.meta.url,${args.join(",")},"`;
  const prefix = patched + markers.start + invocation;
  return prefix + checksum(prefix + checksumSlot + tail) + tail;
}

function checksum(source: string): string {
  return createHash("sha256").update(source).digest("base64").replace(/=+$/, "");
}

// Bun reprints Function.prototype.toString() output, so the CLI (Bun) and the extension host (Node) would write different bytes; embed the renderer source as text.
const watchIntegrityWarningSource = String.raw`function watchIntegrityWarning(serviceClass, bundleUrl, warningMethod, originalChecksum, checksumSlot, tail, normalizedChecksum) {
  const showWarning = serviceClass.prototype?._showNotification;
  if (typeof showWarning !== "function" || Function.prototype.toString.call(showWarning) !== warningMethod)
    return;
  serviceClass.prototype._showNotification = function() {
    const capture = (method) => (...args) => {
      const handle = this.notificationService[method](...args);
      isKnownMismatch(this).then((known) => {
        if (known)
          handle.close();
      }).catch(() => {});
      return handle;
    };
    showWarning.call(Object.create(this, {
      notificationService: { value: { prompt: capture("prompt"), notify: capture("notify") } }
    }));
  };
  async function isKnownMismatch(service) {
    const { proof } = await service.isPure();
    const [entry, otherMismatch] = proof.filter(({ isPure }) => !isPure);
    if (!entry || otherMismatch || entry.expected !== originalChecksum || !entry.uri.path.endsWith("/vs/workbench/workbench.desktop.main.js"))
      return false;
    const response = await fetch(bundleUrl, { cache: "no-store" });
    if (!response.ok)
      return false;
    const bytes = new Uint8Array(await response.arrayBuffer());
    if ((await checksumBytes(bytes)) !== entry.actual)
      return false;
    const encoder = new TextEncoder();
    const trailer = encoder.encode(normalizedChecksum + tail);
    const offset = bytes.length - trailer.length;
    if (offset < 0 || !trailer.every((value, index) => bytes[offset + index] === value))
      return false;
    bytes.set(encoder.encode(checksumSlot), offset);
    return (await checksumBytes(bytes)) === normalizedChecksum;
  }
  async function checksumBytes(bytes) {
    const hash = await crypto.subtle.digest("SHA-256", bytes);
    return btoa(String.fromCharCode(...new Uint8Array(hash))).replace(/=+$/, "");
  }
}`;
