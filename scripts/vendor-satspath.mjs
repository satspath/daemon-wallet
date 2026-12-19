#!/usr/bin/env node
// Refreshes the vendored @satspath/wasm tarball from a clean checkout of
// github.com/satspath/satspath-sdk whose pkg/release directory has been built
// with `node crates/satspath-wasm/scripts/build-package.mjs pkg/release`.
//
// Usage:
//   node scripts/vendor-satspath.mjs <path-to-satspath-sdk-checkout>

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const EXPECTED_PACKAGE_NAME = '@satspath/wasm'
const EXPECTED_REPO = 'github.com/satspath/satspath-sdk'
const BUILD_COMMAND = 'node crates/satspath-wasm/scripts/build-package.mjs pkg/release'
const VENDOR_TARBALL_REL = 'vendor/satspath-wasm.tgz'
const VENDOR_PROVENANCE_REL = 'vendor/satspath-wasm.provenance.json'
const PACKAGE_SPEC = `file:${VENDOR_TARBALL_REL}`
const PKG_SUBDIR = 'pkg/release'

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/
const ORIGIN_RE = /^(?:https:\/\/|ssh:\/\/git@|git@)github\.com[:/]satspath\/satspath-sdk(?:\.git)?\/?$/i
const FORBIDDEN_SCRIPTS = [
  'preinstall',
  'install',
  'postinstall',
  'preprepare',
  'prepare',
  'postprepare',
  'prepack',
  'postpack',
]

function fail(message) {
  console.error(`vendor-satspath: ${message}`)
  process.exit(1)
}

function run(cmd, args, options = {}) {
  try {
    return execFileSync(cmd, args, {
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...options,
    })
  } catch (error) {
    const stderr = typeof error.stderr === 'string' ? error.stderr.trim() : ''
    const detail = stderr ? `\n${stderr}` : ''
    throw new Error(`Command failed: ${cmd} ${args.join(' ')}${detail}`)
  }
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeRelFile(raw, label) {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new Error(`Invalid ${label} path in package.json`)
  }
  if (raw.includes('\0') || path.isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw)) {
    throw new Error(`Disallowed absolute or invalid ${label} path: ${raw}`)
  }
  const posixRaw = raw.replaceAll('\\', '/')
  const normalized = path.posix.normalize(posixRaw).replace(/^\.\//, '')
  if (normalized === '' || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    throw new Error(`Disallowed traversal in ${label} path: ${raw}`)
  }
  return normalized
}

function collectExportPaths(value, out) {
  if (typeof value === 'string') {
    if (!value.includes('*')) {
      out.add(normalizeRelFile(value, 'exports'))
    }
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectExportPaths(item, out)
    }
    return
  }
  if (isPlainObject(value)) {
    for (const nested of Object.values(value)) {
      collectExportPaths(nested, out)
    }
  }
}

function validatePackageJson(pkg, label) {
  if (!isPlainObject(pkg)) {
    throw new Error(`${label} must be a JSON object`)
  }
  if (pkg.name !== EXPECTED_PACKAGE_NAME) {
    throw new Error(`Expected package name "${EXPECTED_PACKAGE_NAME}" in ${label}, got ${JSON.stringify(pkg.name)}`)
  }
  if (typeof pkg.version !== 'string' || !SEMVER_RE.test(pkg.version)) {
    throw new Error(`Expected valid semver version in ${label}, got ${JSON.stringify(pkg.version)}`)
  }
  if (pkg.scripts !== undefined) {
    if (!isPlainObject(pkg.scripts)) {
      throw new Error(`Expected "scripts" to be an object in ${label}`)
    }
    for (const scriptName of FORBIDDEN_SCRIPTS) {
      if (Object.hasOwn(pkg.scripts, scriptName)) {
        throw new Error(`Refusing package with lifecycle script "${scriptName}" in ${label}`)
      }
    }
  }
}

