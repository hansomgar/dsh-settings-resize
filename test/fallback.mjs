// Verify the spawn-probe semantics the fallback depends on:
//   existing executable   -> stays alive -> success
//   missing executable    -> 'error'      -> failure
//   instantly-exiting exe -> 'exit'       -> failure
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const PROBE_MS = 2000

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
      if (!settled) {
        child.unref()
        settle(true)
      }
    }, PROBE_MS)
  })
}

const results = []
const check = (label, ok) => {
  results.push(ok)
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label)
}

const keeper = path.join(__dirname, '..', 'tools', 'window-keeper.exe')
const missing = path.join(__dirname, '..', 'tools', 'definitely-not-here.exe')

// 1. 真实 keeper 应判定为启动成功。
//    不能传 -ApplyOnly：那会让它立刻退出，'exit' 先到，探测就判成失败了。
const keeperStarted = await startHelper(keeper, ['-Mode', 'native'])
check('a real keeper is reported as started', keeperStarted)
if (keeperStarted) {
  // Probe 把它 unref 了，测试需要自己收尾，避免留下孤儿进程。
  const { execFileSync } = await import('node:child_process')
  try {
    execFileSync('powershell.exe', [
      '-NoProfile', '-Command',
      "Get-CimInstance Win32_Process -Filter \"Name='window-keeper.exe'\" | ForEach-Object { Invoke-CimMethod -InputObject $_ -MethodName Terminate | Out-Null }",
    ], { stdio: 'ignore' })
  } catch {
    // A leftover keeper is harmless; it exits when DSH's window closes.
  }
}

// 2. 缺失的 exe（模拟被杀软删除）应判定为失败
check('a missing executable is reported as failed', (await startHelper(missing, [])) === false)

// 3. 立即退出的程序应判定为失败
const quick = path.join(__dirname, 'quick-exit.cmd')
fs.writeFileSync(quick, '@echo off\r\nexit /b 3\r\n')
check('an executable that exits immediately is reported as failed', (await startHelper(quick, [])) === false)
fs.unlinkSync(quick)

// 4. PowerShell 兜底应能启动
check(
  'the PowerShell fallback can start',
  await startHelper('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-WindowStyle',
    'Hidden',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    path.join(__dirname, '..', 'tools', 'window-keeper.ps1'),
    '-Mode',
    'native',
  ]),
)

console.log()
if (results.every(Boolean)) console.log('ALL FALLBACK CHECKS PASSED')
else {
  console.log(results.filter((ok) => !ok).length + ' CHECK(S) FAILED')
  process.exitCode = 1
}