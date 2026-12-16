import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*oracle*.test.ts"],
    typecheck: {
      enabled: true,
    },
  },
});
