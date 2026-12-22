import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    // Process-level e2e tests spawn real runners and starve the tightly timed unit tests of CPU
    // when run alongside them; they run separately via vitest.e2e.config.ts (npm run test:e2e).
    exclude: ["test/e2e/**", "**/node_modules/**"],
    testTimeout: 15000,
    hookTimeout: 10000,
  },
});
