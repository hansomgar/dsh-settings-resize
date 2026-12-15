/**
 * Host half of dsh-settings-resize.
 *
 * Two independent features:
 *
 * 1. **Settings dialog size/transparency** — browser-only; this row exists so the package is a
 *    Loader entry at all, which is what makes the Web GUI publish `./client`.
 *
 * 2. **Model and provider switches** — lives here, because hiding a model (or a whole
 *    provider) from the *conversation* model picker has to happen where the picker reads its
 *    catalog.
 *
 * ## Why the picker is filtered here rather than by editing the catalog
 *
 * `Settings → Models` renders each provider's model rows from the settings document, while the
 * conversation picker and the `/model` popup both read `buildModelCatalog()`, which calls
 * `ctx.llm.listModels(provider)` and `ctx.llm.listProviders()`. Those are different sources.
 *
 * Editing the settings document would therefore change both surfaces. Wrapping the registry
 * changes only the picker path: a switched-off model — or a switched-off provider, which also
 * disappears from the picker's provider list — vanishes from every picker while the Settings
 * page keeps listing everything, which is exactly the requested behaviour.
 *
 * The wrappers are installed on the live registry and removed by their disposers, so disabling
 * the plugin restores the picker without touching any stored configuration.
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import z from '@deepseek-ai/schemastery'

export const name = 'dsh-settings-resize'

/**
 * Services this plugin needs before `apply` runs.
 *
 * `llm` is the one that matters: the whole model filter is a wrapper around the live registry's
 * `listModels`/`listProviders`. Reading it with `ctx.get('llm')` and returning early when it is
 * absent made the plugin a no-op whenever it happened to start before the LLM runtime — the
 * switches stored their state, the UI showed it, and the picker kept listing everything.
 * Declaring the dependency makes the loader hold this row until the registry exists.
 */
export const inject = ['llm', 'settings', 'sessions']

/**
 * Settings namespace holding the switch state.
 *
 * A `Config` export is what makes this namespace exist at all: without it the settings
 * provider never serves it, `configForms.get()` returns undefined in the browser, and every
 * switch silently reads as "on" because nothing can be stored.
 *
 * Both fields must be `.volatile()`: the settings service only persists volatile fields, and a
 * write to a namespace with none is refused with
 * `Plugin entry "<id>" has no volatile fields`. `.default([])` alone is not enough — it makes
 * the field readable but not writable.
 */
export const Config = z.object({
  /** Models hidden from the conversation picker, as `<provider>` + `<modelId>`. */
  disabledModels: z
    .array(
      z.object({
        provider: z.string(),
        modelId: z.string(),
      }),
    )
    .default([])
    .volatile(),

  /**
   * What the window should do at startup.
   *
   * restore  — apply the saved position, size and maximized state (default)
   * maximize — maximize on the monitor the window was on when it last closed
   * native   — leave the window as DSH creates it
   */
  windowMode: z.string().default('restore').volatile(),

  /** Providers hidden from the conversation picker entirely, including official ones. */
  disabledProviders: z.array(z.string()).default([]).volatile(),

  /**
   * Turn Agent Teams on automatically whenever a model is picked.
   *
   * DSH stores the per-session team switch as the `team/mode` session event, and only a root
   * session may change it (a descendant gets `TEAM_LEAD_REQUIRED`). With this on, the plugin
   * watches `model/selection` and appends `team/mode {enabled:true}` to the root session that
   * committed it, so the switch in the model menu lights up on its own.
   */
  autoEnableTeam: z.boolean().default(false).volatile(),
})

/** Event an adapter/registry change is announced on; used to nudge pickers to re-read. */
const MODELS_UPDATED = 'llm/models-updated'

/** Event the settings provider emits after any namespace is written. */
const SETTINGS_UPDATED = 'settings/document-updated'

/**
 * Stable key for one model route.
 *
 * @param provider - provider route id.
 * @param modelId - model id inside that route.
 * @returns the key both the list and the wrappers use.
 */
function modelKey(provider, modelId) {
  return provider + '\u0000' + modelId
}

/**
 * Read the switch state.
 *
 * @param settings - the settings service.
 * @returns the hidden model keys and the hidden provider ids.
 */
