// Worklet suspend and resume (flutter_pear-dg0): Bare's 'suspend' suspends the swarm (after the
// linger Bare passes, if any) and 'resume' resumes it, which announces every joined topic again
// and dials the peers back. Two real worklets on a local DHT testnet, never the public DHT. The
// Bare.on stub keeps the handlers so a test can fire them the way Bare Kit does.
//
// RUNBOOK -- from packages/flutter_pear/pear-end/:
//   node --test test/lifecycle-resume.test.js
'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const NodeModule = require('node:module')
const fs = require('node:fs')
const fsPromises = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { EventEmitter } = require('node:events')

const Hyperswarm = require('hyperswarm')
const createTestnet = require('hyperdht/testnet')
const { Method, FrameType, EventName, SwarmState } = require('../schema')

const INDEX_PATH = require.resolve('../index.js')

// Same testnet-swap technique as noise-confidentiality.test.js's own
// TestnetHyperswarm -- see that file's header for the full rationale (never
// hit the real public DHT from a test).
let currentBootstrap = null
const swarmInstances = []
class TestnetHyperswarm extends Hyperswarm {
  constructor (opts = {}) {
    super({ ...opts, bootstrap: currentBootstrap })
    swarmInstances.push(this)
  }
}
require.cache[require.resolve('hyperswarm')].exports = TestnetHyperswarm

test.after(() => Promise.all(swarmInstances.map((s) => s.destroy().catch(() => {}))))

// Same Bare-runtime-only-dep stub as index.test.js/noise-confidentiality.test.js.
function stubBareRuntimeDepsForNode () {
  const fromDir = path.dirname(INDEX_PATH)
  const fsStub = { ...fs, ...fsPromises }
  for (const [specifier, stub] of [['bare-fs', fsStub], ['bare-path', path]]) {
    const resolved = require.resolve(specifier, { paths: [fromDir] })
    if (require.cache[resolved]) continue
    const fakeModule = new NodeModule(resolved, null)
    fakeModule.exports = stub
    fakeModule.loaded = true
    require.cache[resolved] = fakeModule
  }
}
stubBareRuntimeDepsForNode()

const tmpDirs = []
function tmpDir () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pear-end-lifecycle-test-'))
  tmpDirs.push(dir)
  return dir
}
test.after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true })
})

// Trimmed copy of noise-confidentiality.test.js's own bootWorklet -- same
// real IPC wire framing, plus exposing this worklet's own real internal
// Hyperswarm instance (needed for joinWorkletAndWait/forceTopicTag's
// staggered-join workaround below).
function bootWorklet () {
  const ipc = new EventEmitter()
  const bareHandlers = {}
  const events = [] // every event this worklet sent, in order
  const writeListeners = new Set()
  ipc.write = (buf) => { for (const listener of writeListeners) listener(buf) }

  global.BareKit = { IPC: ipc }
  global.Bare = {
    argv: [tmpDir()],
    on: (name, fn) => { bareHandlers[name] = fn },
    exit: (code) => { throw new Error('Bare.exit(' + code + ') called during test') }
  }

  const swarmsBefore = swarmInstances.length
  delete require.cache[INDEX_PATH]
  require(INDEX_PATH)
  const swarm = swarmInstances[swarmsBefore]
  writeListeners.add((buf) => {
    if (buf.length < 5 || buf[4] !== FrameType.JSON) return
    try {
      const msg = JSON.parse(buf.subarray(5, 4 + buf.readUInt32BE(0)).toString())
      if (msg.ev) events.push(msg)
    } catch {}
  })

  let nextId = 1
  function call (method, params) {
    const id = nextId++
    const response = new Promise((resolve) => {
      const onWrite = (buf) => {
        if (buf.length < 5 || buf[4] !== FrameType.JSON) return
        const len = buf.readUInt32BE(0)
        let msg
        try { msg = JSON.parse(buf.subarray(5, 4 + len).toString()) } catch { return }
        if (msg.id !== id) return
        writeListeners.delete(onWrite)
        resolve(msg)
      }
      writeListeners.add(onWrite)
    })

    const body = Buffer.from(JSON.stringify({ id, m: method, p: params }))
    const frame = Buffer.concat([Buffer.from([FrameType.JSON]), body])
    const lengthPrefix = Buffer.alloc(4)
    lengthPrefix.writeUInt32BE(frame.length, 0)
    ipc.emit('data', Buffer.concat([lengthPrefix, frame]))

    return response
  }

  // Resolves on the next event matching `matcher`, or rejects after
  // `timeoutMs` if none arrives -- a fresh call always waits for a NEW
  // event from the moment it's invoked, never a past one, which is exactly
  // what's needed to prove the SECOND SWARM_JOIN call below produces a
  // genuinely fresh replay, not just observing the original connection's
  // event.
  function onEvent (matcher, timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        writeListeners.delete(onWrite)
        reject(new Error('timed out waiting for event'))
      }, timeoutMs)
      const onWrite = (buf) => {
        if (buf.length < 5 || buf[4] !== FrameType.JSON) return
        const len = buf.readUInt32BE(0)
        let msg
        try { msg = JSON.parse(buf.subarray(5, 4 + len).toString()) } catch { return }
        if (!msg.ev || !matcher(msg)) return
        clearTimeout(timer)
        writeListeners.delete(onWrite)
        resolve(msg)
      }
      writeListeners.add(onWrite)
    })
  }

  return { call, onEvent, swarm, events, bare: bareHandlers }
}

