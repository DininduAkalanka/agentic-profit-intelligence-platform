import { readFileSync } from 'node:fs';
import { defineConfig } from 'prisma/config';

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: { url: process.env.MIGRATION_DATABASE_URL_FILE ? readFileSync(process.env.MIGRATION_DATABASE_URL_FILE, 'utf8').trim() : process.env.MIGRATION_DATABASE_URL },
});
