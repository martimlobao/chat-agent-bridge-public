import path from 'node:path'
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: './wrangler.example.jsonc' },
      miniflare: {
        bindings: {
          COLLECTOR_TOKEN: 'test-collector-token',
          APP_ORIGIN: 'https://app.test',
          ACCESS_AUD: 'test-aud',
          ACCESS_ISSUER: 'https://access.test',
          TEST_MIGRATIONS: await readD1Migrations(path.join(import.meta.dirname, 'migrations')),
        },
        // Empty database for upgrading a populated 0001 schema in migration.test.ts.
        d1Databases: ['MIGRATION_DB'],
      },
    })),
  ],
  test: {
    setupFiles: ['./test/apply-migrations.ts'],
  },
})
