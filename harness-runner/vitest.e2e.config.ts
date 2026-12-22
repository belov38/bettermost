import { defineConfig } from "vitest/config";

// Process-level e2e suite: needs `npm run build` first (it spawns dist/index.js).
export default defineConfig({
  test: {
    environment: "node",
    include: ["test/e2e/**/*.test.ts"],
    testTimeout: 30000,
    hookTimeout: 15000,
  },
});
