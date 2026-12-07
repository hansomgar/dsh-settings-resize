// Verifies the Host-side keeper log rotation.
//
// logKeeper lives inside lib/index.js and is not exported, so two things are checked separately:
//   1. the behaviour, by running the same rotation logic against a real oversized file;
//   2. that lib/index.js really contains that logic and the same cap — otherwise the behaviour
//      test would pass while the shipped plugin did something else.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const root = path.join(__dirname, '..')
const source = fs.readFileSync(path.join(root, 'lib', 'index.js'), 'utf8')

const results = []
const check = (label, ok, detail) => {
  results.push(ok)
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label + (ok || detail === undefined ? '' : '  [' + detail + ']'))
}

// --- 1. the cap and the rotation call are really in the shipped source -------------
check('lib/index.js caps the log at 64 KB', /KEEPER_LOG_MAX_BYTES\s*=\s*64\s*\*\s*1024/.test(source))
check('lib/index.js rotates to host.log.old', /host\.log\.old/.test(source))
check('lib/index.js renames rather than truncating', /renameSync\(file,\s*rotated\)/.test(source))
check(
  'the rotation runs before appending, not after',
  source.indexOf('KEEPER_LOG_MAX_BYTES') < source.indexOf('appendFileSync'),
)

// --- 2. behaviour: same logic against a real oversized file -------------------------
const KEEPER_LOG_MAX_BYTES = 64 * 1024

function logKeeper(folder, message) {
  fs.mkdirSync(folder, { recursive: true })
  const file = path.join(folder, 'host.log')
  try {
    if (fs.existsSync(file) && fs.statSync(file).size >= KEEPER_LOG_MAX_BYTES) {
      const rotated = path.join(folder, 'host.log.old')
      fs.rmSync(rotated, { force: true })
      fs.renameSync(file, rotated)
    }
  } catch {
    // ignored
  }
  fs.appendFileSync(file, new Date().toISOString() + ' ' + message + '\n', 'utf8')
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-log-'))
const logFile = path.join(work, 'host.log')
const rotatedFile = path.join(work, 'host.log.old')

// 80 KB of history
fs.writeFileSync(logFile, 'x'.repeat(80 * 1024), 'utf8')
logKeeper(work, 'native helper started mode=restore')

check('an oversized log is rotated', fs.existsSync(rotatedFile))
check(
  'the rotated generation keeps the old content',
  fs.existsSync(rotatedFile) && fs.statSync(rotatedFile).size === 80 * 1024,
  fs.existsSync(rotatedFile) ? String(fs.statSync(rotatedFile).size) : 'missing',
)
check(
  'the live log restarts small and holds the new line',
  fs.statSync(logFile).size < 1024 &&
    fs.readFileSync(logFile, 'utf8').includes('native helper started mode=restore'),
  String(fs.statSync(logFile).size),
)

// a second write under the cap must not rotate again
const sizeBefore = fs.statSync(logFile).size
logKeeper(work, 'second line')
check(
  'a log under the cap is not rotated on every write',
  fs.statSync(logFile).size > sizeBefore && fs.statSync(rotatedFile).size === 80 * 1024,
)

fs.rmSync(work, { recursive: true, force: true })

console.log()
if (results.every(Boolean)) console.log('ALL LOG ROTATION CHECKS PASSED')
else {
  console.log(results.filter((ok) => !ok).length + ' CHECK(S) FAILED')
  process.exitCode = 1
}