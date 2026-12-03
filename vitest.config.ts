import { defineConfig } from 'vitest/config';

export default defineConfig({ test: { include: ['tests/unit/**/*.test.ts', 'apps/web/tests/**/*.test.ts', 'services/api/tests/*.unit.test.ts'] } });
