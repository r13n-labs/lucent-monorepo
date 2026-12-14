import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const here = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "worker/**/*.test.ts"],
  },
  resolve: {
    alias: {
      "@": path.resolve(here, "./src"),
      "tailwind-merge": "cn",
      clsx: "cn",
    },
  },
});
