#!/usr/bin/env node
/*
 * Build tools/window-keeper.exe from tools/window-keeper.c.
 *
 * The build is a single gcc invocation; there is no project system to configure. Any of these
 * toolchains work, in order of preference:
 *
 *   gcc   (MinGW-w64 / w64devkit / MSYS2)   gcc -O2 -s -o ... -luser32
 *   zig   (zig cc wraps clang + MinGW)      zig cc -O2 -o ... -luser32
 *
 * Usage:  node tools/build-keeper.cjs [--gcc <path>] [--zig <path>]
 */
'use strict'

const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const toolsDir = __dirname
const source = path.join(toolsDir, 'window-keeper.c')
const output = path.join(toolsDir, 'window-keeper.exe')

function flag(name, fallback) {
  const index = process.argv.indexOf(name)
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback
}

const gcc = flag('--gcc', process.env.KEEPER_GCC || 'gcc')
const zig = flag('--zig', process.env.KEEPER_ZIG || 'zig')

function run(file, args) {
  /*
   * Put the compiler's own directory first on PATH for the child.
   *
   * gcc locates its own as/ld through its install prefix, but the MinGW runtime DLLs it needs
   * (libwinpthread, libisl, libgcc_s ...) are only found next to the executable or on PATH.
   * Without this, a freshly unpacked toolchain fails with a bare "no compiler succeeded" that
   * says nothing about the real cause.
   */
  const dir = path.dirname(file)
  const env = { ...process.env }
  env.PATH = dir + path.delimiter + (env.PATH || '')
  const result = spawnSync(file, args, { stdio: 'inherit', env })
  return result.status === 0
}

if (!fs.existsSync(source)) {
  console.error('missing source: ' + source)
  process.exit(1)
}

console.log('building ' + path.basename(output) + ' from ' + path.basename(source))

let built = false
if (run(gcc, ['-O2', '-s', '-o', output, source, '-luser32'])) {
  console.log('built with gcc')
  built = true
} else if (run(zig, ['cc', '-O2', '-o', output, source, '-luser32'])) {
  console.log('built with zig cc')
  built = true
}

if (!built) {
  console.error('no compiler succeeded; pass --gcc <path> or --zig <path>')
  process.exit(1)
}

const size = fs.statSync(output).size
console.log('output: ' + output + '  (' + size + ' bytes)')