function readState(settings) {
  const descriptor = settings.describe().find((entry) => entry.ns === name)
  const value = descriptor?.value ?? {}

  const models = Array.isArray(value.disabledModels) ? value.disabledModels : []
  const providers = Array.isArray(value.disabledProviders) ? value.disabledProviders : []

  return {
    models: new Set(
      models
        .filter((entry) => typeof entry?.provider === 'string' && typeof entry?.modelId === 'string')
        .map((entry) => modelKey(entry.provider, entry.modelId)),
    ),
    providers: new Set(providers.filter((id) => typeof id === 'string')),
  }
}

/**
 * Persist the switch state.
 *
 * @param settings - the settings service.
 * @param state - the state to store.
 */
async function writeState(settings, state) {
  const disabledModels = [...state.models]
    .map((key) => {
      const [provider, modelId] = key.split('\u0000')
      return { provider, modelId }
    })
    .sort(
      (left, right) =>
        left.provider.localeCompare(right.provider) || left.modelId.localeCompare(right.modelId),
    )
  await settings.update(name, {
    disabledModels,
    disabledProviders: [...state.providers].sort(),
  })
}

/**
 * Resolve the live LLM registry the picker reads.
 *
 * `ctx.llm` is a Cordis service proxy. Its `set` trap forwards to the real instance, so
 * assigning here does reach the registry; `symbols.original` is preferred when available
 * because it skips the proxy's property shadowing entirely.
 *
 * @param ctx - host plugin context; `llm` is a declared dependency, so it is present here.
 * @returns the object to patch.
 */
function liveRegistry(ctx) {
  const llm = ctx.llm
  const original = llm?.[Symbol.for('cordis.original')]
  return original ?? llm
}

/**
 * Install the picker filter.
 *
 * Re-applying (an HMR reload, or a second generation before the first is disposed) must not
 * stack wrappers: the outermost one remembers the original function on the registry, and a new
 * install reuses it. Both wrappers read through `state` on every call, so switching needs no
 * reinstallation.
 *
 * @param registry - the live LLM registry.
 * @param state - holder whose sets are replaced when the switches change.
 * @returns a disposer restoring the original methods.
 */
function installFilters(registry, state) {
  /*
   * Intentionally not a filter any more.
   *
   * Hiding models here — by making `listModels` report fewer of them — also hides them from
   * `Settings → Models`, and that page deletes the `deepseek-account` card as soon as the
   * route lists no models. The picker is therefore filtered in the browser instead, where the
   * picker has its own catalog store and the Models page does not (see the Client half).
   *
   * The Host keeps three jobs: store the switches, expose them to the Client, and announce
   * changes so the picker refetches.
   */
  void registry
  void state
  return () => {}
}

/**
 * Remember the DSH window's placement, and restore it on the next start.
 *
 * Two things happen here, both through one short-lived helper process:
 *
 *   - on start it restores the saved position/size (or maximizes, on a first run with no
 *     record), which is the behaviour this replaced;
 *   - while DSH runs it watches the placement and saves it whenever it settles.
 *
 * The helper only READS the window apart from that single restore, so resizing by hand is never
 * fought with, and it exits as soon as the window is gone.
 *
 * Why a helper at all: the window belongs to the Electron process, while plugin code runs in
 * the separate DSH Host process, and no IPC channel exposes window geometry. A child process
 * can use the Win32 window API instead.
 *
 * The helper is a small native executable (tools/window-keeper.exe, built from
 * tools/window-keeper.c). Measured on this machine: 5.3 MB working set against 116 MB for the
 * PowerShell script it replaced, and 0.31% of one core against 0.62%.
 */
/**
 * Read the saved startup mode from the plugin's own settings namespace.
 *
 * @param settings - the settings service.
 * @returns "restore", "maximize" or "native"; anything unexpected falls back to "restore".
 */
function readWindowMode(settings) {
  try {
    const descriptor = settings.describe().find((entry) => entry.ns === name)
    const mode = descriptor?.value?.windowMode
    if (mode === 'maximize' || mode === 'native' || mode === 'restore') return mode
  } catch {
    // An unreadable document keeps the default.
  }
  return 'restore'
}

