import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // DOM tests (*.dom.test.tsx) opt in per file with a `// @vitest-environment jsdom` first line.
    include: ["packages/*/src/**/*.test.ts", "apps/*/src/**/*.test.ts", "apps/*/src/**/*.test.tsx"],
    environment: "node",
  },
});
