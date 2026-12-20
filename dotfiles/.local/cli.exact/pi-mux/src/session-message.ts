import type { Operation } from "./cli-arguments";
import type { Config } from "./configuration";
import { findSession, targetOf } from "./launch-session";
import { findMux } from "./mux-client";
import { MuxError } from "./mux-protocol";
import { errorMessage } from "./session-model";

type SessionOperation = Extract<Operation, { kind: "state" | "send" | "record-view" | "switch" }>;

export async function controlSession(config: Config, operation: SessionOperation): Promise<number> {
  const { id, kind } = operation;
  try {
    using client = await findMux(config.socket);
    if (!client) throw new MuxError("Dedicated server is not running", 2);
    if (kind === "state") {
      await client.call({
        op: "notify",
        id,
        source: operation.source,
        notification: operation.notification,
      });
      return 0;
    }
    const session = findSession(await client.call({ op: "inventory" }), id);
    if (!session?.metadata || session.stopping)
      throw new MuxError(`No running pi session: ${id}`, 2);
    const target = targetOf(session);
    if (kind === "switch")
      await client.call({ op: "switch", target, clientPid: operation.clientPid });
    else if (kind === "record-view")
      await client.call({ op: "view", target, receipt: operation.receipt });
    else {
      const waitMs = operation.waitSeconds === undefined ? undefined : operation.waitSeconds * 1000;
      await client.call({
        op: "send",
        target,
        from: process.env.PI_SESSION_ID || "external",
        text: operation.text,
        waitMs,
      });
      if (waitMs !== undefined) console.log("delivered");
    }
    return 0;
  } catch (error) {
    if (error instanceof MuxError && kind === "state" && error.code === 75) return 75;
    console.error(`pi-mux: ${kind} ${id}: ${errorMessage(error)}`);
    if (error instanceof MuxError && kind === "switch" && (error.code === 2 || error.code === 3))
      return error.code;
    return 1;
  }
}