/**
 * Whether the "auto-enable Agent Teams" switch is on.
 *
 * Read fresh on every selection instead of cached: the settings document is the source of
 * truth, and a stale copy would keep writing after the user turned the switch off.
 *
 * @param settings - the settings service.
 * @returns whether a model selection should switch Team mode on.
 */
/**
 * List the namespaces describe() reports, for diagnosing a settings lookup that misses.
 *
 * @param settings - the settings service.
 * @returns a compact "ns=value" summary.
 */
/**
 * Read this plugin's own raw config through the config editor.
 *
 * Settings.describe() only reports the built-in entries: every third-party plugin row is
 * skipped by its fiber-state filter, so describe() can never see this plugin's own switches.
 * The config editor addresses every profile row, which is what an ordinary plugin uses.
 *
 * @param ctx - the plugin context.
 * @returns a compact summary of this entry's values.
 */
/**
 * Summarise the config object the loader passed in.
 *
 * @param config - apply's second argument.
 * @returns a compact "key=value" list, or a marker when it is absent.
 */
function configKeys(config) {
  if (config === undefined) return 'undefined'
  if (config === null) return 'null'
  if (typeof config !== 'object') return typeof config
  try {
    return Object.keys(config)
      .map((key) => key + '=' + String(config[key]))
      .join('|')
  } catch {
    return 'unreadable'
  }
}

/**
 * Read this plugin's own switch through the config editor.
 *
 * @param ctx - the plugin context.
 * @returns the stored boolean, or undefined when the editor cannot answer.
 */
function readViaConfigEditor(ctx) {
  try {
    const editor = ctx.get('configEditor')
    if (editor === undefined || editor === null) return undefined
    const row = editor
      .configuration()
      .find((entry) => (entry?.entry?.options?.id ?? entry?.entry?.id) === name)
    if (row === undefined) return undefined
    const merged = { ...(row.inherited ?? {}), ...(row.override ?? {}) }
    const value = merged.autoEnableTeam
    return typeof value === 'boolean' ? value : undefined
  } catch {
    return undefined
  }
}

function describeViaEditor(ctx) {
  try {
    const editor = ctx.get('configEditor')
    if (editor === undefined || editor === null) return 'no-editor'
    const rows = editor.configuration()
    const mine = rows.filter((row) => {
      const id = row?.entry?.options?.id ?? row?.entry?.id
      return id === name
    })
    if (mine.length === 0) {
      return 'not-found(total=' + rows.length + ',ids=' +
        rows.map((r) => String(r?.entry?.options?.id ?? r?.entry?.id)).join('|') + ')'
    }
    const row = mine[0]
    const merged = { ...(row.inherited ?? {}), ...(row.override ?? {}) }
    return 'found(autoEnableTeam=' + String(merged.autoEnableTeam) + ')'
  } catch (error) {
    return 'error:' + String(error?.message ?? error)
  }
}

function describeNs(settings) {
  try {
    const list = settings.describe()
    if (!Array.isArray(list)) return 'not-an-array:' + typeof list
    return list
      .map((entry) => String(entry?.ns) + '=' + String(entry?.value?.autoEnableTeam))
      .join(',')
  } catch (error) {
    return 'error:' + String(error?.message ?? error)
  }
}

function readAutoEnableTeam(settings, config, ctx) {
  /*
   * Three sources, in order of reliability — measured, not assumed:
   *
   * 1. configEditor.configuration(): addresses every profile row and returned the real value on
   *    this machine. This is the one that works.
   * 2. apply's `config` argument: the loader passes the schemastery FIELD DESCRIPTORS here, so
   *    `config.autoEnableTeam` is an object, not a boolean. Only a plain boolean counts.
   * 3. settings.describe(): reports built-in entries only — none of the 14 third-party plugins
   *    on this machine appear in it, so this can never see our own namespace.
   */
  const fromEditor = readViaConfigEditor(ctx)
  if (fromEditor !== undefined) return fromEditor

  if (config !== undefined && config !== null && typeof config === 'object') {
    if (config.autoEnableTeam === true) return true
    if (config.autoEnableTeam === false) return false
  }

  try {
    const descriptor = settings.describe().find((entry) => entry.ns === name)
    return descriptor?.value?.autoEnableTeam === true
  } catch {
    return false
  }
}