function collectRegularFiles(rootDir, currentRel = '', files = new Set()) {
  const currentDir = currentRel ? path.join(rootDir, currentRel) : rootDir
  for (const entry of readdirSync(currentDir)) {
    const rel = currentRel ? `${currentRel}/${entry}` : entry
    const full = path.join(rootDir, rel)
    const stat = lstatSync(full)
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing symlink in ${PKG_SUBDIR}: ${rel}`)
    }
    if (stat.isDirectory()) {
      collectRegularFiles(rootDir, rel, files)
    } else if (stat.isFile()) {
      files.add(rel)
    } else {
      throw new Error(`Refusing special file in ${PKG_SUBDIR}: ${rel}`)
    }
  }
  return files
}

function copyTree(srcDir, destDir) {
  mkdirSync(destDir, { recursive: true })
  for (const entry of readdirSync(srcDir)) {
    const srcPath = path.join(srcDir, entry)
    const destPath = path.join(destDir, entry)
    const stat = lstatSync(srcPath)
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing symlink while staging: ${srcPath}`)
    }
    if (stat.isDirectory()) {
      copyTree(srcPath, destPath)
    } else if (stat.isFile()) {
      copyFileSync(srcPath, destPath)
    } else {
      throw new Error(`Refusing special file while staging: ${srcPath}`)
    }
  }
}

function assertCleanSdkCheckout(sdkRoot) {
  const output = run('git', ['-C', sdkRoot, 'status', '--porcelain=v1', '-z', '--untracked-files=all'])
  const tokens = output.split('\0').filter((entry) => entry.length > 0)
  const offending = []

  for (let i = 0; i < tokens.length; i += 1) {
    const record = tokens[i]
    const status = record.slice(0, 2)
    const relPath = record.slice(3)
    if (status[0] === 'R' || status[0] === 'C') {
      i += 1
    }
    // Allow build output inside pkg/release if it is not gitignored.
    if (status === '??' && relPath.startsWith(`${PKG_SUBDIR}/`)) {
      continue
    }
    offending.push(`${status} ${relPath}`)
  }

  if (offending.length > 0) {
    throw new Error(
      `SDK checkout is not clean (unexpected changes outside untracked ${PKG_SUBDIR}/):\n  ${offending.join('\n  ')}`,
    )
  }
}

function atomicWrite(targetPath, contents) {
  const dir = path.dirname(targetPath)
  mkdirSync(dir, { recursive: true })
  const tempPath = path.join(dir, `.${path.basename(targetPath)}.${process.pid}.tmp`)
  try {
    writeFileSync(tempPath, contents)
    renameSync(tempPath, targetPath)
  } catch (error) {
    rmSync(tempPath, { force: true })
    throw error
  }
}

function hasDependency(walletPkg, name) {
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    if (isPlainObject(walletPkg[field]) && Object.hasOwn(walletPkg[field], name)) {
      return true
    }
  }
  return false
}

function inspectPackedTarball(tarballPath, expectedVersion, expectedCommit, requiredFiles) {
  const listing = run('tar', ['-tzf', tarballPath])
  const entries = listing
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)

  const fileEntries = new Set()
  for (const entry of entries) {
    if (entry.includes('\0') || path.posix.isAbsolute(entry) || entry.split('/').includes('..')) {
      throw new Error(`Unsafe tarball entry path: ${entry}`)
    }
    if (!entry.startsWith('package/')) {
      throw new Error(`Unexpected tarball entry outside package/: ${entry}`)
    }
    fileEntries.add(entry.slice('package/'.length).replace(/\/$/, ''))
  }

  if (!fileEntries.has('package.json')) {
    throw new Error('Packed tarball is missing package/package.json')
  }
  for (const req of requiredFiles) {
    if (!fileEntries.has(req)) {
      throw new Error(`Packed tarball is missing required file: package/${req}`)
    }
  }
  const hasJs = [...fileEntries].some((entry) => entry.endsWith('.js') || entry.endsWith('.mjs'))
  const hasWasm = [...fileEntries].some((entry) => entry.endsWith('.wasm'))
  if (!hasJs) {
    throw new Error('Packed tarball does not contain a .js or .mjs entrypoint')
  }
  if (!hasWasm) {
    throw new Error('Packed tarball does not contain a .wasm binary')
  }

  const packedPkgRaw = run('tar', ['-xOzf', tarballPath, 'package/package.json'])
  const packedPkg = JSON.parse(packedPkgRaw)
  validatePackageJson(packedPkg, 'packed package/package.json')
  if (packedPkg.version !== expectedVersion) {
    throw new Error(`Packed version mismatch: expected ${expectedVersion}, got ${packedPkg.version}`)
  }
  if (packedPkg.gitHead !== expectedCommit) {
    throw new Error(`Packed gitHead mismatch: expected ${expectedCommit}, got ${JSON.stringify(packedPkg.gitHead)}`)
  }
}

