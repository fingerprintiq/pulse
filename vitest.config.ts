import { defineConfig } from "vitest/config";

// Without it, vitest takes the config of the whole repository.
export default defineConfig({ test: { include: ["test/**/*.test.ts"] } });
