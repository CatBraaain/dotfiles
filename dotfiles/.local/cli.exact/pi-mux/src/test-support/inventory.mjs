import { spyOn } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as mux from "../mux-client";

const { TEST_INVENTORY_ERROR, TEST_CUSTOM_SESSION_DIR, PI_CODING_AGENT_DIR, TEST_SESSIONS } =
  process.env;
const publication = join(PI_CODING_AGENT_DIR, "..", "published.json");
spyOn(mux, "findMux").mockResolvedValue({
  [Symbol.dispose]() {},
  async call({ op }) {
    if (op !== "inventory") throw new Error("Unexpected request: " + op);
    if (TEST_INVENTORY_ERROR) throw new Error(TEST_INVENTORY_ERROR);
    if (TEST_CUSTOM_SESSION_DIR)
      writeFileSync(
        join(PI_CODING_AGENT_DIR, "settings.json"),
        JSON.stringify({ sessionDir: TEST_CUSTOM_SESSION_DIR }),
      );
    const published = existsSync(publication) ? JSON.parse(readFileSync(publication, "utf8")) : {};
    const sessions = JSON.parse(TEST_SESSIONS ?? "[]").map(({ id, cwd, file }) => ({
      id,
      cwd,
      metadata: { cwd, file, startup: "ready" },
      state: published.state ?? null,
      title: published.title ?? null,
      publishPending: null,
    }));
    return { sessions };
  },
});
