import { defineConfig } from "playwright/test";

export default defineConfig({
  testDir: "./tests",
  testMatch: "**/*.e2e.ts",
  timeout: 120_000,
  expect: { timeout: 20_000 },
  outputDir: "dist/test-results",
  reporter: [["list"], ["html", { outputFolder: "dist/playwright-report", open: "never" }]],
});
