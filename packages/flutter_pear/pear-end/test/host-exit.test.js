// flutter_pear-2pr -- the desktop runtime must end when its host process ends, however
// the host ends.
//
// A desktop host (macOS, Linux, Windows) runs this pear-end in a real `bare`
// subprocess over stdin/stdout. A host ended by a signal or a crash runs no
// cleanup code, so the subprocess used to stay behind under PID 1, still holding
// the store's lock, and the app's next start failed with STORAGE_UNAVAILABLE.
//
// Real processes, not stubs: a small Node "host" spawns a real `bare` running the
// real index.js, exactly as the desktop hosts do, and the test kills that host.
// Needs the `bare` runtime: BARE_BIN, or `bare` on PATH (npm i -g bare). Skipped,
// with a message, when neither runs.
//
// RUNBOOK -- from packages/flutter_pear/pear-end/:
//   node --test test/host-exit.test.js
'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { spawn, spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

// npm's `bare` is a Node wrapper that swallows signals; the desktop hosts run the native
// binary, so ask the wrapper where that is.
const BARE_BIN = String(spawnSync(process.env.BARE_BIN || 'bare', ['-p', 'Bare.argv[0]']).stdout || '').trim()
const skip = BARE_BIN ? false : 'no `bare` runtime: set BARE_BIN or run `npm i -g bare`'

const GONE_WITHIN_MS = 5000

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pear-end-host-exit-test-'))
const hosts = []

// Never touch the public DHT from a test: empty hyperdht's default bootstrap list
// (it has no option or environment variable for it here) before index.js loads.
const entry = path.join(tmp, 'entry.js')
fs.writeFileSync(entry, `
require(${JSON.stringify(require.resolve('hyperdht/lib/constants.js'))}).BOOTSTRAP_NODES.length = 0
require(${JSON.stringify(require.resolve('../index.js'))})
`)

// The host: spawns bare with piped stdin/stdout, opens a core in the store, then
// prints one line, {pid, reply}, and stays up until it is killed.
const hostScript = path.join(tmp, 'host.js')
fs.writeFileSync(hostScript, `
const { spawn } = require('node:child_process')
const [bin, entry, storage] = process.argv.slice(2)
const child = spawn(bin, [entry, storage], { stdio: ['pipe', 'pipe', 'inherit'] })
const body = Buffer.concat([Buffer.from([${require('../schema').FrameType.JSON}]),
  Buffer.from(JSON.stringify({ id: 1, m: 'store.get', p: { name: 'host-exit' } }))])
const length = Buffer.alloc(4)
length.writeUInt32BE(body.length, 0)
child.stdin.write(Buffer.concat([length, body]))
let buf = Buffer.alloc(0)
child.stdout.on('data', (d) => {
  buf = Buffer.concat([buf, d])
  while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32BE(0)) {
    const end = 4 + buf.readUInt32BE(0)
    const reply = JSON.parse(buf.subarray(5, end).toString())
    buf = buf.subarray(end)
    if (reply.id === 1) process.stdout.write(JSON.stringify({ pid: child.pid, reply }) + "\\n")
  }
})
setInterval(() => {}, 1000)
`)

/** Starts a host on [storage]; resolves once its runtime has answered a store request. */
function startHost (storage) {
  // Its own process group, so after() can clean up a runtime that outlived its host.
  const host = spawn(process.execPath, [hostScript, BARE_BIN, entry, storage],
    { stdio: ['ignore', 'pipe', 'inherit'], detached: true })
  hosts.push(host)
  return new Promise((resolve, reject) => {
    let out = ''
    const timer = setTimeout(() => reject(new Error('the runtime never answered store.get')), 15000)
    host.stdout.on('data', (d) => {
      out += d
      if (!out.includes('\n')) return
      clearTimeout(timer)
      resolve({ host, ...JSON.parse(out.slice(0, out.indexOf('\n'))) })
    })
  })
}

function isAlive (pid) {
  try { process.kill(pid, 0); return true } catch (_) { return false }
}

async function assertGone (pid) {
  const deadline = Date.now() + GONE_WITHIN_MS
  while (isAlive(pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(isAlive(pid), false, `the bare runtime outlived its host by ${GONE_WITHIN_MS} ms`)
}

async function assertStoreOpens (storage) {
  const next = await startHost(storage)
  assert.ok(next.reply.ok, 'the next start could not open the store: ' + JSON.stringify(next.reply))
}

for (const signal of ['SIGTERM', 'SIGKILL']) {
  test(`host_${signal.toLowerCase()}: the runtime ends with its host and the next start opens the store`, { skip }, async () => {
    const storage = path.join(tmp, signal)
    const { host, pid, reply } = await startHost(storage)
    assert.ok(reply.ok, JSON.stringify(reply))
    host.kill(signal)
    await assertGone(pid)
    await assertStoreOpens(storage)
  })
}

test('normal_quit_unchanged: the host ending the runtime itself still works', { skip }, async () => {
  const storage = path.join(tmp, 'normal')
  const { pid, reply } = await startHost(storage)
  assert.ok(reply.ok, JSON.stringify(reply))
  assert.equal(isAlive(pid), true, 'the runtime must stay up for as long as its host does')
  process.kill(pid, 'SIGTERM') // what the macOS host's Process.terminate() sends on a normal quit
  await assertGone(pid)
  await assertStoreOpens(storage)
})

test.after(() => {
  for (const host of hosts) {
    try { process.kill(-host.pid, 'SIGKILL') } catch (_) {}
  }
  fs.rmSync(tmp, { recursive: true, force: true })
})
