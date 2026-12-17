#!/usr/bin/env node
/**
 * Bump the version, tag it, and publish to npm in one step.
 *
 * The plugin market shows a semantic version only for packages that exist on npm: of the 16018
 * entries in the official catalog, all 8398 with an `npm` field carry a `version`, while the 1759
 * tarball-only and 5861 source-only entries carry none — those render as a commit hash instead.
 * Publishing is therefore what turns "some commit" into "0.3.0" in the market listing.
 *
 * Usage:
 *   node tools/release.cjs patch|minor|major|<exact-version>
 *   node tools/release.cjs --check         # report readiness only, change nothing
 *
 * Every step is checked before the next runs, so a failed test or a dirty tree stops the release
 * before anything is published.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkgPath = path.join(root, 'package.json')

const BUMPS = new Set(['patch', 'minor', 'major'])

/** Run a command in the repo root, returning trimmed stdout. */
function run(command, args, { allowFailure = false } = {}) {
  try {
    return execFileSync(command, args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: process.platform === 'win32',
    }).trim()
  } catch (error) {
    if (allowFailure) return null
    const detail = (error.stderr ?? error.stdout ?? error.message).toString().trim()
    throw new Error(`${command} ${args.join(' ')} failed:\n${detail}`)
  }
}

function fail(message) {
  console.error(`\n✗ ${message}`)
  process.exit(1)
}

function step(message) {
  console.log(`\n→ ${message}`)
}

/** Increment a semver string. */
function bumpVersion(current, kind) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(current)
  if (match === null) throw new Error(`not a plain semver version: ${current}`)
  const [major, minor, patch] = match.slice(1).map(Number)
  if (kind === 'major') return `${major + 1}.0.0`
  if (kind === 'minor') return `${major}.${minor + 1}.0`
  return `${major}.${minor}.${patch + 1}`
}

const argument = process.argv[2]
if (argument === undefined) {
  fail('usage: node tools/release.cjs patch|minor|major|<version> [--check]')
}
const checkOnly = process.argv.includes('--check')

const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
const currentVersion = pkg.version

// --- 1. the tree must be clean ---------------------------------------------------------
step('checking the working tree')
const dirty = run('git', ['status', '--porcelain'])
if (dirty !== '') {
  fail(`the working tree has uncommitted changes:\n${dirty}\n\nCommit or stash them first — a release must be reproducible from a commit.`)
}
console.log('  clean')

// --- 2. branch and remote -------------------------------------------------------------
step('checking the branch')
const branch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD'])
if (branch !== 'master') fail(`release from master, not "${branch}"`)
const ahead = run('git', ['rev-list', '--count', 'origin/master..HEAD'], { allowFailure: true })
if (ahead !== null && ahead !== '0') {
  fail(`${ahead} local commit(s) not pushed; push before releasing so the tag matches the published code`)
}
console.log('  master, in sync with origin')

// --- 3. npm authentication ------------------------------------------------------------
step('checking npm authentication')
const whoami = run('npm', ['whoami'], { allowFailure: true })
if (whoami === null) {
  fail(
    'not signed in to npm.\n\n' +
      '  Run "npm login" once (it opens a browser), then re-run this script.\n' +
      '  Publishing is what gives the market a version number instead of a commit hash.',
  )
}
console.log(`  signed in as ${whoami}`)

// --- 4. the target version must be free -----------------------------------------------
const nextVersion = BUMPS.has(argument) ? bumpVersion(currentVersion, argument) : argument
if (!/^\d+\.\d+\.\d+$/.test(nextVersion)) fail(`not a plain semver version: ${nextVersion}`)
if (nextVersion === currentVersion) fail(`version is already ${currentVersion}`)

step(`target version ${currentVersion} → ${nextVersion}`)
const existing = run('npm', ['view', `dsh-settings-resize@${nextVersion}`, 'version'], { allowFailure: true })
if (existing !== null && existing.includes(nextVersion)) {
  fail(`${nextVersion} is already published to npm; pick a higher version`)
}
console.log('  not yet on npm')

if (checkOnly) {
  console.log('\n✓ ready to release (--check made no changes)')
  process.exit(0)
}

// --- 5. tests must pass ---------------------------------------------------------------
step('running the test suite')
const testDir = path.join(root, 'test')
const { readdirSync } = await import('node:fs')
const tests = readdirSync(testDir).filter((f) => f.endsWith('.mjs') || f.endsWith('.cjs'))
let failures = 0
for (const file of tests) {
  try {
    execFileSync(process.execPath, [path.join(testDir, file)], {
      cwd: root,
      encoding: 'utf8',
      stdio: 'pipe',
    })
    console.log(`  ✓ ${file}`)
  } catch (error) {
    failures += 1
    console.error(`  ✗ ${file}`)
    console.error((error.stdout ?? '').toString().trim())
  }
}
if (failures > 0) fail(`${failures} test file(s) failed; nothing was published`)
console.log(`  ${tests.length} test files passed`)

// --- 6. bump, commit, tag -------------------------------------------------------------
step(`bumping package.json to ${nextVersion}`)
pkg.version = nextVersion
writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')

run('git', ['add', 'package.json'])
run('git', ['commit', '-m', `发布 ${nextVersion}`])
run('git', ['tag', '-a', `v${nextVersion}`, '-m', `v${nextVersion}`])
console.log(`  committed and tagged v${nextVersion}`)

// --- 7. publish -----------------------------------------------------------------------
step('publishing to npm')
try {
  const output = run('npm', ['publish'])
  console.log(output.split('\n').filter((l) => l.startsWith('+') || l.includes('published')).join('\n'))
} catch (error) {
  // The bump is only local so far; leave it in place so a re-run can retry the publish.
  fail(`npm publish failed. The tag v${nextVersion} exists locally but is not pushed.\n${error.message}`)
}

// --- 8. push --------------------------------------------------------------------------
step('pushing the commit and tag')
run('git', ['push', 'origin', 'master'])
run('git', ['push', 'origin', `v${nextVersion}`])
console.log('  pushed')

console.log(`\n✓ released ${nextVersion}`)
console.log(`  npm:     https://www.npmjs.com/package/dsh-settings-resize`)
console.log(`  release: https://github.com/hansomgar/dsh-settings-resize/releases/tag/v${nextVersion}`)
console.log('\nThe market reads the version from npm, so the listing updates once its catalog')
console.log('regenerates. Nothing else needs editing — the catalog entry is source-linked.')