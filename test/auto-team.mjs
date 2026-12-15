// Verifies the "auto-enable Agent Teams" behaviour in the Host half.
//
// The rule is narrow and easy to get wrong, so the handler is exercised against a fake session
// rather than asserted from source text alone:
//   - a root session that commits model/selection gets team/mode {enabled:true}
//   - a descendant never does (DSH rejects it with TEAM_LEAD_REQUIRED)
//   - a session that already has Team on gets nothing appended
//   - with the switch off, nothing is appended at all
//   - a manual team/mode toggle updates the memory, so the next pick respects it
//
// The Host module is ESM with plugin-only imports, so the listener body is lifted out of the
// source verbatim and run in a VM. That keeps the test honest: it fails if the shipped code
// changes shape, because the extraction anchors on the real text.
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.join(__dirname, '..')
const source = fs.readFileSync(path.join(root, 'lib', 'index.js'), 'utf8')

const results = []
const check = (label, ok, detail) => {
  results.push(ok)
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label + (ok || detail === undefined ? '' : '  [' + detail + ']'))
}

// --- lift the two helpers and the listener out of the real source -------------------
function slice(from, to) {
  const start = source.indexOf(from)
  if (start < 0) throw new Error('anchor not found: ' + from)
  const end = source.indexOf(to, start + from.length)
  if (end < 0) throw new Error('end anchor not found: ' + to)
  return source.slice(start, end + to.length)
}

const readAutoEnableTeam = slice('function readAutoEnableTeam(settings, config, ctx) {', '\n}')
const readViaConfigEditor = slice('function readViaConfigEditor(ctx) {', '\n}')
const readTeamViaProjection = slice('function readTeamViaProjection(session) {', '\n}')
const readTeamEnabled = slice('function readTeamEnabled(session, known) {', '\n}')
const scanConst = slice('const TEAM_SCAN_EVENTS =', '\n')

