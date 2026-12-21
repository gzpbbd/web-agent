import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";

const target = process.env.ADMIN_PROXY_TARGET ?? "http://127.0.0.1:4300";

export default defineConfig({
  plugins: [vue()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": {
        target,
        changeOrigin: false,
      },
    },
  },
  preview: {
    host: "127.0.0.1",
    port: 4173,
    proxy: {
      "/api": {
        target,
        changeOrigin: false,
      },
    },
  },
  build: {
    target: "es2022",
  },
});
