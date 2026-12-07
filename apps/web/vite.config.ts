import zubra from "@zubra/unplugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const api = process.env.API_URL ?? "http://localhost:3000";

export default defineConfig({
  // zubra() first: in a .tsx file a .zb import is a React component (props in, on<Event> handlers out). Typings are
  // checked in (scripts/zubra-types.ts), and this app is never rendered on a server, so no hydration or SSR code.
  plugins: [zubra({ framework: "react", dts: false, hydrate: false, ssr: false }), react()],
  server: {
    port: 5173,
    proxy: {
      "/api": { target: api, changeOrigin: false },
      "/auth": { target: api, changeOrigin: false },
    },
  },
});