// The listener itself: from its `ctx.on('session/event', (session, event) => {` anchor to
// the closing `})` on its own line.
const listenerStart = source.indexOf("ctx.on('session/event', (session, event) => {")
if (listenerStart < 0) throw new Error('listener anchor not found')
const listenerEnd = source.indexOf('\n      })', listenerStart)
if (listenerEnd < 0) throw new Error('listener end not found')
const listener = source.slice(listenerStart, listenerEnd + '\n      })'.length)
  // The harness calls this as a bare statement; turn the assignment form into a call.
  .replace(/^ctx\.on\(/, 'return ctx.on(')

const harness = `
  const name = 'dsh-settings-resize'
  // Diagnostics are irrelevant here; the real one writes to host.log.
  const logKeeper = () => {}
  ${scanConst}
  ${readViaConfigEditor}
  ${readAutoEnableTeam}
  ${readTeamViaProjection}
  ${readTeamEnabled}

  function install(ctx, settings, config) {
    const known = new Map()
    ${listener}
  }
`

const sandbox = { console, setTimeout, clearTimeout }
sandbox.globalThis = sandbox
vm.createContext(sandbox)
vm.runInContext(`${harness}\n__install = install`, sandbox)
const install = sandbox.__install

// --- fake session / context --------------------------------------------------------
function makeSession({ parent, tail = [], publishing = false }) {
  const appended = []
  let seq = tail.reduce((max, e) => Math.max(max, e.seq ?? 0), 0) + 1
  return {
    appended,
    // Simulates being inside a batch publication, where dsh-session refuses a re-entrant append.
    currentBatchPublication: publishing ? { type: 'model/selection' } : undefined,
    header: parent === undefined ? { id: 'root' } : { id: 'child', parentSession: parent },
    get seq() {
      return seq
    },
    snapshotEvents: (from, to) => tail.filter((e) => (e.seq ?? 0) >= from && (e.seq ?? 0) < to),
    // Projection reader: answers from the same tail so the test exercises the real precedence
    // (projection first, event scan as fallback).
    getState: (key) => {
      if (key !== 'agentTeam') return undefined
      let enabled
      for (const e of tail) {
        if (e.type === 'team/mode' && typeof e.data?.enabled === 'boolean') enabled = e.data.enabled
      }
      return enabled === undefined ? undefined : { value: { enabled }, meta: {} }
    },
    append: (type, data) => {
      const event = { type, data, seq }
      appended.push(event)
      seq += 1
      return event
    },
  }
}

/** Run one scenario and return the captured handler. */
function scenario({ autoEnable }) {
  const handlers = []
  const settings = {
    describe: () => [{ ns: 'dsh-settings-resize', value: { autoEnableTeam: autoEnable } }],
  }
  /*
   * The switch is read through configEditor — settings.describe() never reports a third-party
   * plugin and apply's config argument holds field descriptors, both measured on the real host.
   */
  const ctx = {
    on: (event, handler) => {
      if (event === 'session/event') handlers.push(handler)
      return () => {}
    },
    sessions: { flush: async () => true },
    get: (key) =>
      key === 'configEditor'
        ? {
            configuration: () => [
              {
                entry: { options: { id: 'dsh-settings-resize' } },
                inherited: {},
                override: { autoEnableTeam: autoEnable },
              },
            ],
          }
        : undefined,
  }
  install(ctx, settings, undefined)
  return handlers
}

/**
 * Deliver one event and wait for the plugin's deferred append to land.
 *
 * The plugin always defers (dsh-session refuses a re-entrant append, and there is no public flag
 * to test first), so every assertion needs one tick of slack.
 */
const fire = async (handlers, session, type, data = {}) => {
  for (const handler of handlers) handler(session, { type, data })
  await new Promise((resolve) => setTimeout(resolve, 10))
}

// --- 1. switch on, root session, Team off -> appends --------------------------------
{
  const handlers = scenario({ autoEnable: true })
  const session = makeSession({})
  await fire(handlers, session, 'model/selection', { provider: 'p', model: 'm' })
  check(
    'a root session gets team/mode enabled on model selection',
    session.appended.length === 1 &&
      session.appended[0].type === 'team/mode' &&
      session.appended[0].data.enabled === true,
    JSON.stringify(session.appended),
  )
}

// --- 2. switch off -> never appends -------------------------------------------------
{
  const handlers = scenario({ autoEnable: false })
  const session = makeSession({})
  await fire(handlers, session, 'model/selection', { provider: 'p', model: 'm' })
  check('with the switch off nothing is appended', session.appended.length === 0)
}

// --- 3. descendant session -> never appends -----------------------------------------
{
  const handlers = scenario({ autoEnable: true })
  const child = makeSession({ parent: 'root' })
  await fire(handlers, child, 'model/selection', { provider: 'p', model: 'm' })
  check('a descendant session is left alone', child.appended.length === 0)
}

// --- 4. already enabled in history -> no duplicate -----------------------------------
{
  const handlers = scenario({ autoEnable: true })
  const session = makeSession({ tail: [{ type: 'team/mode', data: { enabled: true }, seq: 1 }] })
  await fire(handlers, session, 'model/selection', { provider: 'p', model: 'm' })
  check('a session with Team already on gets no duplicate event', session.appended.length === 0)
}

// --- 5. second pick stays quiet ------------------------------------------------------
{
  const handlers = scenario({ autoEnable: true })
  const session = makeSession({})
  await fire(handlers, session, 'model/selection', { provider: 'p', model: 'm' })
  await fire(handlers, session, 'model/selection', { provider: 'p', model: 'm2' })
  check(
    'picking a second model does not append a second time',
    session.appended.length === 1,
    JSON.stringify(session.appended),
  )
}

// --- 6. a manual off is followed by one re-enable ------------------------------------
{
  const handlers = scenario({ autoEnable: true })
  const session = makeSession({})
  await fire(handlers, session, 'model/selection', { provider: 'p', model: 'm' })
  const before = session.appended.length
  await fire(handlers, session, 'team/mode', { enabled: false })
  await fire(handlers, session, 'model/selection', { provider: 'p', model: 'm3' })
  check(
    'a manual off is followed by one re-enable on the next pick',
    session.appended.length === before + 1,
    `${before} -> ${session.appended.length}`,
  )
}

// --- 7. the source keeps the shape this test depends on ------------------------------
// --- 8. the per-session memory is released with the session --------------------------
// A Map keyed by the session object keeps it alive; without a session/disposed handler this
// grows with every conversation the user opens.
check(
  'the per-session memory is cleared when a session is disposed',
  /ctx\.on\('session\/disposed'/.test(source) && /known\.delete\(session\)/.test(source),
)
check('disposing the plugin clears the memory', /known\.clear\(\)/.test(source))

// --- 7. the append never happens inside the dispatch --------------------------------
// dsh-session's publicationEntry() rejects a re-entrant append and there is no public flag to
// test first, so the plugin defers unconditionally. This asserts both halves of that: nothing
// lands synchronously, and exactly one append lands on the next tick.
{
  const handlers = scenario({ autoEnable: true })
  const session = makeSession({ publishing: true })

  // Dispatch synchronously, without the helper's tick of slack.
  for (const handler of handlers) {
    handler(session, { type: 'model/selection', data: { provider: 'p', model: 'm' } })
  }
  check(
    'nothing is appended synchronously while the event is being dispatched',
    session.appended.length === 0,
    JSON.stringify(session.appended),
  )

  await new Promise((resolve) => setTimeout(resolve, 10))
  check(
    'exactly one append lands on the next tick',
    session.appended.length === 1 && session.appended[0].type === 'team/mode',
    JSON.stringify(session.appended),
  )
}

// --- 8. two selections in one batch still write only one event --------------------
// The append is deferred, so the first selection has not recorded anything in `known` when the
// second one is dispatched. Without an in-flight marker both would pass the "already on" check
// and two identical events would land.
{
  const handlers = scenario({ autoEnable: true })
  const session = makeSession({ publishing: true })

  for (const handler of handlers) {
    handler(session, { type: 'model/selection', data: { provider: 'p', model: 'a' } })
    handler(session, { type: 'model/selection', data: { provider: 'p', model: 'b' } })
  }
  await new Promise((resolve) => setTimeout(resolve, 20))

  const written = session.appended.filter((e) => e.type === 'team/mode')
  check(
    'two selections in one batch write exactly one team/mode',
    written.length === 1,
    String(written.length),
  )
}

check('the Host half listens on session/event', /ctx\.on\('session\/event'/.test(source))
check('the switch is read through the config editor', /function readViaConfigEditor/.test(source))
check('apply receives the loader config', /export function apply\(ctx, config\)/.test(source))
check('it appends team/mode enabled', /session\.append\('team\/mode', \{ enabled: true \}\)/.test(source))
check(
  'it skips descendant sessions',
  /if \(session\.header\?\.parentSession !== undefined\)/.test(source),
)

console.log()
if (results.every(Boolean)) console.log('ALL AUTO-TEAM CHECKS PASSED')
else {
  console.log(results.filter((ok) => !ok).length + ' CHECK(S) FAILED')
  process.exitCode = 1
}
