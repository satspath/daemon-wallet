#!/usr/bin/env node
// Offline browser integration smoke test for Daemon Wallet's real SatsPath
// payment resolver (`src/lib/satspath.ts`) with real `@satspath/wasm/signed-profile`,
// `@satspath/wasm/wallet`, the isolated `/satspath-compiler.js` Web Worker, and
// the exact production CSP from `public/_headers`.
//
// Usage:
//   CHROMIUM=/usr/bin/chromium node scripts/test-satspath.mjs
// Optional env vars:
//   CHROMIUM             Path to Chromium executable (defaults to Playwright's Chromium)
//   SATSPATH_SCREENSHOT  If set and `dist/index.html` exists, saves settled onboarding using local operator info
//
// Vector attribution:
//   Uses `src/test/fixtures/sdk-signed-onchain.json`, copied verbatim from
//   `satspath-sdk/crates/satspath-wasm/tests/fixtures/sdk-signed-onchain.json`
//   (canonical source: `satspath/satspath` commit
//   2141ec422bf96f0c8193c5b209885c6ef015d819,
//   `crates/satspath-conformance/vectors/sdk-signed-onchain.json`).
//   Public REGTEST vector only; no private keys or secrets.

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'
import { build as viteBuild, loadConfigFromFile } from 'vite'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PUBLIC_DIR = path.join(REPO_ROOT, 'public')
const DIST_DIR = path.join(REPO_ROOT, 'dist')
const HEADERS_FILE = path.join(PUBLIC_DIR, '_headers')
const FIXTURE_FILE = path.join(REPO_ROOT, 'src/test/fixtures/sdk-signed-onchain.json')
const VITE_CONFIG_FILE = path.join(REPO_ROOT, 'vite.config.ts')
const TEMP_PARENT = path.join(REPO_ROOT, 'test-results')

const SMOKE_PREFIX = '/__satspath-smoke__'
const SMOKE_ASSETS_DIR = '__satspath-smoke__/assets'
const COMPILER_WORKER_PATH = '/satspath-compiler.js'
const EXPECTED_WORKER_CSP = "default-src 'none'; script-src 'wasm-unsafe-eval'"
const EXPECTED_AMOUNT_SATS = 21_000
// Public secp256k1 generator point G (non-secret); guaranteed valid pin that does not match the fixture.
const MISMATCHED_IDENTITY_PIN = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
// Verified public `sdk-signed-lightning.json` SHA-256 digests (canonical profile and canonical signed envelope).
const LIGHTNING_PROFILE_HASH = '6301f2e2cce0cfacbb53eb7bd22be1eb60c50de551efd51d385e379c6036e9c2'
const LIGHTNING_ENVELOPE_HASH = 'f978f8ea422020e53613ebae184807961c55fa09599ddae04cdfe6b85020597b'
const MISMATCHED_PROFILE_HASH = '0'.repeat(64)
// Public synthetic Arkade mainnet vector (never pay): Mutinynet fixture receiver re-encoded with the `ark` HRP.
const MAINNET_ARK_DESTINATION =
  'ark1qqcpq7yq3e8hhsx6ml3fud93m7827qggaurtzu3zwsr4a0qs0gf853a2905g6r4ca0xluklz2tc9mj6fx83jt0q9ym6ggt2excluwj3pjf7v5r'
const TESTNET_ARK_DESTINATION =
  'tark1qqcpq7yq3e8hhsx6ml3fud93m7827qggaurtzu3zwsr4a0qs0gf853a2905g6r4ca0xluklz2tc9mj6fx83jt0q9ym6ggt2excluwj3p5m4mdt'
const ARK_OPERATOR_PIN = '03301078808e4f7bc0dadfe29e34b1df8eaf0108ef06b1722274075ebc107a127a'
const ARK_ASP_ORIGIN = 'https://operator.example'
const ARK_NOW_SEC = 1_750_000_000

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
}

function normalizeCsp(value) {
  return String(value ?? '')
    .trim()
    .replace(/;\s*$/, '')
    .replace(/\s+/g, ' ')
}

function parseCloudflareHeaders(raw) {
  const rules = []
  let current = null

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    if (!/^\s/.test(line)) {
      current = { pattern: trimmed, ops: [] }
      rules.push(current)
      continue
    }
    if (!current) continue
    if (trimmed.startsWith('! ')) {
      current.ops.push({ detach: trimmed.slice(2).trim().toLowerCase() })
      continue
    }
    const colon = trimmed.indexOf(':')
    if (colon === -1) continue
    const name = trimmed.slice(0, colon).trim()
    const value = trimmed.slice(colon + 1).trim()
    current.ops.push({ name, key: name.toLowerCase(), value })
  }

  return (pathname) => {
    const headers = new Map()
    for (const rule of rules) {
      const matches =
        rule.pattern === pathname ||
        rule.pattern === '/*' ||
        (rule.pattern.endsWith('/*') && pathname.startsWith(rule.pattern.slice(0, -1)))
      if (!matches) continue
      for (const op of rule.ops) {
        if (op.detach) {
          headers.delete(op.detach)
        } else {
          const prev = headers.get(op.key)
          headers.set(op.key, {
            name: op.name,
            value: prev ? `${prev.value}, ${op.value}` : op.value,
          })
        }
      }
    }
    const result = {}
    for (const { name, value } of headers.values()) {
      result[name] = value
    }
    return result
  }
}

function getHeaderCaseInsensitive(headers, name) {
  const target = name.toLowerCase()
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v
  }
  return undefined
}

function assertStrictCspConfig(headersForPath) {
  const docHeaders = headersForPath('/')
  const docCsp = normalizeCsp(getHeaderCaseInsensitive(docHeaders, 'content-security-policy'))
  assert.ok(docCsp.length > 0, 'public/_headers must define Content-Security-Policy for /*')
  assert.ok(!docCsp.includes("'wasm-unsafe-eval'"), 'Document CSP must not allow wasm-unsafe-eval')
  assert.ok(!docCsp.includes("'unsafe-eval'"), 'Document CSP must not allow unsafe-eval')

  const workerHeaders = headersForPath(COMPILER_WORKER_PATH)
  const workerCsp = normalizeCsp(getHeaderCaseInsensitive(workerHeaders, 'content-security-policy'))
  const workerCache = String(getHeaderCaseInsensitive(workerHeaders, 'cache-control') ?? '')
  assert.equal(
    workerCsp,
    EXPECTED_WORKER_CSP,
    `${COMPILER_WORKER_PATH} CSP must override /* via '! Content-Security-Policy'`,
  )
  assert.ok(workerCache.includes('no-cache'), `${COMPILER_WORKER_PATH} must set Cache-Control: no-cache`)
  return { docCsp, workerCsp }
}

