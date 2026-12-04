import { parentPort, workerData } from "node:worker_threads";
import { scanStartupGlobs, type StartupGlobPlan } from "./startup-glob-scan.ts";

if (!parentPort) throw new Error("Guardrails startup glob worker needs a parent port");

const plan: StartupGlobPlan = workerData;
parentPort.postMessage(scanStartupGlobs(plan));
process.exit();
