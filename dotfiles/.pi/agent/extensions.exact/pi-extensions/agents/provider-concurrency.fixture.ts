import { once } from "node:events";
import { createInterface } from "node:readline";
import { openProviderSlotStore } from "./provider-concurrency.ts";

const [scope, provider, limitText, startMode] = process.argv.slice(2);
if (scope === undefined || provider === undefined || limitText === undefined) {
  throw new Error(
    "usage: provider-concurrency.fixture <scope> <provider> <limit> [--wait-for-start]",
  );
}

const waitForStart = startMode === "--wait-for-start";
if (waitForStart) {
  const input = createInterface({ input: process.stdin });
  process.stdout.write("ready\n");
  const [command] = await once(input, "line");
  input.close();
  if (command !== "acquire") throw new Error("expected acquisition start signal");
}

const store = openProviderSlotStore(scope);
const pending = store.acquire(provider, Number(limitText));
if (waitForStart) process.stdout.write("started\n");
const slot = await pending;
process.stdout.write(`acquired ${slot.provider}\n`);
