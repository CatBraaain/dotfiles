import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { promptHashOf } from "./patch";

export const DEFAULT_MOCK_PORT = 8787;
const MOCK_TRANSCRIPT = "mock transcript";

export function expectedMultipartPromptHash(prompt: string): string | null {
  const trimmed = prompt.trim();
  return trimmed ? promptHashOf(trimmed.replace(/\r\n|\r|\n/g, "\r\n")) : null;
}

export async function describeMultipart(
  contentType: string | undefined,
  body: Blob,
) {
  const empty = { fields: [], promptHash: null };
  if (!contentType?.toLowerCase().startsWith("multipart/")) return empty;
  const response = new Response(body, {
    headers: { "content-type": contentType },
  });
  const form = await response.formData().catch(() => null);
  if (!form) return empty;
  const fields = Array.from(form, ([name, value]) =>
    typeof value === "string" ? name : `${name} (file: ${value.name})`,
  );
  const prompts = form.getAll("prompt");
  const prompt = prompts.length === 1 ? prompts[0] : undefined;
  return {
    fields,
    promptHash: typeof prompt === "string" ? promptHashOf(prompt) : null,
  };
}

export function startMockSttServer(port = DEFAULT_MOCK_PORT): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer(handleRequest);
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
) {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = new Blob([Buffer.concat(chunks)]);
    const contentType = request.headers["content-type"];
    console.log(
      JSON.stringify({
        method: request.method,
        url: request.url,
        contentType: contentType ?? null,
        ...(await describeMultipart(contentType, body)),
      }),
    );
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ text: MOCK_TRANSCRIPT }));
  } catch {
    response.writeHead(400);
    response.end();
  }
}
