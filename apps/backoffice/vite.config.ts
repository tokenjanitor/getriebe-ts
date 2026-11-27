import { defineConfig } from "vite";

const apiOrigin = process.env.GETRIEBE_API_ORIGIN ?? "http://127.0.0.1:3000";

export default defineConfig({
  server: {
    host: "127.0.0.1",
    proxy: {
      "/api": {
        target: apiOrigin,
        changeOrigin: true,
        configure(proxy) {
          proxy.on("proxyReq", (outgoing, request) => {
            if (request.headers.origin === `http://${request.headers.host}`)
              outgoing.setHeader("origin", new URL(apiOrigin).origin);
          });
        },
      },
    },
  },
});
