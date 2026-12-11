import { defineConfig } from "vite";

export default defineConfig({
  server: {
    host: "127.0.0.1",
    port: 5173,
    allowedHosts: true,
  },
  preview: {
    host: "127.0.0.1",
    port: 4173,
    allowedHosts: true,
  },
  optimizeDeps: {
    include: ["kalidokit"],
  },
  build: {
    target: "es2022",
    sourcemap: true,
  },
});
