// 精确模拟 dsh-session 的重入保护，验证延迟 append 确实能通过。
//
// 依据 dsh-session/lib/index.js：
//   publicationEntry() {
//     if (entry?.appending) throw new Error(
//       'session append cannot reenter while another append is being published')
//   }
//   commit(event, entry) {
//     entry.appending = true
//     try { ...invokeContainedSessionObservers(..., 'session/event', ...) }
//     finally { entry.appending = false }
//   }

const results = []
const check = (label, ok, detail) => {
  results.push(ok)
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label + (ok || detail === undefined ? '' : '  [' + detail + ']'))
}

// --- 一个忠实还原重入语义的 Session 替身 -------------------------------------------
function createSession() {
  const log = []
  const entry = { appending: false }
  const listeners = []

  const publicationEntry = () => {
    if (entry.appending) {
      throw new Error('session append cannot reenter while another append is being published')
    }
    return entry
  }

  const append = (type, data) => {
    publicationEntry()
    const event = { type, data, seq: log.length }
    log.push(event)
    return event
  }

  const commit = (event) => {
    entry.appending = true
    try {
      // 忠实复刻：观察者在 appending 为 true 期间被同步调用
      for (const listener of listeners) listener({ type: event.type, data: event.data })
    } finally {
      entry.appending = false
    }
  }

  return {
    log,
    entry,
    append,
    listeners,
    /** 模拟 DSH 提交一个事件并派发观察者 */
    commitEvent(type, data) {
      const event = { type, data, seq: log.length }
      log.push(event)
      commit(event)
      return event
    },
    on(listener) {
      listeners.push(listener)
    },
  }
}

// --- 1. 回调内直接 append：必须被拒 ------------------------------------------------
{
  const session = createSession()
  let caught = null
  session.on(() => {
    try {
      session.append('team/mode', { enabled: true })
    } catch (error) {
      caught = error
    }
  })
  session.commitEvent('model/selection', { provider: 'p', model: 'm' })
  check(
    'a direct append inside the observer is refused',
    caught !== null && /cannot reenter/.test(caught.message),
    caught ? caught.message : 'no error thrown',
  )
}

// --- 2. 回调内延迟 append：必须成功 ------------------------------------------------
{
  const session = createSession()
  let error = null
  session.on(() => {
    setTimeout(() => {
      try {
        session.append('team/mode', { enabled: true })
      } catch (e) {
        error = e
      }
    }, 0)
  })
  session.commitEvent('model/selection', { provider: 'p', model: 'm' })

  await new Promise((resolve) => setTimeout(resolve, 20))
  const wrote = session.log.some((e) => e.type === 'team/mode' && e.data.enabled === true)
  check('a deferred append inside the observer succeeds', wrote && error === null, error?.message)
}

// --- 3. 延迟后恰好一条，不重复 ------------------------------------------------------
{
  const session = createSession()
  session.on(() => {
    setTimeout(() => {
      session.append('team/mode', { enabled: true })
    }, 0)
  })
  session.commitEvent('model/selection', { provider: 'p', model: 'm' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  const count = session.log.filter((e) => e.type === 'team/mode').length
  check('exactly one team/mode is written', count === 1, String(count))
}

// --- 4. appending 复位后普通 append 正常 -------------------------------------------
{
  const session = createSession()
  session.commitEvent('model/selection', { provider: 'p', model: 'm' })
  let ok = true
  try {
    session.append('team/mode', { enabled: true })
  } catch {
    ok = false
  }
  check('a plain append outside the dispatch still works', ok)
}

console.log()
if (results.every(Boolean)) console.log('ALL REENTRANCY SIMULATIONS PASSED')
else {
  console.log(results.filter((ok) => !ok).length + ' SIMULATION(S) FAILED')
  process.exitCode = 1
}