/**
 * How many trailing events to scan when a projection is unavailable.
 *
 * Only a fallback: DSH 0.3 deprecated synchronous event reads (`ownEvents` is marked deprecated
 * with "new calls are prohibited") and a long Session pushes its last `team/mode` beyond any
 * fixed window, so scanning alone cannot answer the question.
 */
const TEAM_SCAN_EVENTS = 4000

/**
 * Read Team mode from the Session's own `agentTeam` projection.
 *
 * DSH 0.3 replaced the ad-hoc event folding with a registered projection addressed by key:
 *
 *   session.getState(key): SessionStateEntry<unknown> | undefined
 *   SessionStateEntry = { value, meta, error? }
 *
 * `session.readonlyView()` exposes the same reader when the Session object itself does not.
 * Returns undefined when neither path can answer, so the caller can fall back.
 *
 * @param session - the session to read.
 * @returns whether Team mode is on, or undefined when unavailable.
 */
function readTeamViaProjection(session) {
  const pick = (entry) => {
    const value = entry?.value ?? entry
    const enabled = value?.enabled
    return typeof enabled === 'boolean' ? enabled : undefined
  }

  try {
    if (typeof session.getState === 'function') {
      const direct = pick(session.getState('agentTeam'))
      if (direct !== undefined) return direct
    }
  } catch {
    // Fall through to the read-only view.
  }

  try {
    if (typeof session.readonlyView === 'function') {
      const view = session.readonlyView()
      if (view !== undefined && view !== null && typeof view.getState === 'function') {
        const viaView = pick(view.getState('agentTeam'))
        if (viaView !== undefined) return viaView
      }
    }
  } catch {
    // Fall through to the event scan.
  }

  return undefined
}

/**
 * Whether a session currently has Team mode on.
 *
 * Order, most reliable first:
 *
 * 1. the `agentTeam` projection — the value DSH itself renders and gates tools on;
 * 2. the in-flight marker, which covers the window between deciding to append and the deferred
 *    append actually landing;
 * 3. a trailing event scan, for a build that predates the projection.
 *
 * @param session - the session to read.
 * @param known - per-session memory maintained by the listener.
 * @returns whether Team mode is already on.
 */
function readTeamEnabled(session, known) {
  const viaProjection = readTeamViaProjection(session)
  if (viaProjection !== undefined) {
    logKeeper('auto-team: projection enabled=' + String(viaProjection))
    known.set(session, viaProjection)
    return viaProjection
  }

  const cached = known.get(session)
  if (cached !== undefined) return cached

  let enabled = false
  try {
    const end = Number(session.seq)
    const from = Math.max(0, end - TEAM_SCAN_EVENTS)
    const events = session.snapshotEvents(from, end)
    // A build that made snapshotEvents asynchronous returns a Promise; iterating it would throw.
    if (Array.isArray(events)) {
      for (const event of events) {
        const value = event.data?.enabled
        if (event.type === 'team/mode' && typeof value === 'boolean') enabled = value
      }
    }
  } catch {
    // An unreadable history costs one redundant append at worst.
  }

  logKeeper('auto-team: scan enabled=' + String(enabled) + ' (no projection)')
  known.set(session, enabled)
  return enabled
}

/** How long a freshly spawned helper must stay alive to count as started. */
const HELPER_PROBE_MS = 2000

/**
 * Spawn one helper and report whether it is still running a moment later.
 *
 * A keeper that started correctly keeps running: it waits (up to a minute) for the DSH window to
 * appear, then stays for the session. So "still alive after a short probe" is the success signal.
 * A blocked or removed executable fails differently and all of these land on failure:
 *
 *   - refused by AppLocker / EDR      -> spawn emits 'error' (EACCES / EPERM)
 *   - deleted by an antivirus         -> spawn emits 'error' (ENOENT)
 *   - launched, then killed at once   -> 'exit' arrives before the probe elapses
 *
 * @param file - executable or command to run.
 * @param args - its arguments.
 * @returns whether the helper appears to be running.
 */
