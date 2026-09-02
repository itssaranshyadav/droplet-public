import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Static build, not server-rendered: the host stays interchangeable.
export default defineConfig({
  resolve: { alias: { react: "preact/compat", "react-dom": "preact/compat", "react/jsx-runtime": "preact/jsx-runtime" } },
  plugins: [react()],
  build: {
    outDir: "dist",
    sourcemap: false,
    rollupOptions: {
      output: {
        // Split the dependencies out of the app chunk. They change on an upgrade,
        // the app changes on every deploy -- shipping them together means a one-line
        // CSS fix re-downloads the whole of React and supabase-js. Separated, only
        // the small app chunk's hash moves and the rest stays cached.
        manualChunks(id) {
          if (!id.includes("node_modules")) return;
          if (id.includes("@supabase")) return "supabase";
          if (/node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)) return "react";
          return "vendor";
        },
      },
    },
  },
});