function resolveSafeFile(rootDir, pathname) {
  let decoded
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    return null
  }
  if (decoded.includes('\0')) return null
  const rel = decoded.replace(/^\/+/, '')
  const resolved = path.resolve(rootDir, rel)
  if (resolved !== rootDir && !resolved.startsWith(`${rootDir}${path.sep}`)) return null
  if (!existsSync(resolved)) return null
  const stat = statSync(resolved)
  return stat.isFile() ? resolved : null
}

function isInterceptedProfileUrl(url) {
  return (
    url.protocol === 'https:' &&
    url.hostname === 'example.com' &&
    url.port === '' &&
    !url.username &&
    !url.password &&
    (url.pathname.startsWith('/.well-known/') || url.pathname === '/fetch-fixture-invoice')
  )
}

async function buildSmokeBundle(tempDir) {
  const tempSrcDir = path.join(tempDir, 'src')
  const tempOutDir = path.join(tempDir, 'out')
  mkdirSync(tempSrcDir, { recursive: true })

  const satspathImport = path.relative(tempSrcDir, path.join(REPO_ROOT, 'src/lib/satspath')).replaceAll('\\', '/')
  const satspathProfileImport = path
    .relative(tempSrcDir, path.join(REPO_ROOT, 'src/lib/satspathProfile'))
    .replaceAll('\\', '/')

  writeFileSync(
    path.join(tempSrcDir, 'satspath-smoke.html'),
    [
      '<!doctype html>',
      '<html lang="en">',
      '  <head>',
      '    <meta charset="utf-8" />',
      '    <title>SatsPath Offline Smoke Test</title>',
      '  </head>',
      '  <body>',
      '    <main id="status">loading</main>',
      '    <script type="module" src="./main.js"></script>',
      '  </body>',
      '</html>',
      '',
    ].join('\n'),
  )

  writeFileSync(
    path.join(tempSrcDir, 'main.js'),
    [
      `import { loadSatspathAdapter, resolveSatspath, resolveSatspathOnchain } from ${JSON.stringify(satspathImport)}`,
      `import { discoverSatspathProfile } from ${JSON.stringify(satspathProfileImport)}`,
      '',
      'let retainedLightningDiscovery = null',
      '',
      'const projectDiscoveredPins = (value) => {',
      '  if (value === undefined) return undefined',
      '  const { identityPin, receiverPin, expiresAt } = value',
      '  return receiverPin !== undefined ? { identityPin, receiverPin, expiresAt } : { identityPin, expiresAt }',
      '}',
      '',
      'window.__satspathSmoke = {',
      '  resolveSatspathOnchain,',
      '  resolveSatspath,',
      '  discoverLightningProfileWithSimulatedDns: async ({ alias, amountSats, profileHash, retain = false }) => {',
      "    const sdk = await import('@satspath/wasm/signed-profile')",
      '    const proto = sdk.Bip353Resolver.prototype',
      '    const originalResolveAliasAsync = proto.resolve_alias_async',
      "    const hadOwn = Object.prototype.hasOwnProperty.call(proto, 'resolve_alias_async')",
      '    const observedAliases = []',
      '    let resolvedAt = 0',
      '    // Simulated DNSSEC response in test harness only; HTTPS profile fetch and WASM verification are real.',
      '    proto.resolve_alias_async = async function (requestedAlias) {',
      '      observedAliases.push(requestedAlias)',
      '      resolvedAt = Math.floor(Date.now() / 1000)',
      '      return JSON.stringify({',
      '        name: {',
      "          user: 'verified-lightning',",
      "          domain: 'example.com',",
      "          display: '₿verified-lightning@example.com',",
      "          dns_name: 'verified-lightning.user._bitcoin-payment.example.com',",
      '        },',
      '        bitcoin_uri:',
      "          'bitcoin:?sp-profile=https%3A%2F%2Fexample.com%2F.well-known%2Fsatspath%2Fverified-lightning&sp-profile-hash=' +",
      '          profileHash,',
      '        dnssec_validated: true,',
      '        resolved_at: resolvedAt,',
      '        ttl_seconds: 240,',
      '        warnings: [],',
      '      })',
      '    }',
      '    if (retain) retainedLightningDiscovery = null',
      '    let rawDiscovered',
      '    try {',
      '      rawDiscovered = await discoverSatspathProfile(alias, amountSats)',
      '    } finally {',
      '      if (hadOwn) {',
      '        proto.resolve_alias_async = originalResolveAliasAsync',
      '      } else {',
      '        delete proto.resolve_alias_async',
      '      }',
      '    }',
      "    const hasLoadAdapter = typeof rawDiscovered?.loadAdapter === 'function'",
      '    if (retain && rawDiscovered !== undefined && hasLoadAdapter) {',
      '      retainedLightningDiscovery = rawDiscovered',
      '    }',
      '    return {',
      '      discovered: projectDiscoveredPins(rawDiscovered),',
      '      hasLoadAdapter,',
      '      observedAliases,',
      '      resolvedAt,',
      '      restored: proto.resolve_alias_async === originalResolveAliasAsync,',
      '    }',
      '  },',
      '  resolveRetainedLightning: async (input) => {',
      '    const discovery = retainedLightningDiscovery',
      '    retainedLightningDiscovery = null',
      "    if (!discovery || typeof discovery.loadAdapter !== 'function') {",
      "      throw new Error('Missing retained Lightning discovery loadAdapter')",
      '    }',
      '    return resolveSatspath(',
      '      {',
      '        ...input,',
      '        identityPin: discovery.identityPin,',
      '        receiverPin: discovery.receiverPin,',
      '        requestInvoice: true,',
      '      },',
      '      discovery.loadAdapter,',
      '    )',
      '  },',
      '  verifyArkMainnetWithMockAdapter: async ({ alias, amountSatsText, operatorPin, operatorUrl, handoff, nowSec }) => {',
      '    const requests = []',
      '    const result = await resolveSatspath(',
      '      {',
      "        rail: 'ark',",
      '        alias,',
      '        amountSatsText,',
      "        walletNetwork: 'bitcoin',",
      '        operatorUrl,',
      '        operatorSigner: operatorPin,',
      '        operatorPin,',
      '        onchainAllowed: false,',
      '        offchainAllowed: true,',
      '        nowSec,',
      '      },',
      '      async () => ({',
      '        prepare: async (request) => {',
      '          requests.push(request)',
      '          return handoff',
      '        },',
      '      }),',
      '    )',
      '    return { requests, result }',
      '  },',
      '  probeArkSdkRejectsInvalidConfig: async (request) => {',
      '    const adapter = await loadSatspathAdapter()',
      '    try {',
      '      await adapter.prepare(request)',
      '      return { rejected: false, message: null }',
      '    } catch (err) {',
      '      return { rejected: true, message: err instanceof Error ? err.message : String(err) }',
      '    }',
      '  },',
      '  probeMainThreadWasmCompileBlocked: async () => {',
      '    const minimalWasm = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])',
      '    try {',
      '      await WebAssembly.compile(minimalWasm)',
      '      return { blocked: false, errorName: null }',
      '    } catch (err) {',
      '      return {',
      '        blocked: err instanceof WebAssembly.CompileError,',
      '        errorName: err instanceof Error ? err.name : String(err),',
      '      }',
      '    }',
      '  },',
      '}',
      '',
      "const status = document.getElementById('status')",
      "if (status) status.textContent = 'ready'",
      '',
    ].join('\n'),
  )

  const loaded = await loadConfigFromFile({ command: 'build', mode: 'production' }, VITE_CONFIG_FILE, REPO_ROOT)
  assert.ok(loaded?.config?.resolve?.alias, 'Failed to load resolve.alias from vite.config.ts')

  await viteBuild({
    configFile: false,
    root: tempSrcDir,
    base: '/',
    publicDir: PUBLIC_DIR,
    logLevel: 'warn',
    resolve: loaded.config.resolve,
    worker: loaded.config.worker,
    build: {
      ...loaded.config.build,
      outDir: tempOutDir,
      emptyOutDir: true,
      assetsDir: SMOKE_ASSETS_DIR,
      sourcemap: false,
      rollupOptions: {
        ...loaded.config.build?.rollupOptions,
        input: path.join(tempSrcDir, 'satspath-smoke.html'),
      },
    },
  })

  return tempOutDir
}

