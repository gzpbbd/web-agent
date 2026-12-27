import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";

const target = process.env.ADMIN_PROXY_TARGET ?? "http://127.0.0.1:4300";
// 默认只监听本机；手机等局域网设备访问时用 WEB_HOST=0.0.0.0（见 docs/features/mobile-pwa.md）。
const host = process.env.WEB_HOST ?? "127.0.0.1";
const port = Number(process.env.WEB_PORT ?? 5173);

export default defineConfig({
  plugins: [vue()],
  server: {
    host,
    port,
    strictPort: true,
    proxy: {
      "/api": {
        target,
        changeOrigin: false,
      },
    },
  },
  preview: {
    host,
    port: Number(process.env.WEB_PREVIEW_PORT ?? 4173),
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
