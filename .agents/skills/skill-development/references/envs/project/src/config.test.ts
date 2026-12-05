import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { loadConfig } from "./config";

describe("loadConfig", () => {
  it("reads the settings from a YAML file", async () => {
    const config = await loadConfig("./config/settings.yaml");
    assert.deepEqual(config, { port: 8080, logLevel: "info" });
  });
});