function startStaticServer({ smokeOutDir, hasBuiltApp, headersForPath }) {
  const server = createServer((req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Method Not Allowed')
      return
    }

    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = reqUrl.pathname

    let filePath = null
    if (pathname === COMPILER_WORKER_PATH) {
      filePath = resolveSafeFile(smokeOutDir, pathname)
    } else if (pathname === SMOKE_PREFIX || pathname === `${SMOKE_PREFIX}/` || pathname === `${SMOKE_PREFIX}/index.html`) {
      filePath = resolveSafeFile(smokeOutDir, '/satspath-smoke.html')
    } else if (pathname.startsWith(`${SMOKE_PREFIX}/`)) {
      filePath = resolveSafeFile(smokeOutDir, pathname)
    } else if (hasBuiltApp) {
      filePath = resolveSafeFile(DIST_DIR, pathname)
      if (!filePath && !path.posix.basename(pathname).includes('.')) {
        filePath = resolveSafeFile(DIST_DIR, '/index.html')
      }
    }

    if (!filePath) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...headersForPath(pathname) })
      res.end('Not Found')
      return
    }

    const ext = path.extname(filePath).toLowerCase()
    const contentType = MIME_TYPES[ext] ?? 'application/octet-stream'
    const headers = {
      'Content-Type': contentType,
      ...headersForPath(pathname),
    }
    res.writeHead(200, headers)
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    res.end(readFileSync(filePath))
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      assert.ok(addr && typeof addr === 'object', 'Failed to bind ephemeral localhost port')
      resolve({ server, origin: `http://127.0.0.1:${addr.port}` })
    })
  })
}

async function checkAutoMarks(page, size, alt) {
  await page.getByTestId('loading-logo').waitFor({ state: 'detached' })
  await page.evaluate(async () => {
    await document.fonts.ready
  })
  const desktop = page.viewportSize()
  assert.equal(await page.locator('html.palette-dark').count(), 0, 'Expected the initial light palette')
  for (const viewport of [{ width: 390, height: 844 }, desktop]) {
    await page.setViewportSize(viewport)
    for (const variant of ['Carbon', 'Marfil']) {
      // Exercise the root palette override independently of the browser's light preference.
      await page.evaluate((dark) => document.documentElement.classList.toggle('palette-dark', dark), variant === 'Carbon')
      const label = `${size}px ${variant} at ${viewport.width}px`
      const marks = await page.locator('.brand-mark-auto').all()
      assert.ok(marks.length > 0, `${label}: missing auto mark`)
      for (const mark of marks) {
        const image = mark.locator('img:visible')
        assert.equal(await image.count(), 1, `${label}: expected exactly one visible image`)
        await image.evaluate((img) => img.decode())
        const expected = new URL(`/brand/SatsPath-04-${variant}.svg`, page.url()).href
        assert.equal(await image.evaluate((img) => img.currentSrc), expected, `${label}: wrong asset`)
        assert.equal(await mark.getByRole('img').count(), alt ? 1 : 0, `${label}: accessible image count`)
        assert.equal(await image.getAttribute('alt'), alt, `${label}: wrong alt text`)
        const box = await mark.boundingBox()
        const logo = await image.boundingBox()
        assert.ok(box && logo && box.width === size && box.height === size, `${label}: unexpected mark size`)
        assert.deepEqual(logo, box, `${label}: image must fill and be centered in its container`)
      }
    }
  }
}

