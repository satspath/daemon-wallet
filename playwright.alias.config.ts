import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './src/test/hosted',
  workers: 1,
  use: { launchOptions: { executablePath: process.env.CHROMIUM_PATH } },
  webServer: {
    command: 'node scripts/git-commit-info.js && node_modules/.bin/vite --port 3002 --strictPort',
    port: 3002,
    reuseExistingServer: !process.env.CI,
  },
})
