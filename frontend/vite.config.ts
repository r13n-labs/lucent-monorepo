import path from "node:path";
import { fileURLToPath } from "node:url";
import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const here = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  plugins: [react(), tailwindcss(), cloudflare()],
  resolve: {
    // Keep a single React instance for peer-dependent effect packages (metal-fx).
    dedupe: ["react", "react-dom"],
    alias: {
      "@": path.resolve(here, "./src"),
      // Transitive imports (e.g. class-variance-authority) keep one merge engine.
      "tailwind-merge": "cn",
      clsx: "cn",
      react: path.resolve(here, "./node_modules/react"),
      "react-dom": path.resolve(here, "./node_modules/react-dom"),
      "react/jsx-runtime": path.resolve(here, "./node_modules/react/jsx-runtime.js"),
      "react/jsx-dev-runtime": path.resolve(
        here,
        "./node_modules/react/jsx-dev-runtime.js",
      ),
    },
  },
  optimizeDeps: {
    include: ["metal-fx"],
  },
  define: {
    global: 'globalThis',
  },
  server: {
    proxy: {
      "/soroban": {
        target: "http://localhost:8000",
        changeOrigin: true,
      },
      "/friendbot": {
        target: "http://localhost:8000",
        changeOrigin: true,
      },
      "/horizon": {
        target: "http://localhost:8000",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/horizon/, "") || "/",
      },
    },
  },
})
