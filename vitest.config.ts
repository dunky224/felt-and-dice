import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // The PostgreSQL tests share one database and recreate its tables.
    fileParallelism: false,
    include: ["test/**/*.test.ts"],
  },
});
