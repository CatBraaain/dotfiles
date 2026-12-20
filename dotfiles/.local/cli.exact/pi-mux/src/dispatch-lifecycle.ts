import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { dirname } from "node:path";
import type { DispatchTicketOperation, Operation } from "./cli-arguments";
import { prepareDirectory, type Config } from "./configuration";
import { findSession, newConversation, piLaunch, waitForSession } from "./launch-session";
import { lockPath, withLock } from "./locks";
import { findMux, launchMux, type MuxClient } from "./mux-client";
import type { Inventory } from "./mux-protocol";
import { platform } from "./platform";
import { registerWorkspaces } from "./restore-state";
import { findSaved } from "./saved-sessions";

type Inspection = Extract<Operation, { kind: "inspect" } | { socket: string }>;

export function resolveDispatchTarget(config: Config) {
  const path = lockPath(config.socket);
  return {
    socket: config.socket,
    lockRoot: platform.windows ? dirname(path) : null,
    lockKey: createHash("sha256").update(path).digest("hex"),
  };
}

export async function inspect(config: Config, operation: Inspection) {
  if ("socket" in operation && operation.socket !== config.socket)
    throw new Error("Ticket dispatch socket does not match pi-mux");
  if (operation.kind === "inspect-management" && !platform.windows)
    throw new Error("This management query requires Windows");
  const nonblocking = operation.kind === "inspect" || operation.kind === "inspect-dispatch-ticket";
  if (!nonblocking && operation.kind !== "inspect-management")
    prepareDirectory(config.stateDirectory);
  return await withLock(
    config,
    async () => {
      using current = await findMux(config.socket);
      const create = operation.kind === "inspect-create-dispatch-worker";
      if (create && operation.generation !== (current?.generation ?? ""))
        throw new Error("Dedicated server changed before dispatcher creation");
      const mayStart =
        !platform.windows &&
        (create || (operation.kind === "inspect-dispatch-ticket" && !operation.ownerId));
      using started = !current && mayStart ? await launchMux(config.socket) : undefined;
      const client = current ?? started;
      if (!client) {
        if (operation.kind === "inspect-dispatch-status") return { dispatchers: [] };
        if (operation.kind === "inspect-stop-dispatch-worker") return { stopped: [] };
        if (operation.kind === "inspect-dispatch-inventory" && !platform.windows)
          return { generation: "", sessions: [] };
        throw new Error("Dedicated server is not running");
      }
      const inventory = await client.call({ op: "inventory" });
      if (platform.windows && !inventory.restored)
        throw new Error("Dedicated server has not completed startup restore");
      switch (operation.kind) {
        case "inspect-management":
          return { state: "ready", generation: inventory.generation };
        case "inspect": {
          if (present(inventory, operation.id)) return { state: "present" };
          const saved = await findSaved(config, operation.id);
          const verified = await client.call({ op: "inventory" });
          if (present(verified, operation.id)) return { state: "present" };
          return { state: "absent", file: saved?.file ?? null };
        }
        case "inspect-dispatch-ticket":
          return await launchTicket(config, client, inventory, operation);
        case "inspect-dispatch-inventory": {
          const sessions = inventory.sessions.flatMap(({ ticket, created, instanceId }) =>
            ticket ? [{ ...ticket, created, instanceId }] : [],
          );
          return { generation: inventory.generation, sessions };
        }
        case "inspect-dispatch-status":
          return {
            dispatchers: inventory.workers.map(({ name, settings }) => ({
              name,
              settings,
              live: true,
            })),
          };
        case "inspect-create-dispatch-worker": {
          const { name, project, token, settings, cwd, command } = operation;
          const worker = await client.call({
            op: "worker",
            launch: { name, project, token, settings, cwd, command, env: config.env },
          });
          const after = await client.call({ op: "inventory" });
          if (
            !after.workers.some((w) => w.name === name && w.pid === worker.pid && w.token === token)
          )
            throw new Error(`Dispatcher exited during startup: ${name}`);
          return;
        }
        case "inspect-stop-dispatch-worker": {
          const stopped: string[] = [];
          for (const { name, pid, token } of inventory.workers) {
            if (await client.call({ op: "stopWorker", worker: { name, pid, token } }))
              stopped.push(name);
          }
          const after = await client.call({ op: "inventory" });
          if (after.workers.some((w) => stopped.includes(w.name)))
            throw new Error("Cannot confirm dispatcher exit");
          return { stopped };
        }
      }
    },
    nonblocking ? "try" : "wait",
  );
}

function present(inventory: Inventory, id: string) {
  return (
    !!findSession(inventory, id) || inventory.restoring.some((candidate) => candidate.id === id)
  );
}

async function launchTicket(
  config: Config,
  client: MuxClient,
  inventory: Inventory,
  operation: DispatchTicketOperation,
) {
  const { project, ticketId, sessionName: name, ownerId, prompt } = operation;
  const cwd = realpathSync(operation.cwd);
  if (!statSync(cwd).isDirectory()) throw new Error(`Invalid ticket workspace: ${cwd}`);
  const exists = ownerId
    ? present(inventory, ownerId)
    : inventory.sessions.some(
        ({ ticket }) => ticket?.project === project && ticket.ticketId === ticketId,
      );
  if (exists) return { state: "present" };
  if (
    inventory.sessions.some((s) => s.ticket?.name === name) ||
    inventory.workers.some((w) => w.name === name)
  )
    return { state: "collision" };
  const launch = piLaunch(config, {
    ...newConversation(cwd),
    ticket: { name, project, ticketId },
    ownerId,
    request: prompt,
  });
  prepareDirectory(config.stateDirectory);
  registerWorkspaces(config, [cwd]);
  const target = await client.call({ op: "start", launch });
  const { instanceId } = await waitForSession(client, target, "accepted");
  return { state: "launched", instanceId };
}
