import { defineConfig } from '@playwright/test'
import { URL } from '../system.mjs'

export default defineConfig({
  testDir: '.',
  outputDir: 'test-results',
  // One test at a time: the measures read from Editing are counters of the whole system, and the tests time what the
  // clients see against each other, which a busy machine would slow down
  workers: 1,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  forbidOnly: !!process.env.CI,
  reporter: 'list',
  use: { baseURL: URL, actionTimeout: 15_000, trace: 'retain-on-failure' },
})
