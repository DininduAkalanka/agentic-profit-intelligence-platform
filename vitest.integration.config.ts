import { defineConfig } from 'vitest/config';

export default defineConfig({ test: { include: ['services/api/tests/**/*.integration.test.ts'], fileParallelism: false } });