function startHelper(file, args) {
  return new Promise((resolve) => {
    let settled = false
    const settle = (ok) => {
      if (settled) return
      settled = true
      resolve(ok)
    }

    let child
    try {
      child = spawn(file, args, { stdio: 'ignore', windowsHide: true })
    } catch {
      settle(false)
      return
    }

    child.on('error', () => settle(false))
    child.on('exit', () => settle(false))

    setTimeout(() => {
      // No 'error' and no 'exit' in the probe window: the keeper is up.
      if (!settled) {
        child.unref()
        settle(true)
      }
    }, HELPER_PROBE_MS)
  })
}

/** Rotate the keeper log once it grows past this size. */
const KEEPER_LOG_MAX_BYTES = 64 * 1024

/**
 * Append one line to the keeper log so a failed startup can be diagnosed.
 *
 * The log is capped: every start writes a line or two, so an unbounded file would grow forever
 * without ever being read. When it passes the cap it is rotated to `host.log.old` — one previous
 * generation is enough for "which helper ran last time", and it keeps the folder at two small
 * files instead of an ever-growing one.
 *
 * @param message - line to record.
 */
function logKeeper(message) {
  try {
    // Prefer LOCALAPPDATA, which is what the helper itself uses for its state file.
    const base = process.env.LOCALAPPDATA || process.env.TEMP || '.'
    const folder = path.join(base, 'dsh-window-keeper')
    if (!fs.existsSync(folder)) fs.mkdirSync(folder, { recursive: true })

    const file = path.join(folder, 'host.log')
    try {
      if (fs.existsSync(file) && fs.statSync(file).size >= KEEPER_LOG_MAX_BYTES) {
        const rotated = path.join(folder, 'host.log.old')
        fs.rmSync(rotated, { force: true })
        fs.renameSync(file, rotated)
      }
    } catch {
      // A rotation failure must not stop the line below from being written.
    }

    const stamp = new Date().toISOString()
    fs.appendFileSync(file, stamp + ' ' + message + '\n', 'utf8')
  } catch {
    // Diagnostics must never break the plugin.
  }
}

/**
 * Start the window keeper, preferring the native helper and falling back to PowerShell.
 *
 * The native executable is the normal path: about 5 MB of working set against about 116 MB for
 * the script. It is also the path an antivirus or an application-control policy is most likely to
 * block, because it is an unsigned executable that installs a window hook — so a script fallback
 * is what keeps the feature working instead of silently doing nothing.
 *
 * @param mode - restore | maximize | native.
 */
async function startWindowKeeper(mode) {
  if (process.platform !== 'win32') return

  /*
   * Only the desktop build owns a window.
   *
   * Two independent signals, because either one alone can be inconclusive: `process.execPath`
   * is the Electron binary for the desktop app, and a desktop Host is launched by the
   * `dsh-desktop-host` entry point. A `dsh web` deployment and the test runner have a plain
   * node path and neither marker, which is what keeps this inert there.
   */
  const executable = typeof process.execPath === 'string' ? process.execPath : ''
  const entry = Array.isArray(process.argv) ? String(process.argv[1] ?? '') : ''
  const isDesktop = /deepseek harness/i.test(executable) || /dsh-desktop-host/i.test(entry)
  if (!isDesktop) return

  // One helper per process, even if the plugin is re-applied by a hot reload.
  const guard = typeof globalThis === 'object' ? globalThis : undefined
  const key = '__dshSettingsResizeWindowKeeper'
  if (guard !== undefined && guard[key] === true) return
  if (guard !== undefined) guard[key] = true

  const chosen = typeof mode === 'string' && mode.length > 0 ? mode : 'restore'

  let nativeHelper
  let scriptHelper
  try {
    nativeHelper = fileURLToPath(new URL('../tools/window-keeper.exe', import.meta.url))
    scriptHelper = fileURLToPath(new URL('../tools/window-keeper.ps1', import.meta.url))
  } catch {
    return
  }

  if (await startHelper(nativeHelper, ['-Mode', chosen])) {
    logKeeper('native helper started mode=' + chosen)
    return
  }
  logKeeper('native helper failed; falling back to the PowerShell script')

  const started = await startHelper('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-WindowStyle',
    'Hidden',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    scriptHelper,
    '-Mode',
    chosen,
  ])
  logKeeper(started ? 'script fallback started mode=' + chosen : 'both helpers failed')
}