// Identical staggered-join workaround as noise-confidentiality.test.js's own
// joinWorkletAndWait/forceTopicTag -- see that file's "SECOND GOTCHA"/"THIRD
// GOTCHA" comments for the full empirical rationale (simultaneous joins on
// this local testnet never converge; the first joiner's side needs one more
// discovery pass after the second joiner has already connected).
async function joinWorkletAndWait (worklet, topicHex) {
  await worklet.call(Method.SWARM_JOIN, { topic: topicHex })
  await worklet.swarm.flush()
  await new Promise((resolve) => setTimeout(resolve, 200))
}

async function forceTopicTag (worklet, topicHex) {
  await worklet.swarm.join(Buffer.from(topicHex, 'hex'), { server: true, client: true }).flushed()
}


const TOPIC = 'dd'.repeat(32)

async function connectedPair (t) {
  const testnet = await createTestnet(3)
  currentBootstrap = testnet.bootstrap
  t.after(() => testnet.destroy())

  const a = bootWorklet()
  const b = bootWorklet()
  const isConn = (msg) => msg.ev === EventName.SWARM_CONNECTION && msg.p.topic === TOPIC
  const aConn = a.onEvent(isConn)
  const bConn = b.onEvent(isConn)
  await joinWorkletAndWait(a, TOPIC)
  await joinWorkletAndWait(b, TOPIC)
  await forceTopicTag(a, TOPIC)
  const [ac, bc] = await Promise.all([aConn, bConn])
  return { a, b, aSeesB: ac.p.peer, bSeesA: bc.p.peer }
}

const isClose = (peer) => (msg) => msg.ev === EventName.CONNECTION_CLOSE && msg.p.topic === TOPIC && msg.p.peer === peer
const isConnection = (peer) => (msg) => msg.ev === EventName.SWARM_CONNECTION && msg.p.topic === TOPIC && msg.p.peer === peer
const isConnected = (msg) => msg.ev === EventName.SWARM_LIFECYCLE && msg.p.topic === TOPIC && msg.p.state === SwarmState.CONNECTED
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('both lifecycle handlers are registered', () => {
  const w = bootWorklet()
  assert.equal(typeof w.bare.suspend, 'function')
  assert.equal(typeof w.bare.resume, 'function')
})

// resume_rejoins_topics: the Android path (its host passes linger 0).
test('suspend then resume: the swarm suspends, then rejoins the topic and reconnects', async (t) => {
  const { a, b, aSeesB } = await connectedPair(t)
  const aClosed = a.onEvent(isClose(aSeesB))

  const eventsBefore = a.events.length
  await a.bare.suspend(0)
  await aClosed
  assert.equal(a.swarm.suspended, true, 'the swarm itself is suspended')
  assert.equal(a.swarm.dht.suspended, true, 'the DHT socket is suspended')
  const whileSuspended = a.events.slice(eventsBefore).filter((m) => m.ev === EventName.SWARM_LIFECYCLE)
  assert.deepEqual(whileSuspended, [], 'no state transition while suspended (Dart shows suspended)')

  const aBack = a.onEvent(isConnection(aSeesB), 30000)
  const aConnected = a.onEvent(isConnected, 30000)
  await a.bare.resume()
  assert.equal(a.swarm.suspended, false)
  const discovery = a.swarm.status(Buffer.from(TOPIC, 'hex'))
  assert.ok(discovery, 'the topic is still joined')
  assert.equal(discovery.suspended, false, 'its discovery is announcing again')
  await aBack
  await aConnected
  assert.ok(b) // B was never touched
})

// iOS path: Bare passes the linger; the swarm suspends only once it has passed.
test('a positive linger delays the suspend, and the swarm still reconnects after it', async (t) => {
  const { a, aSeesB } = await connectedPair(t)
  const aClosed = a.onEvent(isClose(aSeesB))
  a.bare.suspend(400)
  await sleep(150)
  assert.equal(a.swarm.suspended, false, 'not yet: still inside the linger')
  await aClosed
  await sleep(200)
  assert.equal(a.swarm.suspended, true)

  const aBack = a.onEvent(isConnection(aSeesB), 30000)
  await a.bare.resume()
  await aBack
})

// quick_switch_unchanged: back before the linger runs out, nothing suspends.
test('a resume within the linger cancels the suspend', async (t) => {
  const { a, aSeesB } = await connectedPair(t)
  const eventsBefore = a.events.length
  a.bare.suspend(500)
  await sleep(100)
  await a.bare.resume()
  await sleep(900) // past the linger
  assert.equal(a.swarm.suspended, false)
  const closes = a.events.slice(eventsBefore).filter(isClose(aSeesB))
  assert.deepEqual(closes, [], 'the connection was never closed')
})

// iOS can deliver a second suspend (Dart's own linger timer after the native background hook).
test('a second suspend can bring the deadline forward but never pushes it back', async (t) => {
  const { a, aSeesB } = await connectedPair(t)
  a.bare.suspend(300)
  a.bare.suspend(5000) // later deadline: ignored
  await sleep(700)
  assert.equal(a.swarm.suspended, true, 'suspended at the first, earlier deadline')

  const aBack = a.onEvent(isConnection(aSeesB), 30000)
  await a.bare.resume()
  await aBack

  a.bare.suspend(5000)
  a.bare.suspend(200) // earlier deadline: wins
  await sleep(700)
  assert.equal(a.swarm.suspended, true, 'suspended at the second, earlier deadline')
  await a.bare.resume()
})
