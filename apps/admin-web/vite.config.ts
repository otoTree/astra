import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      // The Bun admin API uses ADMIN_API_PORT from the local runtime
      // environment (4101 by default). Keep the dev proxy aligned with it;
      // 54101 is the optional external/local alias, not the service port.
      "/admin": "http://127.0.0.1:4101",
    },
  },
});