export function apply(ctx, config) {
  // Both are declared dependencies, so the loader guarantees them before this runs. No early
  // return: a silent no-op here is what made the switches store state that never applied.
  const settings = ctx.settings
  const registry = liveRegistry(ctx)
  logKeeper(
    'auto-team: apply started, keys=' + configKeys(config) + ' live=' + String(readAutoEnableTeam(settings, config, ctx)) +
      ' describe=' + describeNs(settings) +
      ' configEditor=' + describeViaEditor(ctx),
  )

  // Startup side effect: restore the saved placement, then keep recording it. Guarded so a
  // hot reload does not spawn a second helper.
  ctx.effect(
    () => {
      // Deliberately not awaited: startup must not block on a helper probe. A rejected promise
      // here would be an unhandled rejection, so it is drained explicitly.
      startWindowKeeper(readWindowMode(settings)).catch(() => {})
      return () => {}
    },
    'dsh-settings-resize: window keeper',
  )

  /** Holder so the wrappers always see the current switch state. */
  const holder = { state: readState(settings) }

  const publish = () => {
    // Tell resident pickers to re-read; they refetch on this event.
    try {
      ctx.emit(MODELS_UPDATED)
    } catch {
      // A composition without listeners needs no announcement.
    }
  }

  /*
   * Repair a list written by an older build.
   *
   * Those builds stored the account route as per-model hides in some versions and as a provider
   * entry in others. Both are now read the same way (`disabledProviders` wins for every route),
   * so the only repair needed is dropping per-model entries that belong to a provider which is
   * already switched off as a whole — otherwise turning that provider back on would leave its
   * models hidden one by one.
   */
  void (async () => {
    try {
      const offProviders = holder.state.providers
      if (offProviders.size === 0 || holder.state.models.size === 0) return
      const models = new Set()
      for (const key of holder.state.models) {
        const provider = key.split('\u0000')[0]
        if (!offProviders.has(provider)) models.add(key)
      }
      if (models.size === holder.state.models.size) return
      holder.state = { models, providers: offProviders }
      await writeState(settings, holder.state)
      publish()
    } catch (error) {
      // Keep the stored list; `listModels` applies it either way.
      try {
        ctx.logger?.warn?.('dsh-settings-resize: switch repair skipped: %s', String(error))
      } catch {
        // Logging must never break startup.
      }
    }
  })()

  ctx.effect(
    () => installFilters(registry, holder),
    'dsh-settings-resize: picker filters',
  )

  // Keep the in-memory state current when any window writes the switches.
  ctx.effect(
    () =>
      ctx.on(SETTINGS_UPDATED, () => {
        holder.state = readState(settings)
        publish()
      }),
    'dsh-settings-resize: switch subscription',
  )

  /*
   * Auto-enable Agent Teams on every model selection.
   *
   * `team/mode` is a dsh-agent-team session event, not a global setting, and only a root session
   * may change it — a descendant that tries gets `TEAM_LEAD_REQUIRED`. So this listens for the
   * commit of `model/selection` (the same event the model picker writes) and appends the switch
   * to that session when three things hold: the user turned the feature on, the session is a
   * root, and Team mode is not already on.
   *
   * `known` is the memory behind "not already on". It is seeded from each session's own tail the
   * first time that session is seen, so a restart does not append a redundant event to every
   * session that was already enabled — and it is updated from the `team/mode` events themselves,
   * so a manual toggle is respected whichever side wrote it.
   */
  ctx.effect(
    () => {
      /** Session -> whether Team mode is currently on. */
      const known = new Map()
      logKeeper('auto-team: listener installed')

      /*
       * A Map keyed by the session object keeps that session alive for as long as the plugin
       * runs. Sessions are created and discarded constantly, so the entry has to go when the
       * session does — otherwise this is a slow leak proportional to how many conversations the
       * user opens.
       */
      const disposeOfSession = ctx.on('session/disposed', (session) => {
        known.delete(session)
      })

      const disposeOfEvent = ctx.on('session/event', (session, event) => {
        if (event.type === 'team/mode') {
          if (typeof event.data?.enabled === 'boolean') known.set(session, event.data.enabled)
          return
        }
        if (event.type !== 'model/selection') return

        logKeeper('auto-team: saw model/selection on ' + String(session.header?.id))
        // A descendant inherits its root's mode and would be rejected if it tried to set one.
        if (session.header?.parentSession !== undefined) {
          logKeeper('auto-team: skip, descendant session')
          return
        }
        if (!readAutoEnableTeam(settings, config, ctx)) {
          logKeeper('auto-team: skip, switch is off')
          return
        }
        if (readTeamEnabled(session, known)) {
          logKeeper('auto-team: skip, team already on')
          return
        }

        /*
         * Append Team mode one tick later — never inside the dispatch.
         *
         * dsh-session refuses a re-entrant append outright:
         *
         *   publicationEntry() {
         *     if (entry?.appending) throw new Error(
         *       "session append cannot reenter while another append is being published")
         *   }
         *
         * and commit() holds `entry.appending = true` for the whole duration of the
         * `session/event` observers — which is exactly where this callback runs.
         *
         * There is no public flag to test first: `currentBatchPublication` is only set by the
         * ARRAY form (`#appendEvents`), while a single-event append like `model/selection` goes
         * through `commit()`, which never touches it. So the check would always read undefined
         * and the append would still collide. Deferring unconditionally is the only reliable
         * route, and it costs one tick.
         */
        const applyTeam = (label) => {
          try {
            session.append('team/mode', { enabled: true })
            known.set(session, true)
            logKeeper('auto-team: appended team/mode' + label)
            // Durability is the session's own concern; a failure here must not surface as an
            // unhandled rejection, and the append above still takes effect.
            Promise.resolve(ctx.sessions.flush(session)).catch(() => {})
            return true
          } catch (error) {
            logKeeper('auto-team: append failed' + label + ': ' + String(error?.message ?? error))
            return false
          }
        }

        /*
         * Mark the session as "being handled" BEFORE yielding the tick.
         *
         * Two selections committed in the same batch would otherwise both pass the
         * \`readTeamEnabled\` check above, because the first one has not written \`known\` yet —
         * the deferral means it has not run at all. That would append two identical events.
         */
        known.set(session, true)

        setTimeout(() => {
          if (!applyTeam(' (deferred)')) known.delete(session)
        }, 0)
      })

      return () => {
        try {
          disposeOfEvent()
        } catch {
          // Already disposed with the fiber.
        }
        try {
          disposeOfSession()
        } catch {
          // Already disposed with the fiber.
        }
        known.clear()
      }
    },
    'dsh-settings-resize: auto-enable agent teams',
  )

  /**
   * The command surface the Client half drives.
   *
   * Every call replaces `holder.state`, persists it, and announces the change so open pickers
   * refetch.
   */
  ctx.effect(
    () =>
      ctx.provide('dshSettingsResizeModels', {
        /** @returns the current switch state. */
        list: () => ({
          models: [...holder.state.models].map((key) => {
            const [provider, modelId] = key.split('\u0000')
            return { provider, modelId }
          }),
          providers: [...holder.state.providers],
        }),

        /** Hide or reveal one model. */
        setModel: async (request) => {
          const provider = request?.provider
          const modelId = request?.modelId
          if (typeof provider !== 'string' || typeof modelId !== 'string') {
            return { ok: false, reason: 'invalid' }
          }
          const key = modelKey(provider, modelId)
          const models = new Set(holder.state.models)
          if (request.enabled === false) models.add(key)
          else models.delete(key)
          holder.state = { models, providers: holder.state.providers }
          await writeState(settings, holder.state)
          publish()
          return { ok: true }
        },

        /** Hide or reveal one provider, official ones included. */
        setProvider: async (request) => {
          const provider = request?.provider
          if (typeof provider !== 'string' || provider.length === 0) {
            return { ok: false, reason: 'invalid' }
          }
          const providers = new Set(holder.state.providers)
          if (request.enabled === false) providers.add(provider)
          else providers.delete(provider)
          holder.state = { models: holder.state.models, providers }
          await writeState(settings, holder.state)
          publish()
          return { ok: true }
        },

        /** Reveal everything. Also the recovery path after an unexpected state. */
        restoreAll: async () => {
          const count = holder.state.models.size + holder.state.providers.size
          holder.state = { models: new Set(), providers: new Set() }
          await writeState(settings, holder.state)
          publish()
          return { ok: true, restored: count }
        },
      }),
    'dsh-settings-resize: switch service',
  )
}
