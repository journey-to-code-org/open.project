import zubra from "@zubra/unplugin/vite";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // The web app's .zb components (apps/web/src/zubra) compile in tests as they do in Vite.
  plugins: [zubra({ framework: "react", dts: false })],
  test: {
    // DOM tests (*.dom.test.tsx) opt in per file with a `// @vitest-environment jsdom` first line.
    include: ["packages/*/src/**/*.test.ts", "apps/*/src/**/*.test.ts", "apps/*/src/**/*.test.tsx"],
    environment: "node",
  },
});