async function checkWelcomeMark(page) {
  await page.getByTestId('loading-logo').waitFor({ state: 'detached' })
  await page.evaluate(async () => {
    await document.fonts.ready
  })
  const row = page.locator('.dw-init-brand-row')
  const image = row.locator('img:visible')
  const viewports = [{ width: 320, height: 568 }, { width: 390, height: 844 }, page.viewportSize()]
  for (const { width, height } of viewports) {
    await page.setViewportSize({ width, height })
    for (const dark of [true, false]) {
      await page.emulateMedia({ colorScheme: dark ? 'dark' : 'light' })
      await page.waitForFunction((enabled) => document.documentElement.classList.contains('palette-dark') === enabled, dark)
      const variant = dark ? 'Carbon' : 'Marfil'
      assert.equal(await image.count(), 1, 'Expected a single visible welcome mark')
      await image.evaluate((img) => img.decode())
      assert.equal(await image.getAttribute('src'), `/brand/SatsPath-04-${variant}.svg`)
      const landscape = await page.locator('.dw-init-landscape').evaluate((el) => getComputedStyle(el).backgroundImage)
      assert.ok(landscape.includes(dark ? '/brand/cordillera-noche.jpg' : '/brand/cordillera.jpg'), 'Wrong welcome landscape')
      assert.equal(await image.getAttribute('alt'), '')
      assert.equal(await row.getByRole('img').count(), 0, 'The welcome mark should be decorative')
      const box = await image.boundingBox()
      assert.deepEqual([box?.width, box?.height], [40, 40], 'Unexpected welcome mark size at ' + width)
      const text = await row.getByText('SatsPath', { exact: true }).boundingBox()
      assert.ok(text && Math.abs(box.y + box.height / 2 - text.y - text.height / 2) < 1, 'Misaligned welcome mark')
    }
  }
}