function main() {
  const args = process.argv.slice(2)
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    console.log('Usage: node scripts/vendor-satspath.mjs <path-to-satspath-sdk-checkout>')
    return
  }
  if (args.length !== 1 || args[0].startsWith('-')) {
    fail('Expected exactly one argument: <path-to-satspath-sdk-checkout>')
  }

  const walletRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const walletPkgPath = path.join(walletRoot, 'package.json')
  if (!existsSync(walletPkgPath)) {
    fail(`Wallet package.json not found at ${walletPkgPath}`)
  }

  const sdkRootInput = path.resolve(args[0])
  if (!existsSync(sdkRootInput) || !lstatSync(sdkRootInput).isDirectory()) {
    fail(`SDK checkout path is not a directory: ${sdkRootInput}`)
  }
  const sdkRoot = realpathSync(sdkRootInput)

  const gitTopLevel = realpathSync(run('git', ['-C', sdkRoot, 'rev-parse', '--show-toplevel']).trim())
  if (gitTopLevel !== sdkRoot) {
    fail(`Argument must be the git checkout root (${gitTopLevel}), got ${sdkRoot}`)
  }

  const originUrl = run('git', ['-C', sdkRoot, 'remote', 'get-url', 'origin']).trim()
  if (!ORIGIN_RE.test(originUrl)) {
    fail(`Expected git origin pointing to ${EXPECTED_REPO}, got ${originUrl}`)
  }

  assertCleanSdkCheckout(sdkRoot)

  const sdkCommit = run('git', ['-C', sdkRoot, 'rev-parse', '--verify', 'HEAD']).trim()
  if (!COMMIT_SHA_RE.test(sdkCommit)) {
    fail(`Unexpected git commit SHA: ${sdkCommit}`)
  }

  const pkgDirCandidate = path.join(sdkRoot, PKG_SUBDIR)
  if (!existsSync(pkgDirCandidate) || !lstatSync(pkgDirCandidate).isDirectory()) {
    fail(`Missing built package at ${pkgDirCandidate}. Build it first with:\n  ${BUILD_COMMAND}`)
  }
  const pkgDir = realpathSync(pkgDirCandidate)
  if (!pkgDir.startsWith(`${sdkRoot}${path.sep}`)) {
    fail(`Built package directory escapes SDK checkout root: ${pkgDir}`)
  }

  const pkgFiles = collectRegularFiles(pkgDir)
  if (!pkgFiles.has('package.json')) {
    fail(`Missing ${PKG_SUBDIR}/package.json`)
  }
  const pkgJson = JSON.parse(readFileSync(path.join(pkgDir, 'package.json'), 'utf8'))
  validatePackageJson(pkgJson, `${PKG_SUBDIR}/package.json`)

  const requiredFiles = new Set()
  for (const field of ['main', 'module', 'types', 'typings']) {
    if (typeof pkgJson[field] === 'string') {
      requiredFiles.add(normalizeRelFile(pkgJson[field], field))
    }
  }
  if (pkgJson.exports !== undefined) {
    collectExportPaths(pkgJson.exports, requiredFiles)
  }

  for (const req of requiredFiles) {
    if (!pkgFiles.has(req)) {
      fail(`Required file declared in package.json is missing from ${PKG_SUBDIR}: ${req}`)
    }
  }
  if (![...pkgFiles].some((entry) => entry.endsWith('.js') || entry.endsWith('.mjs'))) {
    fail(`${PKG_SUBDIR} does not contain a .js or .mjs entrypoint`)
  }
  if (![...pkgFiles].some((entry) => entry.endsWith('.wasm'))) {
    fail(`${PKG_SUBDIR} does not contain a .wasm binary`)
  }

  const tempRoot = mkdtempSync(path.join(tmpdir(), 'vendor-satspath-'))
  try {
    const stagePkgDir = path.join(tempRoot, 'pkg')
    const packOutDir = path.join(tempRoot, 'out')
    mkdirSync(packOutDir, { recursive: true })

    // Stage a copy so the clean SDK checkout stays untouched when setting gitHead.
    copyTree(pkgDir, stagePkgDir)
    const stagedPkgPath = path.join(stagePkgDir, 'package.json')
    const stagedPkg = { ...pkgJson, gitHead: sdkCommit }
    writeFileSync(stagedPkgPath, `${JSON.stringify(stagedPkg, null, 2)}\n`)

    const packJsonRaw = run(
      'npm',
      ['pack', '--json', '--ignore-scripts', '--pack-destination', packOutDir],
      { cwd: stagePkgDir },
    )
    const packResult = JSON.parse(packJsonRaw)
    if (!Array.isArray(packResult) || packResult.length !== 1 || typeof packResult[0]?.filename !== 'string') {
      throw new Error(`Unexpected npm pack --json output: ${packJsonRaw.trim()}`)
    }
    const packedName = packResult[0].filename
    if (path.basename(packedName) !== packedName) {
      throw new Error(`Unexpected packed filename: ${packedName}`)
    }
    const packedTarball = path.join(packOutDir, packedName)

    inspectPackedTarball(packedTarball, pkgJson.version, sdkCommit, requiredFiles)

    const tarballBytes = readFileSync(packedTarball)
    const sha256 = createHash('sha256').update(tarballBytes).digest('hex')
    const integrity = `sha512-${createHash('sha512').update(tarballBytes).digest('base64')}`

    const vendorTarballPath = path.join(walletRoot, VENDOR_TARBALL_REL)
    const vendorProvenancePath = path.join(walletRoot, VENDOR_PROVENANCE_REL)
    const provenance = {
      repository: EXPECTED_REPO,
      commit: sdkCommit,
      packageName: EXPECTED_PACKAGE_NAME,
      packageVersion: pkgJson.version,
      tarball: VENDOR_TARBALL_REL,
      sha256,
      integrity,
      buildCommand: BUILD_COMMAND,
    }

    atomicWrite(vendorTarballPath, tarballBytes)
    atomicWrite(vendorProvenancePath, `${JSON.stringify(provenance, null, 2)}\n`)

    // Removing before adding forces pnpm to drop any prior lockfile resolution
    // and recompute tarball integrity when the file: path stays unchanged.
    const walletPkg = JSON.parse(readFileSync(walletPkgPath, 'utf8'))
    if (hasDependency(walletPkg, EXPECTED_PACKAGE_NAME)) {
      // pnpm 10.25.0 remove does not accept --ignore-scripts; use --config.ignore-scripts=true to disable lifecycle scripts.
      run('pnpm', ['remove', '--config.ignore-scripts=true', EXPECTED_PACKAGE_NAME], { cwd: walletRoot })
    }
    run('pnpm', ['add', '--ignore-scripts', PACKAGE_SPEC], { cwd: walletRoot })

    const updatedWalletPkg = JSON.parse(readFileSync(walletPkgPath, 'utf8'))
    const actualSpec = updatedWalletPkg.dependencies?.[EXPECTED_PACKAGE_NAME]
    if (actualSpec !== PACKAGE_SPEC) {
      throw new Error(
        `Expected ${EXPECTED_PACKAGE_NAME} to be "${PACKAGE_SPEC}" in package.json, got ${JSON.stringify(actualSpec)}`,
      )
    }

    const lockfilePath = path.join(walletRoot, 'pnpm-lock.yaml')
    if (!existsSync(lockfilePath)) {
      throw new Error('pnpm-lock.yaml was not found after pnpm add')
    }
    const lockfile = readFileSync(lockfilePath, 'utf8')
    if (!lockfile.includes(PACKAGE_SPEC)) {
      throw new Error(`pnpm-lock.yaml is missing specifier "${PACKAGE_SPEC}"`)
    }
    if (!lockfile.includes(integrity)) {
      throw new Error(
        `pnpm-lock.yaml does not contain updated integrity "${integrity}" for ${PACKAGE_SPEC}`,
      )
    }

    console.log(`Vendored ${EXPECTED_PACKAGE_NAME}@${pkgJson.version} from ${EXPECTED_REPO}@${sdkCommit}`)
    console.log(`  tarball:    ${VENDOR_TARBALL_REL}`)
    console.log(`  provenance: ${VENDOR_PROVENANCE_REL}`)
    console.log(`  sha256:     ${sha256}`)
    console.log(`  integrity:  ${integrity}`)
    console.log('Note: pnpm ran with --ignore-scripts; run `pnpm install` if other dependencies need build scripts.')
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

try {
  main()
} catch (error) {
  fail(error instanceof Error ? error.message : String(error))
}