async function run() {
  const fixtureRaw = readFileSync(FIXTURE_FILE, 'utf8')
  const fixture = JSON.parse(fixtureRaw)
  const lightning = JSON.parse(readFileSync(path.join(path.dirname(FIXTURE_FILE), 'sdk-signed-lightning.json'), 'utf8'))
  const expectedAlias = fixture.profile.alias
  const expectedPin = fixture.profile.identity_pubkey.toLowerCase()
  const expectedAddress = fixture.profile.methods[0].address
  assert.notEqual(expectedPin, MISMATCHED_IDENTITY_PIN, 'Mismatched pin must differ from fixture pin')
  assert.notEqual(LIGHTNING_PROFILE_HASH, MISMATCHED_PROFILE_HASH, 'Mismatched profile hash must differ from fixture')
  assert.notEqual(
    LIGHTNING_ENVELOPE_HASH,
    MISMATCHED_PROFILE_HASH,
    'Mismatched profile hash must differ from fixture envelope',
  )

  const headersForPath = parseCloudflareHeaders(readFileSync(HEADERS_FILE, 'utf8'))
  const { docCsp, workerCsp } = assertStrictCspConfig(headersForPath)
  const hasBuiltApp = existsSync(path.join(DIST_DIR, 'index.html'))

  mkdirSync(TEMP_PARENT, { recursive: true })
  const tempDir = mkdtempSync(path.join(TEMP_PARENT, 'satspath-smoke-'))
  let server
  let browser

  try {
    const smokeOutDir = await buildSmokeBundle(tempDir)
    assert.ok(existsSync(path.join(smokeOutDir, 'satspath-compiler.js')), 'Missing built /satspath-compiler.js')

    const started = await startStaticServer({ smokeOutDir, hasBuiltApp, headersForPath })
    server = started.server
    const serverOrigin = started.origin

    browser = await chromium.launch({
      headless: true,
      ...(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {}),
    })

    // --- Part 1: Real resolveSatspathOnchain + WASM compiler worker + strict CSP ---
    const smokeContext = await browser.newContext({ reducedMotion: 'reduce' })
    const interceptedProfileUrls = []
    const blockedExternalRequests = []
    const pageErrors = []
    const consoleErrors = []
    const cspViolations = []
    const workerResponses = []
    const wasmResponses = []
    let docResponseCsp = null
    let allowProbeCspViolation = false

    await smokeContext.route('**/*', async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      if (url.origin === serverOrigin) {
        await route.continue()
        return
      }
      if (isInterceptedProfileUrl(url)) {
        if (request.method() === 'OPTIONS') {
          await route.fulfill({
            status: 204,
            headers: {
              'access-control-allow-origin': serverOrigin,
              'access-control-allow-methods': 'GET, OPTIONS',
              'access-control-allow-headers': request.headers()['access-control-request-headers'] ?? 'content-type',
              vary: 'Origin',
            },
          })
          return
        }
        if (request.method() === 'GET') {
          interceptedProfileUrls.push(url.toString())
          let body
          switch (url.pathname) {
            case '/.well-known/satspath/verified-onchain':
              body = fixtureRaw
              break
            case '/.well-known/satspath/verified-lightning':
              body = JSON.stringify(lightning.signed)
              break
            case '/.well-known/satspath/lightning/verified-lightning':
              body = lightning.proof_body
              break
            case '/.well-known/lnurlp/verified-lightning':
              body = JSON.stringify({
                tag: 'payRequest',
                minSendable: 2_500_000,
                maxSendable: 2_500_000,
                callback: 'https://example.com/fetch-fixture-invoice',
              })
              break
            case '/fetch-fixture-invoice':
              if (url.search === '?amount=2500000') body = JSON.stringify({ pr: lightning.invoice })
              break
          }
          if (!body) return route.abort('blockedbyclient')
          await route.fulfill({
            status: 200,
            headers: {
              'content-type': 'application/json; charset=utf-8',
              'access-control-allow-origin': serverOrigin,
              vary: 'Origin',
            },
            body,
          })
          return
        }
      }
      blockedExternalRequests.push(`${request.method()} ${url.toString()}`)
      await route.abort('blockedbyclient')
    })

    const smokePage = await smokeContext.newPage()
    await smokePage.exposeFunction('__reportCspViolation', (directive) => {
      if (!allowProbeCspViolation) cspViolations.push(directive)
    })
    await smokePage.addInitScript(() => {
      document.addEventListener('securitypolicyviolation', (event) => {
        window.__reportCspViolation?.(event.effectiveDirective || event.violatedDirective || 'unknown')
      })
    })
    smokePage.on('pageerror', (err) => pageErrors.push(err.message))
    smokePage.on('console', (msg) => {
      if (msg.type() === 'error' && !allowProbeCspViolation) consoleErrors.push(msg.text())
    })
    smokePage.on('response', (response) => {
      const url = new URL(response.url())
      if (url.origin !== serverOrigin) return
      const headers = response.headers()
      if (url.pathname === `${SMOKE_PREFIX}/`) {
        docResponseCsp = normalizeCsp(headers['content-security-policy'])
      } else if (url.pathname === COMPILER_WORKER_PATH) {
        workerResponses.push({
          status: response.status(),
          csp: normalizeCsp(headers['content-security-policy']),
          cacheControl: headers['cache-control'] ?? '',
        })
      } else if (url.pathname.endsWith('.wasm')) {
        wasmResponses.push({
          status: response.status(),
          contentType: (headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase(),
        })
      }
    })

    await smokePage.goto(`${serverOrigin}${SMOKE_PREFIX}/`, { waitUntil: 'load' })
    await smokePage.waitForFunction(() => Boolean(window.__satspathSmoke))

    assert.equal(docResponseCsp, docCsp, 'Smoke document response CSP must match public/_headers')
    assert.ok(!docResponseCsp.includes("'wasm-unsafe-eval'"), 'Served document CSP must exclude wasm-unsafe-eval')

    const validResult = await smokePage.evaluate(
      (input) => window.__satspathSmoke.resolveSatspathOnchain(input),
      {
        alias: expectedAlias,
        amountSatsText: String(EXPECTED_AMOUNT_SATS),
        identityPin: expectedPin,
        walletNetwork: 'regtest',
        operatorUrl: '',
        onchainAllowed: true,
      },
    )

    assert.equal(validResult.ok, true, `Expected valid signed-profile resolution, got: ${JSON.stringify(validResult)}`)
    assert.ok(
      validResult.verification.displayAlias === expectedAlias ||
        validResult.verification.displayAlias === `₿${expectedAlias}`,
      `Unexpected displayAlias: ${JSON.stringify(validResult.verification.displayAlias)}`,
    )
    assert.ok(
      typeof validResult.verification.verifiedAt === 'number' &&
        Number.isSafeInteger(validResult.verification.verifiedAt) &&
        validResult.verification.verifiedAt > 0,
      `Unexpected verifiedAt: ${JSON.stringify(validResult.verification.verifiedAt)}`,
    )
    assert.deepEqual(validResult.verification, {
      rail: 'onchain',
      alias: expectedAlias,
      displayAlias: validResult.verification.displayAlias,
      address: expectedAddress,
      amountSats: EXPECTED_AMOUNT_SATS,
      network: 'regtest',
      proofSource: 'signed_profile',
      proofSubject: expectedPin,
      expiresAt: null,
      verifiedAt: validResult.verification.verifiedAt,
      operatorUrl: '',
    })

    assert.ok(interceptedProfileUrls.length >= 1, 'Expected at least one intercepted https://example.com/.well-known/ request')
    assert.ok(workerResponses.length >= 1, `Expected ${COMPILER_WORKER_PATH} worker request`)
    for (const workerRes of workerResponses) {
      assert.equal(workerRes.status, 200, `${COMPILER_WORKER_PATH} must respond 200`)
      assert.equal(workerRes.csp, workerCsp, `${COMPILER_WORKER_PATH} response CSP mismatch`)
      assert.ok(workerRes.cacheControl.includes('no-cache'), `${COMPILER_WORKER_PATH} must respond with no-cache`)
    }
    assert.ok(wasmResponses.length >= 1, 'Expected at least one same-origin .wasm request')
    for (const wasmRes of wasmResponses) {
      assert.equal(wasmRes.status, 200, 'WASM asset must respond 200')
      assert.equal(wasmRes.contentType, 'application/wasm', 'WASM asset must use application/wasm MIME type')
    }

    const mismatchResult = await smokePage.evaluate(
      (input) => window.__satspathSmoke.resolveSatspathOnchain(input),
      {
        alias: expectedAlias,
        amountSatsText: String(EXPECTED_AMOUNT_SATS),
        identityPin: MISMATCHED_IDENTITY_PIN,
        walletNetwork: 'regtest',
        operatorUrl: '',
        onchainAllowed: true,
      },
    )

    assert.equal(mismatchResult.ok, false, 'Mismatched identity pin must be rejected')
    assert.ok(
      mismatchResult.code === 'resolution_failed' || mismatchResult.code === 'verification_failed',
      `Expected SDK/verifier pin rejection, got: ${JSON.stringify(mismatchResult)}`,
    )

    const resolve = (input) => smokePage.evaluate((req) => window.__satspathSmoke.resolveSatspath(req), input)
    const lnRequest = {
      rail: 'lightning',
      alias: lightning.signed.profile.alias,
      amountSatsText: '2500',
      walletNetwork: 'signet',
      operatorUrl: '',
      onchainAllowed: false,
      offchainAllowed: true,
      identityPin: lightning.signed.profile.identity_pubkey,
      receiverPin: lightning.receiver,
    }
    const before = interceptedProfileUrls.length
    assert.equal((await resolve(lnRequest)).code, 'invoice_consent_required')
    const arkInvalidBase = {
      rail: 'ark',
      alias: 'alice@example.com',
      amountSatsText: String(EXPECTED_AMOUNT_SATS),
      walletNetwork: 'bitcoin',
      operatorUrl: ARK_ASP_ORIGIN,
      operatorSigner: ARK_OPERATOR_PIN,
      operatorPin: ARK_OPERATOR_PIN,
      onchainAllowed: false,
      offchainAllowed: true,
    }
    assert.equal((await resolve({ ...arkInvalidBase, walletNetwork: 'mainnet' })).code, 'unsupported_network')
    assert.equal((await resolve({ ...arkInvalidBase, operatorUrl: 'http://operator.example' })).code, 'invalid_operator_origin')
    assert.equal((await resolve({ ...arkInvalidBase, operatorPin: MISMATCHED_IDENTITY_PIN })).code, 'invalid_operator_pin')
    assert.equal((await resolve({ ...arkInvalidBase, offchainAllowed: false })).code, 'offchain_not_allowed')

    const mainnetArkHandoff = {
      alias: 'alice@example.com',
      rail: 'ark',
      amount_sats: EXPECTED_AMOUNT_SATS,
      network: 'bitcoin',
      payment_uri: `bitcoin:?ark=${MAINNET_ARK_DESTINATION}&amount=0.00021000`,
      proof: {
        source: 'dnssec',
        dns_name: 'alice.user._bitcoin-payment.example.com',
        expires_at: ARK_NOW_SEC + 180,
      },
    }
    const verifyArkMainnet = (handoff) =>
      smokePage.evaluate(
        (args) => window.__satspathSmoke.verifyArkMainnetWithMockAdapter(args),
        {
          alias: 'alice@example.com',
          amountSatsText: String(EXPECTED_AMOUNT_SATS),
          operatorPin: ARK_OPERATOR_PIN,
          operatorUrl: ARK_ASP_ORIGIN,
          handoff,
          nowSec: ARK_NOW_SEC,
        },
      )
    const arkOk = await verifyArkMainnet(mainnetArkHandoff)
    assert.equal(arkOk.result.ok, true, `Expected valid offline Ark mainnet verification, got: ${JSON.stringify(arkOk)}`)
    assert.deepEqual(arkOk.requests, [
      {
        rail: 'ark',
        network: 'mainnet',
        alias: 'alice@example.com',
        amountSats: EXPECTED_AMOUNT_SATS,
        operatorPin: ARK_OPERATOR_PIN,
        aspOrigin: ARK_ASP_ORIGIN,
      },
    ])
    assert.equal(arkOk.result.verification.network, 'bitcoin')
    assert.equal(arkOk.result.verification.address, MAINNET_ARK_DESTINATION)
    assert.equal(arkOk.result.verification.amountSats, EXPECTED_AMOUNT_SATS)
    assert.equal(arkOk.result.verification.operatorPin, ARK_OPERATOR_PIN)
    assert.equal(
      (await verifyArkMainnet({ ...mainnetArkHandoff, network: 'mainnet' })).result.code,
      'network_mismatch',
    )
    assert.equal(
      (await verifyArkMainnet({ ...mainnetArkHandoff, network: 'mutinynet' })).result.code,
      'network_mismatch',
    )
    assert.equal(
      (
        await verifyArkMainnet({
          ...mainnetArkHandoff,
          payment_uri: `bitcoin:?ark=${TESTNET_ARK_DESTINATION}&amount=0.00021000`,
        })
      ).result.code,
      'invalid_ark_address',
    )
    assert.equal(
      (
        await verifyArkMainnet({
          ...mainnetArkHandoff,
          payment_uri: `bitcoin:?ark=${MAINNET_ARK_DESTINATION}&amount=0.00021001`,
        })
      ).result.code,
      'invalid_ark_address',
    )

    const invalidSdkArkConfigs = [
      {
        rail: 'ark',
        alias: 'alice@example.com',
        amountSats: EXPECTED_AMOUNT_SATS,
        network: 'mainnet',
        operatorPin: ARK_OPERATOR_PIN,
        aspOrigin: 'http://operator.example',
      },
      {
        rail: 'ark',
        alias: 'alice@example.com',
        amountSats: EXPECTED_AMOUNT_SATS,
        network: 'mainnet',
        operatorPin: ARK_OPERATOR_PIN.slice(2),
        aspOrigin: ARK_ASP_ORIGIN,
      },
      {
        rail: 'ark',
        alias: 'alice@example.com',
        amountSats: EXPECTED_AMOUNT_SATS,
        network: 'bitcoin',
        operatorPin: ARK_OPERATOR_PIN,
        aspOrigin: ARK_ASP_ORIGIN,
      },
      {
        rail: 'ark',
        alias: 'alice@example.com',
        amountSats: 0,
        network: 'mainnet',
        operatorPin: ARK_OPERATOR_PIN,
        aspOrigin: ARK_ASP_ORIGIN,
      },
    ]
    for (const invalidConfig of invalidSdkArkConfigs) {
      const denial = await smokePage.evaluate(
        (req) => window.__satspathSmoke.probeArkSdkRejectsInvalidConfig(req),
        invalidConfig,
      )
      assert.equal(denial.rejected, true, `Expected real SDK denial for ${JSON.stringify(invalidConfig)}`)
      assert.match(denial.message ?? '', /SatsPath adapter error \(ark:input\)/)
    }
    assert.equal(interceptedProfileUrls.length, before)
    console.log('PASS SatsPath Arkade mainnet: offline bitcoin<->mainnet mapping, ark1 checks, and real SDK invalid-config denial')
    // DNSSEC lookup is simulated via temporary prototype interception; HTTPS profile fetch and
    // signature/canonical-hash verification run through the real initialized WASM/SDK.
    const lnAlias = lightning.signed.profile.alias
    const lnIdentityPin = lightning.signed.profile.identity_pubkey.toLowerCase()
    const lnReceiverPin = lightning.receiver.toLowerCase()
    const discoverProfile = (profileHash, retain = false) =>
      smokePage.evaluate(
        (args) => window.__satspathSmoke.discoverLightningProfileWithSimulatedDns(args),
        { alias: lnAlias, amountSats: 2500, profileHash, retain },
      )
    const profileFetchCount = () =>
      interceptedProfileUrls.filter((u) => u.endsWith('/.well-known/satspath/verified-lightning')).length
    const lnurlFetchCount = () => interceptedProfileUrls.filter((u) => u.includes('/.well-known/lnurlp/')).length
    const invoiceFetchCount = () => interceptedProfileUrls.filter((u) => u.includes('/fetch-fixture-invoice')).length

    const profileFetchesBeforeMismatch = profileFetchCount()
    const mismatchDiscovery = await discoverProfile(MISMATCHED_PROFILE_HASH)
    assert.equal(mismatchDiscovery.restored, true, 'Bip353Resolver prototype must be restored after mismatch test')
    assert.deepEqual(mismatchDiscovery.observedAliases, [lnAlias])
    assert.equal(
      mismatchDiscovery.discovered,
      undefined,
      `Mismatched sp-profile-hash must return no pins, got: ${JSON.stringify(mismatchDiscovery.discovered)}`,
    )
    assert.equal(mismatchDiscovery.hasLoadAdapter, false, 'Mismatched sp-profile-hash must not return loadAdapter')
    assert.equal(
      profileFetchCount(),
      profileFetchesBeforeMismatch + 1,
      'Expected fixture profile fetch before rejecting mismatched sp-profile-hash',
    )
    assert.equal(lnurlFetchCount(), 0, 'Discovery mismatch must not fetch LNURL metadata')
    assert.equal(invoiceFetchCount(), 0, 'Discovery mismatch must not request an invoice')

    // Check envelope digest first, then retain the canonical profile discovery's loadAdapter for the positive invoice.
    let discoveredFromProfile
    for (const [label, profileHash, retain] of [
      ['canonical signed envelope', LIGHTNING_ENVELOPE_HASH, false],
      ['canonical profile', LIGHTNING_PROFILE_HASH, true],
    ]) {
      const fetchesBefore = profileFetchCount()
      const outcome = await discoverProfile(profileHash, retain)
      assert.equal(outcome.restored, true, `Bip353Resolver prototype must be restored after ${label} test`)
      assert.deepEqual(outcome.observedAliases, [lnAlias])
      assert.equal(profileFetchCount(), fetchesBefore + 1, `Expected fixture profile fetch for ${label} digest`)
      assert.equal(outcome.hasLoadAdapter, true, `Expected loadAdapter closure for ${label} digest`)
      assert.deepEqual(
        outcome.discovered,
        {
          identityPin: lnIdentityPin,
          receiverPin: lnReceiverPin,
          expiresAt: outcome.resolvedAt + 240,
        },
        `Expected real WASM-verified pins for ${label} digest`,
      )
      assert.equal(lnurlFetchCount(), 0, `Discovery (${label}) must not fetch LNURL metadata`)
      assert.equal(invoiceFetchCount(), 0, `Discovery (${label}) must not request an invoice`)
      if (retain) discoveredFromProfile = outcome.discovered
    }
    assert.ok(discoveredFromProfile, 'Missing discovered Lightning pins from canonical profile digest')
    console.log(
      'PASS SatsPath Lightning discovery: simulated DNS sp-profile-hash (envelope + profile digests), real WASM verification, mismatch returns no pins or adapter before invoice',
    )

    const profileFetchesAfterCommittedDiscovery = profileFetchCount()
    // Reuse the committed discovery's loadAdapter inside the page so ChainResolver reads its seeded local_registry.
    const ln = await smokePage.evaluate(
      (req) => window.__satspathSmoke.resolveRetainedLightning(req),
      lnRequest,
    )
    assert.equal(ln.ok, true, 'Signet invoice verification failed: ' + ln.code)
    assert.equal(ln.verification.rail, 'lightning')
    assert.equal(ln.verification.network, 'signet')
    assert.equal(ln.verification.amountSats, 2500)
    assert.equal(ln.verification.proofSubject, discoveredFromProfile.identityPin)
    assert.equal(ln.verification.receiverPin, discoveredFromProfile.receiverPin)
    assert.ok(ln.verification.address === lightning.invoice, 'The exact BOLT11 must be preserved')
    assert.equal(
      profileFetchCount(),
      profileFetchesAfterCommittedDiscovery,
      'Committed discovery loadAdapter must not re-fetch the signed profile',
    )
    assert.equal(invoiceFetchCount(), 1)
    const wrongReceiver = await resolve({
      ...lnRequest,
      receiverPin: lightning.signed.profile.identity_pubkey,
      requestInvoice: true,
    })
    assert.equal(wrongReceiver.ok, false)
    console.log('PASS SatsPath Lightning: Signet 2500 sats, explicit consent, exact invoice and receiver pin')

    assert.deepEqual(blockedExternalRequests, [], `Unexpected external requests: ${blockedExternalRequests.join(', ')}`)
    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join(' | ')}`)
    assert.deepEqual(cspViolations, [], `Unexpected CSP violations: ${cspViolations.join(', ')}`)
    assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join(' | ')}`)

    // Confirm the main document CSP genuinely blocks direct WebAssembly compilation.
    allowProbeCspViolation = true
    const probe = await smokePage.evaluate(() => window.__satspathSmoke.probeMainThreadWasmCompileBlocked())
    allowProbeCspViolation = false
    assert.equal(probe.blocked, true, `Expected main-thread WebAssembly.compile to be blocked by CSP, got: ${JSON.stringify(probe)}`)

    await smokeContext.close()
    console.log(
      `PASS satspath smoke: address=${expectedAddress} amountSats=${EXPECTED_AMOUNT_SATS} ` +
        `workerCsp="${workerCsp}" mismatch=${mismatchResult.code}`,
    )

    // --- Part 2 (bonus): Built app branded first-launch page on the same server ---
    if (hasBuiltApp) {
      const appContext = await browser.newContext({ reducedMotion: 'reduce', colorScheme: 'light', serviceWorkers: 'block' })
      const appPageErrors = []
      const appCspViolations = []
      let appDocCsp = null

      await appContext.routeWebSocket('**/*', (socket) => socket.close())
      await appContext.route('**/*', async (route) => {
        const url = new URL(route.request().url())
        if (url.origin === serverOrigin || url.protocol === 'data:' || url.protocol === 'blob:') {
          await route.continue()
          return
        }
        await route.abort('blockedbyclient')
      })

      const appPage = await appContext.newPage()
      await appPage.exposeFunction('__reportAppCspViolation', (directive) => appCspViolations.push(directive))
      await appPage.addInitScript(() => {
        document.addEventListener('securitypolicyviolation', (event) => {
          window.__reportAppCspViolation?.(event.effectiveDirective || event.violatedDirective || 'unknown')
        })
      })
      appPage.on('pageerror', (err) => appPageErrors.push(err.message))
      appPage.on('response', (response) => {
        const url = new URL(response.url())
        if (url.origin === serverOrigin && url.pathname === '/') {
          appDocCsp = normalizeCsp(response.headers()['content-security-policy'])
        }
      })

      await appPage.goto(`${serverOrigin}/`, { waitUntil: 'domcontentloaded' })
      assert.equal(appDocCsp, docCsp, 'Built app document CSP must match public/_headers')
      // A blocked operator replaces onboarding with Unavailable, the original 88px regression.
      await appPage.getByText('Operator unreachable', { exact: true }).waitFor({ timeout: 15_000 })
      await checkAutoMarks(appPage, 88, 'Daemon Wallet')

      // Only answer the read-only boot probe locally. No wallet setup or persistent theme changes.
      await appPage.route('**/v1/info', (route) => {
        const method = route.request().method()
        const headers = {
          'access-control-allow-origin': serverOrigin,
          'access-control-allow-methods': 'GET, OPTIONS',
          'access-control-allow-headers': 'x-build-version, x-sdk-version',
        }
        if (method === 'OPTIONS') return route.fulfill({ status: 204, headers })
        if (method !== 'GET') return route.abort('blockedbyclient')
        return route.fulfill({
          headers,
          json: { network: 'regtest', signerPubkey: MISMATCHED_IDENTITY_PIN },
        })
      })
      await appPage.reload({ waitUntil: 'domcontentloaded' })
      await appPage.getByRole('button', { name: 'Create wallet', exact: true, disabled: false }).waitFor({ timeout: 15_000 })
      await appPage.getByRole('heading', { name: 'Daemon Wallet', level: 1, exact: true }).waitFor({ state: 'visible', timeout: 15_000 })
      await checkWelcomeMark(appPage)
      const language = appPage.locator('.dw-init-language').getByRole('combobox')
      for (const [code, action] of [['es', 'Crear wallet'], ['pt', 'Criar carteira'], ['en', 'Create wallet']]) {
        await language.selectOption(code)
        await appPage.getByRole('button', { name: action, exact: true }).waitFor({ timeout: 5000 })
        await appPage.waitForFunction((lang) => document.documentElement.lang === lang, code, { timeout: 5000 })
        assert.equal(await appPage.evaluate(() => JSON.parse(localStorage.getItem('config')).language), code)
      }
      console.log('PASS welcome language selection and persistence')
      const title = await appPage.title()
      assert.match(title, /Daemon Wallet/i, `Unexpected app title: ${title}`)
      assert.equal(await appPage.getByText('SatsPath', { exact: true }).isVisible(), true, 'Expected SatsPath brand text')
      assert.deepEqual(appPageErrors, [], `Unexpected app page errors: ${appPageErrors.join(' | ')}`)
      assert.deepEqual(appCspViolations, [], `Unexpected app CSP violations: ${appCspViolations.join(', ')}`)

      if (process.env.SATSPATH_SCREENSHOT) {
        const screenshotPath = path.resolve(process.env.SATSPATH_SCREENSHOT)
        mkdirSync(path.dirname(screenshotPath), { recursive: true })
        await appPage.screenshot({ path: screenshotPath, fullPage: true })
        console.log(`PASS screenshot saved: ${screenshotPath}`)
      }

      // Verify the real onboarding path without creating credentials.
      await appPage.getByRole('button', { name: 'Create wallet', exact: true }).click()
      const password = appPage.getByTestId('new-password').locator('input')
      await password.waitFor()
      await password.fill('unmatched')
      await appPage.locator('.buttons-on-bottom button').first().filter({ hasText: /match/i }).waitFor()
      assert.equal(await appPage.locator('.buttons-on-bottom button').first().isDisabled(), true)
      await appPage.getByTestId('header-back-btn').click()
      await appPage.getByRole('button', { name: 'Create wallet', exact: true }).waitFor()

      // Exercise a deferred screen without entering any credentials. A missing
      // chunk must let the user go back even when a full reload would fail.
      const restore = appPage.getByRole('button', { name: 'Restore wallet', exact: true })
      await appPage.route('**/assets/*.js', (route) => route.abort('failed'), { times: 1 })
      await restore.click()
      await appPage.getByRole('button', { name: 'Reload', exact: true }).waitFor({ timeout: 10_000 })
      await appPage.getByTestId('header-back-btn').click()
      await restore.waitFor({ timeout: 10_000 })
      await appPage.reload({ waitUntil: 'domcontentloaded' })
      await restore.click()
      await appPage.getByTestId('header-title-restore-wallet').waitFor({ timeout: 10_000 })
      // A deferred page must use the same paper, controls and system bar as welcome.
      for (const dark of [true, false]) {
        await appPage.emulateMedia({ colorScheme: dark ? 'dark' : 'light' })
        const paper = dark ? '#12110f' : '#f6f1e6'
        await appPage.waitForFunction((color) => document.querySelector('meta[name="theme-color"]').content === color, paper)
        const surface = await appPage.evaluate(() => {
          const background = (selector) => getComputedStyle(document.querySelector(selector)).backgroundColor
          return ['body', '.header', '.buttons-on-bottom'].map(background)
        })
        assert.deepEqual(surface, Array(3).fill(dark ? 'rgb(18, 17, 15)' : 'rgb(246, 241, 230)'))
      }
      await appPage.getByTestId('header-back-btn').click()
      await restore.waitFor({ timeout: 10_000 })
      console.log('PASS deferred restore screen and recovery from a failed chunk')

      // A home-screen launch on iOS omits Safari, just like an embedded WKWebView.
      // Use only a locked fixture in this disposable context. Never unlock or register a credential.
      await appPage.setViewportSize({ width: 390, height: 844 })
      await appPage.addInitScript(() => {
        Object.defineProperty(navigator, 'standalone', { value: true })
        Object.defineProperty(navigator, 'userAgent', {
          value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
        })
        localStorage.setItem('wallet', JSON.stringify({ pubkey: 'locked-fixture', passkeyPrf: true, nextRollover: 0 }))
      })
      await appPage.reload({ waitUntil: 'domcontentloaded' })
      await appPage.getByRole('button', { name: 'Unlock with your passkey', exact: true }).waitFor({ timeout: 15_000 })
      assert.equal(await appPage.locator('.startup').isVisible(), false)
      assert.deepEqual(appPageErrors, [])
      assert.deepEqual(appCspViolations, [])
      console.log('PASS installed iPhone profile: stored wallet reaches unlock')

      // The CSP-approved bootstrap and startup CSS must work even without React.
      await appPage.emulateMedia({ colorScheme: 'dark' })
      await appPage.route('**/assets/index-*.js', (route) => route.abort('failed'))
      await appPage.reload({ waitUntil: 'domcontentloaded' })
      const startupPaper = await appPage.locator('.startup').evaluate((el) => getComputedStyle(el).backgroundColor)
      assert.equal(startupPaper, 'rgb(18, 17, 15)')
      await appPage.locator('.startup a').waitFor({ state: 'visible', timeout: 12_000 })
      assert.deepEqual(appCspViolations, [])
      console.log('PASS failed bundle: dark Papel startup and retry visible under CSP')
      await appContext.close()
      console.log('PASS built app: offline and onboarding marks centered in light/dark on phone and desktop')
    } else {
      console.log('SKIP built app first-launch check: dist/index.html not found')
    }
  } finally {
    await browser?.close()
    await new Promise((resolve) => (server ? server.close(resolve) : resolve()))
    rmSync(tempDir, { recursive: true, force: true })
  }
}

run().catch((err) => {
  console.error('FAIL satspath smoke:', err instanceof Error ? err.stack ?? err.message : err)
  process.exitCode = 1
})
