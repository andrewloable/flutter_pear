// pear-end — the JavaScript that runs inside the Bare worklet.
//
// Dart never sees this: it ships prebuilt (via `dart run flutter_pear:pack`,
// which wraps bare-pack) and is driven entirely over the RPC schema below.
//
// E4.4: implements the full E2 schema for real -- dynamic, Dart-driven
// topic join/leave (replacing the E1/E1.4 gate's one hardcoded topic) plus
// the file-path bulk seam (codex #4 LOCKED).
//
// Every IPC frame is a 1-byte FrameType discriminator followed by a body
// (mirrors flutter_pear/lib/src/rpc.dart). For FrameType.JSON the body is
// one UTF-8 JSON object:
//   in : {"id","m","p"}                 request
//   out: {"id","ok"} | {"id","err"}     response
//   out: {"ev","p"}                     event
/* global BareKit, Bare */
'use strict'

// BareKit only exists on mobile (flutter_pear-71g, E-D2a). A desktop host
// spawns the real `bare` runtime as a subprocess instead (E-D1's proven
// embedding shape, flutter_pear-bxp) -- desktop-ipc.js's bare-pipe-wrapped
// stdin/stdout stands in, exposing the identical .write()/.on('data', ...)
// shape. See desktop-ipc.js's own doc comment for why this file is never
// require()d by pear-end's Node-based test suite.
const { IPC } = typeof BareKit !== 'undefined' ? BareKit : require('./desktop-ipc')
const Hyperswarm = require('hyperswarm')
const Corestore = require('corestore')
const Hyperbee = require('hyperbee')
const Hyperdrive = require('hyperdrive')
const Localdrive = require('localdrive')
const Autobase = require('autobase')
const { RECIPES, validateAddWriter, validateRemoveWriter } = require('./autobase-recipes')
const BlindPairing = require('blind-pairing')
const Protomux = require('protomux')
const c = require('compact-encoding')
const crypto = require('hypercore-crypto')
const sodium = require('sodium-universal')
const fs = require('bare-fs')
const path = require('bare-path')
const { pipelinePromise, Writable, Transform } = require('streamx')
const { Method, EventName, ErrorCode, SwarmState, FrameType, HandshakeField } = require('./schema')

// Identifies this worklet process/generation. Generated once at boot, never
// changes for as long as this worklet stays alive (which may span several
// Dart hot restarts -- see attach.info below).
const SESSION_NONCE = crypto.randomBytes(16).toString('hex')
// Baked in at pack time (see pack.dart's writeBundleVersion) from a hash of
// this file + schema.js -- changes automatically whenever either does.
const BUNDLE_VERSION = require('./version')

function send (obj) {
  // Every frame this side sends carries the session nonce (E2.5 LOCKED:
  // envelope-level, not nested in `p`) so Dart can drop anything from a
  // worklet generation it has since killed or replaced -- including a
  // frame already in flight when the kill happened, which alone wouldn't
  // otherwise be caught.
  const stamped = { ...obj, [HandshakeField.ENVELOPE_NONCE]: SESSION_NONCE }
  const body = Buffer.from(JSON.stringify(stamped))
  writeFramed(Buffer.concat([Buffer.from([FrameType.JSON]), body]))
}

// E4.4 fix: IPC.write() is a byte stream, not a message queue -- nothing
// guarantees one write() arrives as exactly one delivery on the Dart side
// (bare_worklet.dart's _onIpc). Confirmed with a burst of 5 back-to-back
// diagnostic() sends during E4.4's real Hyperswarm join work (the first
// traffic pattern dense enough to ever trigger it): frames coalesced into
// one delivery, and jsonDecode failed on the mashed-together bytes. A
// 4-byte big-endian length prefix (mirrored by bare_worklet.dart's own
// send/_onIpc) lets the receiver always find the true frame boundary
// regardless of how the transport chunks or coalesces the underlying bytes.
function writeFramed (frame) {
  const lengthPrefix = Buffer.alloc(4)
  lengthPrefix.writeUInt32BE(frame.length, 0)
  IPC.write(Buffer.concat([lengthPrefix, frame]))
}

function diagnostic (reason, extra) {
  send({ ev: EventName.RPC_DIAGNOSTIC, p: { reason, ...extra } })
}

// E2.6 LOCKED: an uncaught exception or unhandled rejection would otherwise
// abort this worklet's whole host process with zero warning to Dart (bare's
// documented default). Bare.on(...) overrides that default, so instead of a
// silent abort, self-report over the existing IPC/event pipe -- reaching
// this handler means send() and the rest of the module already loaded fine,
// which covers the overwhelming majority of realistic crashes (anything
// after the first few lines of this file). A crash too early for even
// THIS handler to run (predates Bare.on registration, or the process is
// killed at the OS level) is exactly what FlutterPearBarePlugin.kt's
// IPC-closed-unexpectedly backstop (WorkletIpc.onCrash) exists for --
// see that file's relayFromWorklet.
function reportCrash (kind, err) {
  try {
    send({
      ev: EventName.WORKLET_CRASH,
      p: {
        kind,
        message: String((err && err.message) || err),
        stack: err && err.stack
      }
    })
  } catch (_) {
    // Best-effort: if send() itself is what's broken, there's nothing more
    // this handler can do -- falling through to Bare.exit() below still
    // gives the native side its IPC-closed backstop signal.
  }
  // Deliberately exit rather than let execution continue: an uncaught
  // exception means something is in an unknown state, and Bare's own
  // default (abort) reflects that continuing is unsafe. This just makes
  // the exit reportable first instead of an opaque abort.
  Bare.exit(1)
}

Bare.on('uncaughtException', (err) => reportCrash('uncaughtException', err))
Bare.on('unhandledRejection', (reason) => reportCrash('unhandledRejection', reason))

// File-path bulk seam (E4.4, codex #4 LOCKED) -- see Method.BULK_WRITE_FILE
// below. A worklet-private directory, not shared/external storage.
// Storage-dir ARGV POSITION differs by host (flutter_pear-71g, E-D2a):
// - BareKit (mobile): a synthetic argv with no binary-path/script-path
//   prefix (a worklet isn't a real OS subprocess) -- Bare.argv[0] IS the
//   storage dir directly, set by FlutterPearBarePlugin.kt/.swift's
//   Worklet.start(bundlePath, arguments:).
// - Desktop bare subprocess: a REAL OS argv (argv[0]=bare binary path,
//   argv[1]=this script's path), so the storage dir is the first REAL
//   script argument, Bare.argv[2] -- passed by the desktop host's
//   Process/bare-subprocess spawn.
// bare-os's cwd() resolves to "/" in the mobile sandbox (confirmed
// on-device), and neither BareKit nor Bare expose a storage-path helper, so
// argv is the only channel available on either host.
// Guarded explicitly (flutter_pear-pcg) so a future boot path that forgets
// to pass it fails loudly right here, at the top of module load, instead of
// a generic path.join(undefined, ...) TypeError with no indication of what
// was actually missing.
const STORAGE_DIR = typeof BareKit !== 'undefined' ? Bare.argv[0] : Bare.argv[2]
if (!STORAGE_DIR) {
  throw new Error(
    'pear-end: the worklet\'s private storage directory is missing -- ' +
    'expected Bare.argv[0] under BareKit (mobile) or Bare.argv[2] for a ' +
    'desktop bare subprocess; every host\'s boot path must pass it. ' +
    'Refusing to guess a storage directory.'
  )
}

// Opt-in PERSISTENT swarm identity (BladeWatch-rdtj.24). Without it every worklet
// start draws a random Hyperswarm key pair -- right for a phone or desktop app,
// which should not carry one trackable identity forever, but wrong for a
// long-lived server peer: a restarted process comes back as a stranger, so a
// dial-only client's existing swarm redials a key that no longer exists (it
// never reconnects), and every restart leaves a dead announcer on the DHT for
// up to 20 minutes that every later client dials and times out on. Measured on
// a head unit: 5 announcers after 5 restarts, 4 of them dead, ~9 s per failed
// dial.
//
// A host opts in by passing PERSISTENT_IDENTITY_FLAG anywhere in the worklet's
// argv after the storage dir. The 32-byte seed lives in the storage dir, mode
// 0600, written to a temp file and renamed so a crash mid-write cannot leave a
// short one. A seed of the wrong length is replaced -- the identity changes
// once, which is exactly what every start did before this option existed. It
// is a secret: whoever holds it IS this peer.
const PERSISTENT_IDENTITY_FLAG = '--persistent-identity'
const IDENTITY_SEED_FILE = path.join(STORAGE_DIR, 'swarm-identity.seed')

function loadOrCreateIdentitySeed () {
  try {
    const seed = fs.readFileSync(IDENTITY_SEED_FILE)
    if (seed.length === 32) return seed
  } catch (_) {
    // Absent on the first boot with the flag.
  }
  const seed = crypto.randomBytes(32)
  const tmp = IDENTITY_SEED_FILE + '.tmp'
  fs.writeFileSync(tmp, seed, { mode: 0o600 })
  fs.renameSync(tmp, IDENTITY_SEED_FILE)
  return seed
}

// Peers the app refused (Method.PEER_REFUSE), as public key hex. Memory only: empty after a
// worklet restart. Hyperswarm asks this firewall for every incoming connection AND before every
// dial, and bans a peer it returns true for (see unbanPeer for lifting that).
const refusedPeers = new Set()

const swarm = new Hyperswarm({
  ...(Bare.argv.includes(PERSISTENT_IDENTITY_FLAG) ? { seed: loadOrCreateIdentitySeed() } : {}),
  firewall: (remotePublicKey) => refusedPeers.has(remotePublicKey.toString('hex'))
})

// Which connections are relayed. hyperdht marks nothing on the socket it returns, but a
// relayed connection is built by connecting to the relay (c.dht.connect(relayPublicKey), on
// both the dialing and the accepting side, whichever side chose the relay) and then pointing
// the peer connection's raw UDX stream at the relay's address. So a connection is relayed
// exactly when its raw stream's remote address is the remote address of a socket this DHT
// opened toward a relay. We watch dht.connect (a public method) to learn those addresses:
// no private hyperdht state is read. Known blind spots, all in the safe direction: a direct
// peer that shares an address with a relay is reported relayed; an address once seen for a
// relay stays "relay" for the life of the worklet. The unsafe direction needs a relay socket
// we never saw opened, and every relay socket comes through dht.connect on this instance.
const dialSockets = new Set() // live sockets opened by swarm.dht.connect
const relayAddresses = new Set() // "host:port" of every socket toward a key that is not a known swarm peer
const rawAddress = (stream) => (stream && stream.remoteHost ? stream.remoteHost + ':' + stream.remotePort : null)
{
  const dhtConnect = swarm.dht.connect.bind(swarm.dht)
  swarm.dht.connect = (publicKey, opts) => {
    const socket = dhtConnect(publicKey, opts)
    dialSockets.add(socket)
    socket.once('close', () => dialSockets.delete(socket))
    // A dial to a swarm peer is the peer, not a relay; anything else is a relay candidate.
    const isPeer = swarm.peers.has(Buffer.from(publicKey).toString('hex'))
    socket.once('open', () => {
      const addr = rawAddress(socket.rawStream)
      if (addr && !isPeer) relayAddresses.add(addr)
    })
    return socket
  }
}

// Worklet suspend and resume (flutter_pear-dg0). Bare emits 'suspend' when the host suspends
// the worklet and 'resume' when it resumes it. Android's host suspends after Dart's linger and
// passes linger 0; iOS's host suspends when the app is backgrounded and passes Dart's linger,
// which Bare Kit caps at the background time iOS has left. Without this the swarm's UDP sockets stayed open,
// the OS froze the process with them, and after a long background the same DHT node never
// reconnected (no connection in 90 s on an Android 13 phone). Hyperswarm's own suspend()
// closes every connection and suspends discovery and the DHT socket; resume() re-binds it,
// announces every joined topic again and dials known peers. The suspend waits out the linger
// Bare passes, so a return within it (a quick app switch) cancels it and changes nothing.
// Calls run one after another, so a resume never overlaps a suspend still in flight.
let swarmSuspended = false // while true, sendState stays quiet: Dart shows "suspended"
let pendingSwarmSuspend = null
let swarmLifecycle = Promise.resolve()
function queueSwarmLifecycle (step) {
  swarmLifecycle = swarmLifecycle.then(step).catch((err) => {
    diagnostic('swarm lifecycle failed', { message: String((err && err.message) || err) })
  })
  return swarmLifecycle
}
let pendingSwarmSuspendAt = 0
function onWorkletSuspend (linger) {
  const suspendSwarm = () => {
    pendingSwarmSuspend = null
    swarmSuspended = true
    return queueSwarmLifecycle(() => swarm.suspend())
  }
  const at = Date.now() + (typeof linger === 'number' && linger > 0 ? linger : 0)
  // A second suspend never pushes the deadline later: on iOS, Dart's own linger timer can
  // suspend again after the native background hook did, with whatever time iOS has left.
  if (pendingSwarmSuspend) {
    if (pendingSwarmSuspendAt <= at) return swarmLifecycle
    clearTimeout(pendingSwarmSuspend)
    pendingSwarmSuspend = null
  }
  if (at > Date.now()) {
    pendingSwarmSuspendAt = at
    pendingSwarmSuspend = setTimeout(suspendSwarm, at - Date.now())
    return swarmLifecycle
  }
  return suspendSwarm()
}
function onWorkletResume () {
  if (pendingSwarmSuspend) {
    clearTimeout(pendingSwarmSuspend) // back within the linger: nothing was suspended
    pendingSwarmSuspend = null
    return swarmLifecycle
  }
  return queueSwarmLifecycle(() => {
    // Cleared first: a peer can connect while resume() is still running (the server resumes
    // before discovery), and its CONNECTED must reach Dart.
    swarmSuspended = false
    return swarm.resume()
  })
}
Bare.on('suspend', onWorkletSuspend)
Bare.on('resume', onWorkletResume)

// True unless the connection can be shown to be direct: an unreadable address counts as
// relayed. It may say relayed for a direct connection, never direct for a relayed one.
function isRelayed (conn) {
  const addr = conn ? rawAddress(conn.rawStream) : null
  if (addr === null) return true
  if (relayAddresses.has(addr)) return true
  for (const socket of dialSockets) {
    if (socket !== conn && rawAddress(socket.rawStream) === addr) return true
  }
  return false
}
if (typeof module !== 'undefined') module.exports = { isRelayed } // for tests; unused in the bundle

// Opt-in OWNER relay (Method.RELAY_SET, flutter_pear 0.4.9). Hole punching cannot
// connect two peers that are both behind randomizing NATs: hyperdht aborts with
// HOLEPUNCH_DOUBLE_RANDOMIZED_NATS without trying, and a phone on mobile data
// dialing a device on carrier CGNAT is exactly that. A blind relay
// (holepunchto/blind-relay) on a public host forwards such connections; it moves
// the Noise-encrypted stream and cannot read it.
//
// The relay belongs to whoever runs it. They pick one 12-digit relay key and set
// it on the relay and on every peer. Each side derives two key pairs from it:
// the relay listens under SERVER, peers open relay connections under MEMBER, and
// the relay's firewall refuses every other key. The derivation is a protocol:
// the relay (BladeWatch's relay/relay.js is the reference) and every peer must
// agree byte for byte, so the labels and Argon2id costs below never change.
//
// hyperdht opens relay connections with the DHT's defaultKeyPair -- both
// lib/connect.js and lib/server.js call dht.connect(relayPublicKey) with no key
// pair -- so that is what MEMBER replaces. Hyperswarm connects and listens with
// swarm.keyPair, so this peer's identity (--persistent-identity included) is
// untouched. WHEN to relay stays Hyperswarm's own policy (its toRelayFunction):
// only while this peer's NAT randomizes, or when forced after a failed punch.
const RELAY_LABEL = 'flutter_pear relay v1 '
const RELAY_KEY_DIGITS = /^[0-9]{12}$/
const RELAY_ARGON2_OPSLIMIT = 2
const RELAY_ARGON2_MEMLIMIT = 64 * 1024 * 1024
const ORIGINAL_DHT_KEY_PAIR = swarm.dht.defaultKeyPair
let relayQueue = Promise.resolve() // relay.set calls apply in the order they arrive

function relayKeyDigits (key) {
  const digits = typeof key === 'string' ? key.replace(/[\s-]/g, '') : ''
  if (!RELAY_KEY_DIGITS.test(digits)) {
    const err = new Error('a relay key is 12 digits (spaces and dashes are ignored)')
    err.code = ErrorCode.INVALID_RELAY_KEY
    throw err
  }
  return digits
}

async function deriveRelayKeyPairs (digits) {
  const salt = Buffer.alloc(sodium.crypto_pwhash_SALTBYTES)
  sodium.crypto_generichash(salt, Buffer.from(RELAY_LABEL + 'salt'))
  const root = Buffer.alloc(32)
  // Async: Argon2id at 64 MiB takes real time on a phone or head unit, and the
  // worklet's event loop carries every live connection meanwhile.
  await sodium.crypto_pwhash_async(root, Buffer.from(digits), salt,
    RELAY_ARGON2_OPSLIMIT, RELAY_ARGON2_MEMLIMIT, sodium.crypto_pwhash_ALG_ARGON2ID13)
  const derive = (role) => {
    const seed = Buffer.alloc(32)
    sodium.crypto_generichash(seed, Buffer.concat([Buffer.from(RELAY_LABEL + role), root]))
    return crypto.keyPair(seed)
  }
  return { server: derive('server'), member: derive('member') }
}

function applyRelay (member, relayPublicKey) {
  swarm.dht.defaultKeyPair = member
  swarm.relayThrough = (force, s) => (force || s.dht.randomized ? relayPublicKey : null)
}

// Changes apply in arrival order; a failed one never blocks the next.
function queueRelayChange (fn) {
  const applied = relayQueue.then(fn)
  relayQueue = applied.catch(() => {})
  return applied
}

// key null turns relaying off. A malformed key throws before anything changes.
function setRelay (key) {
  const digits = key == null ? null : relayKeyDigits(key)
  return queueRelayChange(async () => {
    if (digits === null) {
      swarm.dht.defaultKeyPair = ORIGINAL_DHT_KEY_PAIR
      swarm.relayThrough = null
      return {}
    }
    const { server, member } = await deriveRelayKeyPairs(digits)
    applyRelay(member, server.publicKey)
    return { relayPublicKey: server.publicKey.toString('hex') }
  })
}

// Relay by PUBLIC key plus a member seed. A 12-digit key (setRelay) lets every
// holder compute the relay's SERVER secret key and pose as the relay: they
// cannot read relayed traffic but see the IPs of peers that dial them and can
// drop their traffic. Here the relay's own key pair is generated independently
// on the relay host, so holding this configuration (a default key shipped in an
// app, one passed in an invite) never yields the relay's secret key.
// The seed is a secret: it never appears in a reply, an error or a log.
const RELAY_HEX_32 = /^[0-9a-fA-F]{64}$/
function setRelayKeys (p) {
  const publicKey = p && p.publicKey
  const memberSeed = p && p.memberSeed
  if (typeof publicKey !== 'string' || !RELAY_HEX_32.test(publicKey) ||
      typeof memberSeed !== 'string' || !RELAY_HEX_32.test(memberSeed)) {
    const err = new Error('a relay public key and member seed are each 64 hex characters')
    err.code = ErrorCode.INVALID_RELAY_KEY
    throw err
  }
  const relayPublicKey = Buffer.from(publicKey, 'hex')
  const member = crypto.keyPair(Buffer.from(memberSeed, 'hex'))
  return queueRelayChange(async () => {
    applyRelay(member, relayPublicKey)
    return { memberPublicKey: member.publicKey.toString('hex') }
  })
}
const connections = new Map() // peer public key (hex) -> connection, shared across topics
// The largest datagram (Method.CONNECTION_SEND) that always fits one UDP packet: libudx's base
// MTU 1200, minus its IPv6 header allowance 68, minus the 24 bytes secret-stream adds to a
// message (8-byte nonce prefix plus a 16-byte MAC). A datagram is never split.
const MAX_DATAGRAM_BYTES = 1108
// How long a new connection may stay silent before it is closed (see swarm.on('connection')). A
// live peer speaks at once (its worklet opens a Protomux channel on every connection), and any
// Hyperswarm peer sends a keepalive every 5 s (hyperdht's connectionKeepAlive): 8 s leaves 3 s of
// one-way latency.
const SILENT_PEER_MS = 8000
// peer hex -> Protomux message sender for Method.CONNECTION_WRITE -- see the
// Protomux.from(conn) comment in swarm.on('connection', ...) below for why
// this can't just be conn.write() directly once BlindPairing (E5.6) is in
// the picture.
const connectionChannels = new Map()

// E5.6 -- blind-pairing wrapper (PearPairing). Reuses the SAME swarm every
// other capability shares (blind-pairing listens for its own 'connection'
// events on it, exactly like the swarm.on('connection', ...) below).
const pairing = new BlindPairing(swarm)

// Topics Dart has asked to join, by hex -- Hyperswarm itself tracks join
// state internally (per-topic PeerDiscovery in its own `_discovery` map);
// this is OUR bookkeeping for event routing and the E2.7 state machine, one
// entry per topic actually requested via Method.SWARM_JOIN below (E4.4:
// replaces the E1/E1.4 gate's single hardcoded topic).
const topics = new Map() // topic hex -> { connectedPeers: Set<peer hex>, everConnected: bool, acceptUnannounced: bool }
// Every open connection, with its PeerInfo: SWARM_JOIN re-tags any that carry no joined topic (see
// tagUntaggedConnections).
const openConnections = new Map() // conn -> info

// E2.7: the PearSwarmState machine's wire side -- see swarm.dart's
// PearSwarmStatus/PearSwarmState for the Dart-side consumer.
function sendState (topicHex, state, reason) {
  if (swarmSuspended) return // the connections suspend() closes are not news; see onWorkletSuspend
  send({ ev: EventName.SWARM_LIFECYCLE, p: { topic: topicHex, state, ...(reason ? { reason } : {}) } })
}

swarm.on('connection', (conn, info) => {
  const peer = info.publicKey.toString('hex')
  connections.set(peer, conn)
  const openedAt = Date.now()
  let relayed = isRelayed(conn) // this device's view; updated if the path changes (remote-changed)
  let lastError = null // set by conn.on('error') below, which fires before 'close'
  // A connection that has read nothing after SILENT_PEER_MS has lost its other half without a reset
  // reaching this side: KinNode gap G16 on devices, where Hyperswarm resolved a duplicate
  // differently on each side and each kept a half the other had destroyed. Hyperswarm keeps such a
  // connection until UDX times out (13 to 18 s measured) and may refuse the peer's new dials for
  // it meanwhile (its duplicate tie-break keeps an existing connection that has read nothing).
  // Close it, so the next dial makes a connection that works.
  const silent = setTimeout(() => {
    if (conn.rawBytesRead > 0) return
    const err = new Error('peer sent nothing on this connection')
    err.code = 'PEER_SILENT'
    conn.destroy(err)
  }, SILENT_PEER_MS)
  conn.on('close', () => clearTimeout(silent))

  // Messages that arrived before this connection was tagged with any joined
  // topic (base64, oldest first) -- see tagInboundConnection below. Released
  // by the first announce(), right after its SWARM_CONNECTION.
  let held = []
  let heldBytes = 0

  // A peer can be discovered via more than one joined topic at once
  // (Hyperswarm shares one connection across every topic that found it) --
  // `info.topics` lists every topic seen SO FAR, and `info.on('topic', ...)`
  // fires for one discovered AFTER this connection already exists. Route
  // each associated, currently-joined topic its own swarm.connection +
  // CONNECTED transition; a topic nobody asked to join (not in `topics`) is
  // silently ignored here, same as everywhere else below.
  const announce = (topicBuf) => {
    const topicHex = topicBuf.toString('hex')
    const t = topics.get(topicHex)
    if (!t || t.connectedPeers.has(peer)) return
    t.connectedPeers.add(peer)
    t.everConnected = true
    send({ ev: EventName.SWARM_CONNECTION, p: { topic: topicHex, peer, relayed } })
    sendState(topicHex, SwarmState.CONNECTED)
    for (const data of held) send({ ev: EventName.CONNECTION_DATA, p: { topic: topicHex, peer, data } })
    held = []
    heldBytes = 0
  }
  for (const topicBuf of info.topics) announce(topicBuf)
  info.on('topic', announce)
  // Hyperswarm keeps one PeerInfo per peer across its connections: drop this connection's
  // listener when it closes, or a closed connection's announce keeps firing for later ones.
  conn.on('close', () => info.off('topic', announce))
  // A relayed connection can become direct (hyperdht keeps punching), which moves the raw
  // stream's remote address. Re-evaluate then, and tell each joined topic only on a change.
  if (conn.rawStream) {
    conn.rawStream.on('remote-changed', () => {
      const now = isRelayed(conn)
      if (now === relayed) return
      relayed = now
      for (const topicBuf of info.topics) {
        const topicHex = topicBuf.toString('hex')
        const t = topics.get(topicHex)
        if (!t || !t.connectedPeers.has(peer)) continue
        send({ ev: EventName.CONNECTION_PATH, p: { topic: topicHex, peer, relayed } })
      }
    })
  }
  openConnections.set(conn, info)
  conn.on('close', () => openConnections.delete(conn))
  // An outbound connection is tagged by the lookup that found the peer, unless Hyperswarm made it to
  // redial a peer for topics this side has since left (see tagUntaggedConnections): tag that one as
  // an inbound one.
  if (!info.client || carriesNoJoinedTopic(info)) tagInboundConnection(conn, info)

  // A datagram from the peer (Method.CONNECTION_SEND on its side): encrypted and authenticated
  // by the connection's Noise session, but unordered, unreliable and replayable. Unlike
  // CONNECTION_DATA it is never held: one that arrives before a joined topic is tagged is dropped.
  conn.on('message', (buffer) => {
    if (buffer.byteLength > MAX_DATAGRAM_BYTES) return
    const data = buffer.toString('base64')
    for (const topicBuf of info.topics) {
      const topicHex = topicBuf.toString('hex')
      if (topics.has(topicHex)) send({ ev: EventName.CONNECTION_MESSAGE, p: { topic: topicHex, peer, data } })
    }
  })

  // Method.CONNECTION_DATA/CONNECTION_WRITE's raw app-data pass-through must
  // go through a Protomux channel, not conn.on('data')/conn.write()
  // directly (E5.6 review fix). BlindPairing wraps EVERY connection in a
  // Protomux instance the moment it connects (its own getMuxer, which does
  // `Protomux.from(stream)` and caches the result on `stream.userData`) --
  // a second, independent raw 'data' listener on that same stream sees
  // bytes Protomux's own framing doesn't recognize and destroys the whole
  // connection on the first parse failure (confirmed by tracing
  // protomux/index.js's _ondata -> _safeDestroy -> stream.destroy). Calling
  // Protomux.from(conn) here reuses that SAME shared instance (the
  // stream.userData cache works regardless of which side constructs it
  // first) instead of attaching a second, conflicting listener -- exactly
  // the pattern Hypercore's own replicate() uses to coexist with
  // BlindPairing on one connection.
  const mux = Protomux.from(conn)
  const channel = mux.createChannel({ protocol: 'pear-connection-data' })
  const message = channel.addMessage({
    encoding: c.buffer,
    onmessage (data) {
      const payload = data.toString('base64')
      let routed = false
      for (const topicBuf of info.topics) {
        const topicHex = topicBuf.toString('hex')
        if (topics.has(topicHex)) {
          send({ ev: EventName.CONNECTION_DATA, p: { topic: topicHex, peer, data: payload } })
          routed = true
        }
      }
      if (routed) return
      // Not tagged yet: hold it rather than drop it -- a peer that dialed in
      // usually speaks first. Bounded; a peer that outruns the bound loses
      // the connection instead of silently losing messages.
      heldBytes += data.byteLength
      if (heldBytes > MAX_HELD_BYTES) return conn.destroy()
      held.push(payload)
    }
  })
  channel.open()
  connectionChannels.set(peer, message)

  conn.on('close', () => {
    // Identity-checked: if `peer` already reconnected (a new `conn` for the
    // same public key raced this stale one's close), this is a stale
    // connection closing -- don't clear the live entry a newer
    // 'connection' event already installed, and don't tell Dart the
    // (still-live) peer disconnected.
    if (connections.get(peer) !== conn) return
    connections.delete(peer)
    connectionChannels.delete(peer)
    replicationStreams.delete(peer) // E5.2: the chained replicate() stream dies with its connection
    const stats = closeStats(conn, openedAt, lastError, relayed)
    for (const topicBuf of info.topics) {
      const topicHex = topicBuf.toString('hex')
      const t = topics.get(topicHex)
      if (!t || !t.connectedPeers.has(peer)) continue
      t.connectedPeers.delete(peer)
      send({ ev: EventName.CONNECTION_CLOSE, p: { topic: topicHex, peer, stats } })
      if (t.connectedPeers.size === 0) sendState(topicHex, SwarmState.RECONNECTING)
    }
  })
  // 'close' fires after 'error' regardless; nothing more to do here beyond
  // surfacing it as a diagnostic per associated topic.
  conn.on('error', (err) => {
    lastError = err
    for (const topicBuf of info.topics) {
      send({ ev: EventName.SWARM_LIFECYCLE, p: { topic: topicBuf.toString('hex'), event: 'connection-error', message: scrub(String(err)) } })
    }
  })
})

// Why a connection closed, carried on its CONNECTION_CLOSE (found by BladeWatch, rdtj.34: drops
// over mobile data could not be told apart -- UDX timeouts under load, or a carrier NAT mapping
// expiring). One object per close, nothing per packet; the host decides whether to log it.
// Counts and codes only: never an address or a key, since a host's log may leave the device.
// `error` is null for a clean close by either side. UDX's own counters, sampled as the stream
// ends: rtt is its smoothed RTT, rtoCount its retransmission timeouts. `relayed` is the value
// when the connection ended (see isRelayed): a boolean, never an address.
function closeStats (conn, openedAt, err, relayed) {
  const raw = conn.rawStream
  const read = (f) => {
    try {
      const v = raw ? f(raw) : null
      return v === undefined ? null : v
    } catch (_) {
      return null // a raw stream without UDX's counters
    }
  }
  return {
    error: err ? errorOf(err) : null,
    ageMs: Date.now() - openedAt,
    bytesIn: read((r) => r.bytesReceived),
    bytesOut: read((r) => r.bytesTransmitted),
    rtt: read((r) => r.rtt),
    rtoCount: read((r) => r.rtoCount),
    retransmits: read((r) => r.retransmits),
    ipv6: read((r) => (r.remoteFamily ? r.remoteFamily === 6 : null)),
    relayed: relayed !== false
  }
}

// An error's code, or else its scrubbed message.
function errorOf (err) {
  if (err && typeof err.code === 'string' && err.code) return err.code
  return scrub(String((err && err.message) || err))
}

// Masks anything address- or key-shaped: some error messages embed one (udx-native: "<host> is
// not a valid IP address").
function scrub (text) {
  return text
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '<ip>')
    .replace(/(?:[0-9a-f]{0,4}:){2,}[0-9a-f]{0,4}/gi, '<ip>') // IPv6, '::1' included
    .replace(/\b[0-9a-f]{16,}\b/gi, '<key>')
    .slice(0, 160)
}

// Hyperswarm tags a connection with a topic (`info.topics`, which gates every
// event above) only when THIS side's own discovery query finds the peer
// (`_handlePeer` -> `peerInfo._topic()`). A connection the OTHER peer dialed
// in -- the normal case for whoever joined first, e.g. an always-on device a
// phone connects to hours later -- therefore arrives untagged, and used to
// stay silent (no SWARM_CONNECTION, every message dropped) until this side's
// next scheduled refresh: hyperswarm's REFRESH_INTERVAL, 10 minutes plus up to
// 2 of jitter. The test suite's `forceTopicTag` was working around exactly
// this.
//
// So on an inbound connection, re-run discovery for every joined topic now.
// It re-announces and finds the peer's own announcement, tagging EXACTLY the
// topics that peer is on -- never a topic merely because this side joined it
// (the swarm also carries blind-pairing and replication peers). Retried
// because the dialing peer's announcement can still be in flight when its
// connection lands; refresh() coalesces with one already running.
const TAG_RETRY_DELAYS_MS = [0, 1000, 3000, 7000, 15000, 30000]
// Bounds what a peer that dialed in can park before it is tagged: a real peer's first flight is a
// few KB, and Hyperswarm's 64-peer cap then bounds the whole worklet at 16 MiB.
const MAX_HELD_BYTES = 256 * 1024

function tagInboundConnection (conn, info) {
  // `acceptUnannounced` (PearSwarm.join): with exactly ONE joined topic that accepts dialers it
  // cannot find announced, an inbound connection belongs to that topic -- tag it now. Tagging by
  // announcement alone raced the dialer's announcement against the retries below: from a phone
  // behind a slow or randomizing NAT it often lost, and the connection sat open and silent
  // (found by BladeWatch, 5 of 8 routes from a hotspot). Never with several such topics: the
  // connection could belong to any of them. _topic() is what Hyperswarm's own discovery calls.
  const accepting = [...topics].filter(([, t]) => t.acceptUnannounced)
  if (accepting.length === 1) info._topic(Buffer.from(accepting[0][0], 'hex'))
  const tagged = () => info.topics.some((topicBuf) => topics.has(topicBuf.toString('hex')))
  let attempt = 0
  let timer = null
  const next = () => {
    if (conn.destroyed || tagged() || attempt >= TAG_RETRY_DELAYS_MS.length) return
    timer = setTimeout(() => {
      for (const topicHex of topics.keys()) {
        const discovery = swarm.status(Buffer.from(topicHex, 'hex'))
        if (discovery) discovery.refresh().catch(() => {})
      }
      next()
    }, TAG_RETRY_DELAYS_MS[attempt++])
  }
  next()
  conn.on('close', () => clearTimeout(timer))
}

// DRIVE_GET/DRIVE_PUT used to be one plain pipeline, bounded only by Dart's 10 s RPC timeout, so a
// large file on a slow network failed while bytes were still flowing (KinNode gap G15: 20 MB over
// mobile data). The transfer now fails only when NO bytes move for `idleMs` (default 30 s), with
// TRANSFER_STALLED; Dart gives the call a long overall cap instead. With a `transfer` id, progress
// is reported as DRIVE_PROGRESS events.
const DEFAULT_TRANSFER_IDLE_MS = 30000
const PROGRESS_INTERVAL_MS = 250

async function watchedTransfer (source, sink, p, total) {
  const idleMs = Number.isInteger(p.idleMs) && p.idleMs > 0 ? p.idleMs : DEFAULT_TRANSFER_IDLE_MS
  const transfer = typeof p.transfer === 'string' ? p.transfer : null
  let bytes = 0
  let lastReport = 0
  const report = () => {
    lastReport = Date.now()
    send({ ev: EventName.DRIVE_PROGRESS, p: { transfer, bytes, total } })
  }
  const counter = new Transform({
    transform (chunk, cb) {
      bytes += chunk.byteLength
      timer.refresh()
      if (transfer && Date.now() - lastReport >= PROGRESS_INTERVAL_MS) report()
      cb(null, chunk)
    }
  })
  const timer = setTimeout(() => {
    const err = new Error('transfer moved no bytes for ' + idleMs + ' ms')
    err.code = ErrorCode.TRANSFER_STALLED
    counter.destroy(err)
  }, idleMs)
  try {
    await pipelinePromise(source, counter, sink)
  } finally {
    clearTimeout(timer)
  }
  if (transfer) report()
}

// True when no topic of the connection is still joined in Hyperswarm, by Dart or by anything else on
// this swarm: it was made for topics since left. A blind-pairing connection carries a topic that
// blind-pairing has joined, so it is never re-tagged as a Dart topic's peer.
function carriesNoJoinedTopic (info) {
  return !info.topics.some((t) => swarm.status(t))
}

// A connection can outlive every topic it was made for: Hyperswarm redials a peer the moment a
// connection closes while its topic is still joined, and the new connection stays open after both
// sides leave that topic. When both then join the next topic, each side attaches it only if its own
// lookup finds the other's announcement, and a lookup that ran before the announcement landed finds
// nothing until the next refresh, minutes later (KinNode gap G16: one side reported the connection,
// the other never did and dropped its data). tagInboundConnection's retries cannot help, they only
// refresh topics joined at the time, and they cover inbound connections only, while this happens
// to either side. So when a join leaves exactly one topic accepting unannounced peers, give it
// every open connection, inbound or outbound, that carries no joined topic (carriesNoJoinedTopic),
// as tagInboundConnection does for a new inbound one.
function tagUntaggedConnections () {
  const accepting = [...topics].filter(([, t]) => t.acceptUnannounced)
  if (accepting.length !== 1) return
  const topicBuf = Buffer.from(accepting[0][0], 'hex')
  for (const [conn, info] of openConnections) {
    if (conn.destroyed) continue
    if (!carriesNoJoinedTopic(info)) continue
    info._topic(topicBuf)
  }
}

// Hyperswarm 4.x's own event surface (checked against its installed source)
// is only 'connection'/'update'/'ban' -- no distinct "found a candidate,
// handshaking" event exists to observe. 'update' (fired on any change to
// the swarm's known-peer set) is the closest available proxy for
// PearSwarmState.connecting: something is happening and a given tracked
// topic doesn't have a live connection yet.
swarm.on('update', () => {
  for (const [topicHex, t] of topics) {
    if (t.connectedPeers.size === 0 && swarm.peers.size > 0) sendState(topicHex, SwarmState.CONNECTING)
  }
})

// Defensive, not load-bearing: Hyperswarm 4.17.0 never actually emits
// 'error' on the swarm itself (checked against its installed source) -- but
// Node/Bare's EventEmitter aborts the whole process on an unhandled 'error'
// emission, so keeping a listener here is cheap insurance against a future
// version (or an internal dependency) that does. PearSwarm.join's Dart-side
// bounded timeout (swarm.dart's PearSwarmDefaults.joinTimeout) is what
// actually GUARANTEES a PearSwarmState.failed transition regardless of
// whether this ever fires -- this is best-effort classification only.
swarm.on('error', (err) => {
  for (const [topicHex, t] of topics) {
    send({ ev: EventName.SWARM_LIFECYCLE, p: { topic: topicHex, event: 'swarm-error', message: String(err) } })
    if (!t.everConnected) sendState(topicHex, SwarmState.FAILED, ErrorCode.UDP_BLOCKED)
  }
})

const BULK_STORAGE_DIR = path.join(STORAGE_DIR, 'pear-bulk')

// E5.2 -- Corestore/Hypercore wrapper (PearStore/PearCore). Same
// STORAGE_DIR-rooted storage rationale as BULK_STORAGE_DIR above. Opened
// once at boot, like `swarm` -- Method.STORE_GET below never re-opens it.
const store = new Corestore(path.join(STORAGE_DIR, 'pear-corestore'))

// Desktop only (flutter_pear-2pr): this runtime is a subprocess, and one that outlives its
// host keeps the store locked, so the app's next start fails with STORAGE_UNAVAILABLE. When
// the host is gone, release the store, leave the swarm and exit. The exit is bounded:
// leaving the swarm talks to the network, and the next start may already be waiting.
const HOST_GONE_EXIT_MS = 2000
if (typeof BareKit === 'undefined') {
  IPC.onHostGone(() => {
    setTimeout(() => Bare.exit(0), HOST_GONE_EXIT_MS)
    Promise.allSettled([store.close(), swarm.destroy()]).then(() => Bare.exit(0))
  })
}

// Cores this worklet generation has opened via Method.STORE_GET, by public
// key (hex) -- Method.CORE_APPEND/CORE_GET/CORE_REPLICATE/CORE_CLOSE all
// look a core up here rather than trusting whatever key Dart sends.
const cores = new Map() // key hex -> hypercore instance
const closedCores = new Set() // key hex -- see Method.CORE_CLOSE

// Per-peer chained replication stream (E5.2): Hypercore's own replicate()
// takes either a raw duplex stream OR the stream object returned by a
// PRIOR replicate() call, so multiple cores can multiplex over the same
// peer connection -- passing the raw connection twice would open two
// independent protocol streams over one socket and corrupt both. Chaining
// through here is what lets E5.3's Hyperbee (itself hypercore-backed) and
// this wrapper share a connection safely later.
const replicationStreams = new Map() // peer hex -> stream

function getCoreOrThrow (keyHex) {
  const core = cores.get(keyHex)
  if (!core) {
    const err = new Error('unknown core: ' + keyHex)
    err.code = ErrorCode.UNKNOWN_CORE
    throw err
  }
  return core
}

function getOpenCoreOrThrow (keyHex) {
  const core = getCoreOrThrow(keyHex)
  if (closedCores.has(keyHex)) {
    const err = new Error('core is closed: ' + keyHex)
    err.code = ErrorCode.CORE_CLOSED
    throw err
  }
  return core
}

// Shared by Method.CORE_REPLICATE (E5.2) and Method.BEE_REPLICATE (E5.3):
// replicates [core] over the connection to [peerHex], chaining through any
// prior replicate() call's returned stream for that same peer -- see
// replicationStreams' doc above for why passing the raw connection twice
// would corrupt things.
function replicateOverPeer (core, peerHex) {
  const conn = connections.get(peerHex)
  if (!conn) {
    const err = new Error('unknown peer: ' + peerHex)
    err.code = ErrorCode.UNKNOWN_PEER
    throw err
  }
  const base = replicationStreams.get(peerHex) || conn
  const stream = core.replicate(base)
  replicationStreams.set(peerHex, stream)
}

// Wraps an E5.2/E5.3 handler body so a genuine Corestore/Hypercore failure
// (disk I/O, corrupt storage, an unwritable session, ...) reaches Dart as
// STORAGE_UNAVAILABLE (schema.dart documents every E5 storage err.code as
// reusing it) instead of an uncategorized base PearException. Only applies
// when the caught error has no `.code` yet -- every error this file already
// throws with one set (INDEX_OUT_OF_RANGE, CORE_CLOSED, UNKNOWN_CORE,
// UNKNOWN_PEER, ...) passes through untouched.
async function withStorageErrors (fn) {
  try {
    return await fn()
  } catch (err) {
    if (!err.code) err.code = ErrorCode.STORAGE_UNAVAILABLE
    throw err
  }
}

// E5.6's own analog of withStorageErrors above -- a pairing failure isn't a
// storage-substrate issue (schema.dart categorizes every explicit E5.6 code
// as .connection, never .storage), so an uncoded blind-pairing/Protomux
// error (e.g. a malformed confirm key) gets PAIRING_FAILED instead of
// STORAGE_UNAVAILABLE (E5.6 review fix -- using withStorageErrors here would
// silently surface as the wrong exception category, PearStorageException
// instead of PearConnectionException).
async function withPairingErrors (fn) {
  try {
    return await fn()
  } catch (err) {
    if (!err.code) err.code = ErrorCode.PAIRING_FAILED
    throw err
  }
}

// E5.3 -- Hyperbee KV wrapper (PearBee). Its own registry, independent of
// `cores` above: a bee wraps a hypercore in B-tree-encoded blocks, which is
// a different (and incompatible) use of that same underlying core than
// treating it as a raw Method.CORE_* log -- callers shouldn't open the same
// name/key for both purposes, same caveat real Corestore/Hyperbee has.
const bees = new Map() // bee key hex -> hyperbee instance
const closedBees = new Set() // bee key hex -- see Method.BEE_CLOSE
const beeWatchers = new Map() // watchId -> { watcher, beeKeyHex } -- see Method.BEE_WATCH/BEE_UNWATCH

function getBeeOrThrow (keyHex) {
  const bee = bees.get(keyHex)
  if (!bee) {
    const err = new Error('unknown bee: ' + keyHex)
    err.code = ErrorCode.UNKNOWN_BEE
    throw err
  }
  return bee
}

function getOpenBeeOrThrow (keyHex) {
  const bee = getBeeOrThrow(keyHex)
  if (closedBees.has(keyHex)) {
    const err = new Error('bee is closed: ' + keyHex)
    err.code = ErrorCode.BEE_CLOSED
    throw err
  }
  return bee
}

// A bee's range/watch bounds arrive as optional base64 fields -- decodes
// whichever of gt/gte/lt/lte are present into the {gt,gte,lt,lte} shape
// Hyperbee's own range methods expect (undefined bounds are simply absent
// from the returned object, matching "no bound on this side").
function decodeRange (p) {
  const range = {}
  for (const bound of ['gt', 'gte', 'lt', 'lte']) {
    if (p[bound] != null) range[bound] = Buffer.from(p[bound], 'base64')
  }
  if (p.reverse) range.reverse = true
  if (p.limit != null) range.limit = p.limit
  return range
}

// E5.5 -- Hyperdrive file wrapper (PearDrive). Its own registry, same
// independence rationale as `bees` above.
const drives = new Map() // drive key hex -> hyperdrive instance
const closedDrives = new Set() // drive key hex -- see Method.DRIVE_CLOSE

function getDriveOrThrow (keyHex) {
  const drive = drives.get(keyHex)
  if (!drive) {
    const err = new Error('unknown drive: ' + keyHex)
    err.code = ErrorCode.UNKNOWN_DRIVE
    throw err
  }
  return drive
}

function getOpenDriveOrThrow (keyHex) {
  const drive = getDriveOrThrow(keyHex)
  if (closedDrives.has(keyHex)) {
    const err = new Error('drive is closed: ' + keyHex)
    err.code = ErrorCode.DRIVE_CLOSED
    throw err
  }
  return drive
}

// E5.6 -- blind-pairing wrapper (PearPairing). One entry per invite this
// worklet generation created via Method.PAIRING_CREATE_INVITE -- unlike
// cores/bees/drives, an invite has no name/key-based reopen (each
// PAIRING_CREATE_INVITE call always makes a genuinely new invite), so
// there's no closedInvites-style set: PAIRING_REVOKE just deletes the
// entry outright.
const invites = new Map() // invite id hex -> { member, resourceKey, seed, candidates: Map<candidateId hex, { request, resolve }> }

function getInviteOrThrow (inviteIdHex) {
  const invite = invites.get(inviteIdHex)
  if (!invite) {
    const err = new Error('unknown invite: ' + inviteIdHex)
    err.code = ErrorCode.UNKNOWN_INVITE
    throw err
  }
  return invite
}

// See the WORKAROUND comment above Method.PAIRING_CREATE_INVITE for why
// these exist: blind-pairing-core@2.10.1's compact-encoding round trip
// (`optionalBuffer`) decodes ANY zero-length buffer back as `null` --
// tripping it up wherever a value it treats as opaque bytes (candidate
// userData, or the app's confirm key riding in `additional.data`) happens
// to be empty. Every such byte string that crosses into blind-pairing gets
// a 1-byte flag prefixed on the way in and stripped back off on the way
// out, so a truly zero-length buffer never reaches the buggy path.
const OPTIONAL_BUFFER_EMPTY = 0
const OPTIONAL_BUFFER_PRESENT = 1

function encodeOptionalBufferSafe (realBuffer) {
  return Buffer.concat([
    Buffer.from([realBuffer.length > 0 ? OPTIONAL_BUFFER_PRESENT : OPTIONAL_BUFFER_EMPTY]),
    realBuffer
  ])
}

function decodeOptionalBufferSafe (wireBuffer) {
  if (!wireBuffer || wireBuffer.length === 0) return Buffer.alloc(0)
  return wireBuffer[0] === OPTIONAL_BUFFER_PRESENT ? wireBuffer.subarray(1) : Buffer.alloc(0)
}

// E5.8 -- Autobase wrapper (PearBase). Its own registry, same independence
// rationale as bees/drives above -- an Autobase instance owns its OWN
// writer/system/view cores inside a per-base NAMESPACED session of `store`
// (see BASE_OPEN below for why namespacing is required at all: Autobase
// always derives its local writer core as store.get({name: 'local'})
// internally, so two DIFFERENT bases sharing the same un-namespaced store
// would silently collide on the identical writer core).
const bases = new Map() // base key hex -> { base, recipe }
const closedBases = new Set() // base key hex -- see Method.BASE_CLOSE
const baseWatchers = new Map() // watchId -> { unlisten, baseKeyHex } -- see Method.BASE_WATCH/BASE_UNWATCH

function getBaseOrThrow (keyHex) {
  const entry = bases.get(keyHex)
  if (!entry) {
    const err = new Error('unknown base: ' + keyHex)
    err.code = ErrorCode.UNKNOWN_BASE
    throw err
  }
  return entry
}

function getOpenBaseOrThrow (keyHex) {
  const entry = getBaseOrThrow(keyHex)
  if (closedBases.has(keyHex)) {
    const err = new Error('base is closed: ' + keyHex)
    err.code = ErrorCode.BASE_CLOSED
    throw err
  }
  return entry
}

// E4.4 fix: accumulates bytes across deliveries and splits on the 4-byte
// length prefix writeFramed() stamps -- see that function's doc. Mirrors
// bare_worklet.dart's _onIpc accumulator on the Dart side.
let recvBuffer = Buffer.alloc(0)

IPC.on('data', (buf) => {
  recvBuffer = recvBuffer.length ? Buffer.concat([recvBuffer, buf]) : buf
  while (recvBuffer.length >= 4) {
    const frameLength = recvBuffer.readUInt32BE(0)
    if (recvBuffer.length < 4 + frameLength) break // frame not fully here yet
    handleFrame(recvBuffer.subarray(4, 4 + frameLength))
    recvBuffer = recvBuffer.subarray(4 + frameLength)
  }
})

function handleFrame (buf) {
  if (buf.length === 0) return

  const frameType = buf[0]
  if (frameType !== FrameType.JSON) {
    // No FrameType.RAW reader exists yet (M3's bulk transport is the first
    // planned consumer) -- surfaced, not silently dropped, same as any
    // other byte this version of the schema doesn't recognize.
    diagnostic('unhandled frame type', { frameType })
    return
  }

  let frame
  try { frame = JSON.parse(buf.subarray(1).toString()) } catch (error) {
    diagnostic('malformed JSON control frame', { error: String(error) })
    return
  }
  if (!frame || typeof frame.id !== 'number') {
    // `!frame` guards `frame.id` below from throwing on JSON `null`
    // (JSON.parse('null') is valid JS `null`, and `null.id` throws --
    // that would otherwise crash the whole worklet host process, since
    // bare-kit has no per-call error boundary here). Valid-but-wrong-shape
    // JSON (including this) is a shape mismatch: the worklet only ever
    // receives request frames (Dart->worklet).
    diagnostic('JSON control frame was not a request', { frame })
    return
  }
  Promise.resolve()
    .then(() => handle(frame))
    .then(
      (ok) => send({ id: frame.id, ok: ok ?? null }),
      (err) => send({
        id: frame.id,
        err: {
          message: String((err && err.message) || err),
          code: err && err.code,
          stack: err && err.stack
        }
      })
    )
}

// True if [target] resolves strictly inside [root] -- not equal to it, and
// not merely string-prefixed by it (a naive startsWith would wrongly accept
// a sibling like /root-evil as being inside /root). Used by
// [guardMirrorDestination] as the DRIVE_MIRROR_TO_DISK "path-escape" check.
function isContainedPath (root, target) {
  const rel = path.relative(root, target)
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)
}

// Wraps a real Localdrive destination for DRIVE_MIRROR_TO_DISK (zip-slip
// hardening, plan decision 36): every write-type call mirror-drive makes on
// the destination -- `symlink`, `createWriteStream`, `del` -- is
// intercepted first.
//
// `symlink` is rejected UNCONDITIONALLY, never delegated to the real
// Localdrive: symlinks are never legitimately needed for this drive-to-disk
// use case, and Localdrive.symlink() writes a RELATIVE linkname's target
// uncontained (only an absolute-looking linkname gets resolved against the
// drive root first) -- a malicious peer publishing symlink `/x` -> `../../..`
// then file `/x/payload` would otherwise plant a symlink the OS later
// follows outside `root` for that second, unrelated entry. Rejecting every
// symlink outright closes this completely, rather than trying to validate
// individual targets.
//
// `createWriteStream` and `del` additionally resolve their key against
// `root` and reject with `path-escape` if the resolved path isn't strictly
// contained -- defense in depth alongside the unconditional symlink
// rejection (Localdrive's own `unix-path-resolve`-based key resolution
// already throws on a `..`-escaping KEY; this catches the resolved-path
// case explicitly per plan decision 36's own wording, and protects against
// a future entry type or an already-symlinked destination from outside this
// mirror run).
//
// [onReject] is called `(key, reason)` for every rejection, `reason` being
// exactly `'symlink-rejected'` or `'path-escape'`.
function guardMirrorDestination (localDrive, root, onReject) {
  // A Proxy, not a hand-rolled object listing only the write-type methods:
  // mirror-drive also calls .ready()/.entry()/.list()/.core/.getBlobs (some
  // conditionally) on its destination for lifecycle and diffing -- a
  // bespoke stand-in would need to track every one of those exactly, and
  // silently break (or throw "not a function") if a future mirror-drive
  // version calls one more. Delegating through Reflect for anything not
  // explicitly guarded means this stays correct by construction.
  return new Proxy(localDrive, {
    get (target, prop, receiver) {
      if (prop === 'symlink') {
        return async (key) => { onReject(key, 'symlink-rejected') }
      }
      if (prop === 'del') {
        return async (key) => {
          if (!isContainedPath(root, target.toPath(key))) {
            onReject(key, 'path-escape')
            return
          }
          return target.del(key)
        }
      }
      if (prop === 'createWriteStream') {
        return (key, opts) => {
          if (!isContainedPath(root, target.toPath(key))) {
            onReject(key, 'path-escape')
            // mirror-drive pipes the source read stream INTO whatever this
            // returns -- a real writable sink that just discards every
            // chunk, so the pipeline still completes cleanly without ever
            // touching disk for this entry.
            return new Writable({ write (data, cb) { cb(null) } })
          }
          return target.createWriteStream(key, opts)
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    }
  })
}

async function handle ({ m, p }) {
  switch (m) {
    // Request/response, not a fire-once event: works correctly whether
    // Dart is asking for the first time (fresh boot) or re-asking after a
    // hot restart reattached to this same already-running worklet.
    // Whether the DHT is reachable right now -- the only signal a peer that
    // waits to be found has for "can anyone find me" (its swarm state stays
    // DISCOVERING either way). `online` flips on HyperDHT's own network
    // checks; `firewalled` says whether peers can dial it directly.
    case Method.DHT_STATUS: {
      return { online: swarm.dht.online === true, firewalled: swarm.dht.firewalled === true }
    }
    // The key peers see for this device. swarm.keyPair, NOT
    // swarm.dht.defaultKeyPair: a relay setting replaces the latter with the
    // relay member key. Public half only.
    case Method.SWARM_PUBLIC_KEY: {
      return { publicKey: swarm.keyPair.publicKey.toString('hex') }
    }
    // The owner relay (see setRelay): p.key is the 12-digit relay key, or null
    // to stop relaying. Replies {relayPublicKey} -- never the key itself.
    case Method.RELAY_SET: {
      return setRelay(p ? p.key : null)
    }
    // Relay by public key + member seed; see setRelayKeys.
    case Method.RELAY_SET_KEYS: {
      return setRelayKeys(p)
    }
    case Method.ATTACH_INFO: {
      return {
        [HandshakeField.NONCE]: SESSION_NONCE,
        [HandshakeField.BUNDLE_VERSION]: BUNDLE_VERSION
      }
    }
    // Dynamic, Dart-driven join (E4.4) -- idempotent: joining an
    // already-joined topic again is a no-op ack, not a second
    // swarm.join()/DISCOVERING notice.
    //
    // flutter_pear-doi hardware finding: a real Dart hot restart destroys
    // the Dart isolate (and the PearSwarm object with it) while this
    // worklet -- and its `topics` entry, including any already-connected
    // peers -- survives untouched (the whole point of the E6.3 reattach
    // guarantee). The fresh PearSwarm created by the new isolate's
    // pear.join() call hits this SAME idempotent branch, but the
    // one-time swarm.on('connection', ...) handler that emits
    // SWARM_CONNECTION/sendState(CONNECTED) already fired -- for the OLD,
    // now-gone session -- and never fires again for a connection that's
    // already established. Without a replay, the new PearSwarm sits on its
    // optimistic default `discovering` state until joinTimeout gives up on
    // a connection that was never actually lost. This also fixes the
    // same-Dart-isolate double-join case (joining an already-connected
    // topic a second time without leaving first) the exact same way.
    case Method.SWARM_JOIN: {
      const existing = topics.get(p.topic)
      if (!existing) {
        topics.set(p.topic, { connectedPeers: new Set(), everConnected: false, acceptUnannounced: p.acceptUnannounced === true })
        // `server: false` (PearSwarm.join's announce: false) joins without announcing: a peer that
        // only ever dials -- a phone app reaching an always-on device -- would otherwise publish its
        // own address on the topic every session, and the record outlives the session, costing
        // every later dialer a connection attempt that can only fail (found by BladeWatch: several
        // ended sessions left dead announcers beside the one live device). Such a dialer is only
        // usable by a peer that joined with `acceptUnannounced` -- see tagInboundConnection.
        // Absent means announce, so callers that predate the flag are unchanged. A repeat join of
        // an already-joined topic keeps its first mode (the branches below never re-join).
        swarm.join(Buffer.from(p.topic, 'hex'), { server: p.server !== false, client: true })
        sendState(p.topic, SwarmState.DISCOVERING)
        tagUntaggedConnections()
      } else if (existing.connectedPeers.size > 0) {
        for (const peer of existing.connectedPeers) {
          send({ ev: EventName.SWARM_CONNECTION, p: { topic: p.topic, peer, relayed: isRelayed(connections.get(peer)) } })
        }
        sendState(p.topic, SwarmState.CONNECTED)
      } else if (existing.everConnected) {
        // Was connected before, currently between peers (a real reconnect
        // gap) -- RECONNECTING, not the default DISCOVERING, matches
        // PearSwarmState.reconnecting's own documented contract ("has been
        // connected at least once").
        sendState(p.topic, SwarmState.RECONNECTING)
      } else {
        sendState(p.topic, SwarmState.DISCOVERING)
      }
      return { joined: p.topic }
    }
    // Awaited before acking (unlike SWARM_JOIN, which doesn't wait on
    // discovery either): swarm.leave() is genuinely async, and
    // PearSwarm.leave() (swarm.dart) awaits this call before tearing down
    // its own Dart-side state, so the ack should mean "actually left", not
    // just "request accepted".
    case Method.SWARM_LEAVE: {
      if (topics.has(p.topic)) {
        topics.delete(p.topic)
        await swarm.leave(Buffer.from(p.topic, 'hex'))
      }
      return { left: p.topic }
    }
    // End one connection. Goes through the normal close path: the 'close' handler in
    // swarm.on('connection') sends CONNECTION_CLOSE and cleans up. Idempotent: no open
    // connection is not an error. Hyperswarm may redial; PEER_REFUSE prevents that.
    case Method.CONNECTION_DESTROY: {
      const conn = connections.get(p.peer)
      if (conn) conn.destroy()
      return null
    }
    // Refuse (or accept again) a peer: closes any open connection and keeps Hyperswarm from
    // dialing or accepting it. Hyperswarm bans a peer its firewall rejected, so accepting
    // again has to lift that ban too.
    case Method.PEER_REFUSE: {
      const info = swarm.peers.get(p.peer)
      if (p.refused === true) {
        refusedPeers.add(p.peer)
        if (info) info.ban(true)
        const conn = connections.get(p.peer)
        if (conn) conn.destroy()
      } else {
        refusedPeers.delete(p.peer)
        if (info) info.ban(false)
      }
      return null
    }
    // One unreliable, unordered datagram (see MAX_DATAGRAM_BYTES). Sent with conn.trySend: no
    // retry, no ordering, no delivery report; resolving only means the worklet took it.
    case Method.CONNECTION_SEND: {
      const conn = connections.get(p.peer)
      if (!conn) {
        const err = new Error('unknown peer: ' + p.peer)
        err.code = ErrorCode.UNKNOWN_PEER
        throw err
      }
      const buffer = Buffer.from(p.data, 'base64')
      if (buffer.byteLength > MAX_DATAGRAM_BYTES) {
        const err = new Error('datagram is ' + buffer.byteLength + ' bytes, the limit is ' + MAX_DATAGRAM_BYTES)
        err.code = ErrorCode.DATAGRAM_TOO_LARGE
        throw err
      }
      conn.trySend(buffer)
      return null
    }
    case Method.CONNECTION_WRITE: {
      // Sent over the shared Protomux channel (see connectionChannels' doc
      // above), not conn.write() directly -- required for this connection
      // to coexist with BlindPairing (E5.6).
      const message = connectionChannels.get(p.peer)
      if (!message) {
        const err = new Error('unknown peer: ' + p.peer)
        err.code = ErrorCode.UNKNOWN_PEER
        throw err
      }
      message.send(Buffer.from(p.data, 'base64'))
      return null
    }
    // File-path bulk seam (E4.4, codex #4 LOCKED) -- see Method.BULK_WRITE_FILE's
    // doc in schema.dart. The whole payload arrives in one request (no
    // in-channel chunking); this just relocates it from an RPC response
    // (which would inflate through JSON/base64 on every future access) to a
    // file the caller can read directly by path.
    case Method.BULK_WRITE_FILE: {
      const bytes = Buffer.from(p.data, 'base64')
      const filePath = path.join(BULK_STORAGE_DIR, crypto.randomBytes(16).toString('hex'))
      try {
        await fs.mkdir(BULK_STORAGE_DIR, { recursive: true })
        await fs.writeFile(filePath, bytes)
      } catch (writeErr) {
        const err = new Error('failed to write bulk payload: ' + String(writeErr))
        err.code = ErrorCode.STORAGE_UNAVAILABLE
        throw err
      }
      return { path: filePath }
    }
    // E5.2 -- Corestore/Hypercore wrapper. See schema.dart's PearMethod
    // doc comments for the full contract of each of these. Every case body
    // runs through withStorageErrors so a genuine Corestore/Hypercore I/O
    // failure (as opposed to one of THIS handler's own coded throws below,
    // which withStorageErrors leaves alone -- see its doc) reaches Dart as
    // the documented PearStorageException, per schema.dart's
    // storageUnavailable doc comment.
    case Method.STORE_GET: {
      return withStorageErrors(async () => {
        if ((p.key == null) === (p.name == null)) {
          const err = new Error('store.get needs exactly one of name/key')
          err.code = ErrorCode.STORAGE_UNAVAILABLE
          throw err
        }
        const core = p.key ? store.get(Buffer.from(p.key, 'hex')) : store.get({ name: p.name })
        await core.ready()
        const keyHex = core.key.toString('hex')
        // Re-register on EVERY reopen of a previously-closed key, not just
        // the first-ever open: store.get() always returns a fresh session
        // object, but `cores` (unlike `closedCores`) is never pruned on
        // close, so `cores.has(keyHex)` alone can't tell a genuinely new
        // key apart from a stale closed session's key still sitting in the
        // map -- checking closedCores too is what lets a reopen replace
        // that stale session instead of silently keeping it (and its
        // permanently-closed status) forever.
        let registered = core
        if (!cores.has(keyHex) || closedCores.has(keyHex)) {
          cores.set(keyHex, core)
          closedCores.delete(keyHex)
          core.on('append', () => {
            send({ ev: EventName.CORE_UPDATE, p: { key: keyHex, length: core.length } })
          })
        } else {
          // Redundant reopen of an already-registered, still-open core:
          // store.get() above always hands back a FRESH session regardless
          // of whether keyHex is already tracked, and this one is never
          // wrapped into `cores` -- close it instead of leaking a Hypercore
          // session per redundant get() call (flutter_pear-0md).
          registered = cores.get(keyHex)
          await core.close()
        }
        return { key: keyHex, length: registered.length }
      })
    }
    case Method.CORE_APPEND: {
      return withStorageErrors(async () => {
        const core = getOpenCoreOrThrow(p.key)
        await core.append(p.data.map((b) => Buffer.from(b, 'base64')))
        return { length: core.length }
      })
    }
    case Method.CORE_GET: {
      return withStorageErrors(async () => {
        const core = getOpenCoreOrThrow(p.key)
        if (p.index < 0 || p.index >= core.length) {
          const err = new Error('index out of range: ' + p.index)
          err.code = ErrorCode.INDEX_OUT_OF_RANGE
          throw err
        }
        const block = await core.get(p.index)
        return { data: block.toString('base64') }
      })
    }
    case Method.CORE_REPLICATE: {
      return withStorageErrors(async () => {
        const core = getOpenCoreOrThrow(p.key)
        replicateOverPeer(core, p.peer)
        return null
      })
    }
    case Method.CORE_CLOSE: {
      return withStorageErrors(async () => {
        const core = getCoreOrThrow(p.key)
        if (!closedCores.has(p.key)) {
          // Marked closed BEFORE the await so a request arriving after this
          // point gets a clean CORE_CLOSED immediately. A request already
          // past getOpenCoreOrThrow's check when close() itself starts
          // running is a narrower, accepted race: it still fails, just as
          // an uncoded error that withStorageErrors maps to
          // STORAGE_UNAVAILABLE rather than the more precise CORE_CLOSED --
          // deemed acceptable for this wrapper's first substrate ticket
          // rather than adding per-core operation locking to close it
          // completely.
          closedCores.add(p.key)
          await core.close()
        }
        return null
      })
    }
    // E5.3 -- Hyperbee KV wrapper. See schema.dart's PearMethod doc
    // comments for the full contract of each of these. Same
    // withStorageErrors + reopen-after-close handling as E5.2 above.
    case Method.BEE_OPEN: {
      return withStorageErrors(async () => {
        if ((p.key == null) === (p.name == null)) {
          const err = new Error('bee.open needs exactly one of name/key')
          err.code = ErrorCode.STORAGE_UNAVAILABLE
          throw err
        }
        const core = p.key ? store.get(Buffer.from(p.key, 'hex')) : store.get({ name: p.name })
        await core.ready()
        const keyHex = core.key.toString('hex')
        if (!bees.has(keyHex) || closedBees.has(keyHex)) {
          const bee = new Hyperbee(core, { keyEncoding: 'binary', valueEncoding: 'binary' })
          await bee.ready()
          bees.set(keyHex, bee)
          closedBees.delete(keyHex)
        } else {
          // Redundant reopen of an already-registered, still-open bee:
          // `core` above is a fresh Hypercore session fetched just to learn
          // keyHex, never wrapped into a Hyperbee -- close it instead of
          // leaking a session per redundant open() call (flutter_pear-0md).
          await core.close()
        }
        return { key: keyHex }
      })
    }
    case Method.BEE_GET: {
      return withStorageErrors(async () => {
        const bee = getOpenBeeOrThrow(p.bee)
        const node = await bee.get(Buffer.from(p.key, 'base64'))
        if (!node) return { found: false }
        return { found: true, value: node.value.toString('base64') }
      })
    }
    case Method.BEE_PUT: {
      return withStorageErrors(async () => {
        const bee = getOpenBeeOrThrow(p.bee)
        await bee.put(Buffer.from(p.key, 'base64'), Buffer.from(p.value, 'base64'))
        return null
      })
    }
    case Method.BEE_DEL: {
      return withStorageErrors(async () => {
        const bee = getOpenBeeOrThrow(p.bee)
        await bee.del(Buffer.from(p.key, 'base64'))
        return null
      })
    }
    case Method.BEE_REPLICATE: {
      return withStorageErrors(async () => {
        const bee = getOpenBeeOrThrow(p.bee)
        replicateOverPeer(bee.core, p.peer)
        return null
      })
    }
    case Method.BEE_RANGE: {
      return withStorageErrors(async () => {
        const bee = getOpenBeeOrThrow(p.bee)
        const entries = []
        for await (const node of bee.createReadStream(decodeRange(p))) {
          entries.push({ key: node.key.toString('base64'), value: node.value.toString('base64') })
        }
        return { entries }
      })
    }
    // Consumes the Watcher's own async-iterator protocol in a detached loop
    // (not awaited by this handler -- BEE_WATCH itself acks immediately,
    // same "subscribe now, events follow" shape as Method.SWARM_JOIN) and
    // forwards each change as a BEE_UPDATE event tagged with p.watch, so
    // Dart can demultiplex when a bee has more than one concurrent watch.
    case Method.BEE_WATCH: {
      return withStorageErrors(async () => {
        const bee = getOpenBeeOrThrow(p.bee)
        const watcher = bee.watch(decodeRange(p))
        beeWatchers.set(p.watch, { watcher, beeKeyHex: p.bee })
        ;(async () => {
          try {
            // eslint-disable-next-line no-unused-vars
            for await (const _ of watcher) {
              send({ ev: EventName.BEE_UPDATE, p: { bee: p.bee, watch: p.watch } })
            }
          } catch (_) {
            // Watcher closed (Method.BEE_UNWATCH/BEE_CLOSE) or the bee
            // itself errored -- either way nothing more to notify Dart
            // about; a genuine bee failure already surfaced via whatever
            // RPC call triggered it.
          }
        })()
        return null
      })
    }
    case Method.BEE_UNWATCH: {
      return withStorageErrors(async () => {
        const entry = beeWatchers.get(p.watch)
        if (entry) {
          // Scoped by bee, same as BEE_CLOSE's cleanup loop below -- a
          // watchId naming the wrong bee is a caller bug, not a silent
          // "sure, I'll close whatever this id happens to point at".
          if (entry.beeKeyHex !== p.bee) {
            const err = new Error('watch ' + p.watch + ' does not belong to bee ' + p.bee)
            err.code = ErrorCode.UNKNOWN_BEE
            throw err
          }
          beeWatchers.delete(p.watch)
          await entry.watcher.close()
        }
        return null
      })
    }
    case Method.BEE_CLOSE: {
      return withStorageErrors(async () => {
        const bee = getBeeOrThrow(p.bee)
        if (!closedBees.has(p.bee)) {
          closedBees.add(p.bee)
          // Closing a bee also stops every watch still open on it -- an
          // app that forgets to unwatch before closing shouldn't leak a
          // JS-side listener forever.
          for (const [watchId, entry] of beeWatchers) {
            if (entry.beeKeyHex === p.bee) {
              beeWatchers.delete(watchId)
              await entry.watcher.close()
            }
          }
          await bee.close()
        }
        return null
      })
    }
    // E5.5 -- Hyperdrive file wrapper. See schema.dart's PearMethod doc
    // comments for the full contract of each of these. LOCKED (E5.1 codex
    // #4, confirmed by BENCHMARK.md's numbers): every put/get below streams
    // straight between the local filesystem and the drive -- the RPC
    // envelope only ever carries path strings, never file bytes, so a
    // payload of any size never inflates through JSON/base64.
    case Method.DRIVE_OPEN: {
      return withStorageErrors(async () => {
        if ((p.key == null) === (p.name == null)) {
          const err = new Error('drive.open needs exactly one of name/key')
          err.code = ErrorCode.STORAGE_UNAVAILABLE
          throw err
        }
        // A name-derived drive's KEY is learned by first deriving ITS OWN
        // core by name (giving a writable session, same as
        // store.get/bee.open) -- Hyperdrive has no `name` option of its
        // own, only `key`. That scratch session's only job is handing back
        // .key; closed immediately after so it doesn't leak for the life
        // of the worklet (E5.5 review fix -- a name-derived Hyperdrive's
        // OWN internal corestore.get({key, ...}) call re-derives a fresh
        // session for the same underlying core once constructed below, so
        // closing this one first costs nothing).
        let driveKey
        if (p.key) {
          driveKey = Buffer.from(p.key, 'hex')
        } else {
          const nameCore = store.get({ name: p.name })
          await nameCore.ready()
          driveKey = nameCore.key
          await nameCore.close()
        }
        const keyHex = driveKey.toString('hex')
        // Constructing (and .ready()-ing) a Hyperdrive eagerly opens TWO
        // more sessions of its own (db + blobs) -- deferred until INSIDE
        // this guard, same as BEE_OPEN's Hyperbee construction, so a
        // redundant re-open of an already-registered drive never builds
        // and silently discards a second, fully-opened Hyperdrive (E5.5
        // review fix).
        if (!drives.has(keyHex) || closedDrives.has(keyHex)) {
          const drive = new Hyperdrive(store, driveKey)
          await drive.ready()
          drives.set(keyHex, drive)
          closedDrives.delete(keyHex)
        }
        return { key: keyHex }
      })
    }
    case Method.DRIVE_PUT: {
      return withStorageErrors(async () => {
        const drive = getOpenDriveOrThrow(p.drive)
        let total = null
        try { total = fs.statSync(p.localSourcePath).size } catch (_) {}
        await watchedTransfer(fs.createReadStream(p.localSourcePath), drive.createWriteStream(p.path), p, total)
        return null
      })
    }
    case Method.DRIVE_GET: {
      return withStorageErrors(async () => {
        const drive = getOpenDriveOrThrow(p.drive)
        // Narrower, accepted race (same class as CORE_CLOSE's above): if
        // p.path is deleted between this check and createReadStream()
        // below, the read fails with hyperdrive's own uncoded "blob does
        // not exist" error instead of the more precise FILE_NOT_FOUND --
        // withStorageErrors still stamps it STORAGE_UNAVAILABLE, so it's
        // never silent, just less exact than the simple (non-concurrent)
        // missing-file case this check exists for.
        if (!(await drive.exists(p.path))) {
          const err = new Error('file not found: ' + p.path)
          err.code = ErrorCode.FILE_NOT_FOUND
          throw err
        }
        let total = null
        try {
          const entry = await drive.entry(p.path)
          if (entry && entry.value && entry.value.blob) total = entry.value.blob.byteLength
        } catch (_) {}
        try {
          await watchedTransfer(drive.createReadStream(p.path), fs.createWriteStream(p.destinationPath), p, total)
        } catch (err) {
          // A failed get leaves no partial file behind.
          try { fs.unlinkSync(p.destinationPath) } catch (_) {}
          throw err
        }
        return null
      })
    }
    case Method.DRIVE_EXISTS: {
      return withStorageErrors(async () => {
        const drive = getOpenDriveOrThrow(p.drive)
        return { exists: await drive.exists(p.path) }
      })
    }
    case Method.DRIVE_DELETE: {
      return withStorageErrors(async () => {
        const drive = getOpenDriveOrThrow(p.drive)
        await drive.del(p.path)
        return null
      })
    }
    case Method.DRIVE_LIST: {
      return withStorageErrors(async () => {
        const drive = getOpenDriveOrThrow(p.drive)
        const paths = []
        for await (const entry of drive.list(p.folder || '/')) {
          paths.push(entry.key)
        }
        return { paths }
      })
    }
    case Method.DRIVE_REPLICATE: {
      return withStorageErrors(async () => {
        const drive = getOpenDriveOrThrow(p.drive)
        // A drive's file CONTENT lives in a separate Hyperblobs core from
        // its metadata (path -> blob reference) core -- both must
        // replicate, or file listings would sync with no bytes ever
        // following them. Chained through the same replicationStreams
        // entry as any other core/bee replicating with this peer (see
        // replicateOverPeer's doc).
        replicateOverPeer(drive.core, p.peer)
        const blobs = await drive.getBlobs()
        replicateOverPeer(blobs.core, p.peer)
        return null
      })
    }
    case Method.DRIVE_MIRROR_TO_DISK: {
      return withStorageErrors(async () => {
        const drive = getOpenDriveOrThrow(p.drive)
        const localDrive = new Localdrive(p.localDir)
        // Zip-slip hardening (plan decision 36, Eng2 finding 6): mirror-drive
        // propagates a remote peer's symlink entries verbatim, and
        // Localdrive.symlink() writes a RELATIVE linkname's target
        // uncontained (only an absolute-looking linkname gets resolved
        // against the drive root) -- a malicious peer publishes symlink /x
        // -> ../../.. then file /x/payload for an arbitrary write outside
        // p.localDir. Wrapping the mirror destination rather than patching
        // node_modules/localdrive: symlinks are never legitimately needed
        // for this drive-to-disk use case, so rejecting every symlink
        // entry outright (not attempting to validate individual targets)
        // closes the hole completely, plus a containment check on every
        // write-type key as defense in depth.
        let rejected = 0
        const guarded = guardMirrorDestination(localDrive, p.localDir, (key, reason) => {
          rejected++
          send({
            ev: EventName.DRIVE_MIRROR_WARNING,
            p: { drive: p.drive, path: key, reason }
          })
        })
        // mirror-drive (the Pear ecosystem's own tool for this) streams
        // and diffs -- only changed files actually copy, and nothing here
        // reimplements that copy logic by hand.
        const mirror = drive.mirror(guarded)
        await mirror.done()
        return {
          added: mirror.count.add,
          changed: mirror.count.change,
          removed: mirror.count.remove,
          rejected
        }
      })
    }
    case Method.DRIVE_CLOSE: {
      return withStorageErrors(async () => {
        const drive = getDriveOrThrow(p.drive)
        if (!closedDrives.has(p.drive)) {
          closedDrives.add(p.drive)
          await drive.close()
        }
        return null
      })
    }
    // E5.6 -- blind-pairing wrapper. See schema.dart's PearMethod doc
    // comments for the full contract of each of these. `key` in
    // CONFIRM_CANDIDATE/ACCEPT_INVITE's response is fixed at exactly 32
    // bytes by blind-pairing-core's own wire format (ResponsePayload
    // encodes it as a mandatory fixed32) -- not a limitation this wrapper
    // adds, which is why PearPairingCandidate.confirm takes a PearKey
    // rather than arbitrary bytes.
    //
    // WORKAROUND for a real upstream bug in blind-pairing-core@2.10.1
    // (flutter_pear-qfz -- confirmed via an isolated repro against a local
    // DHT testnet, independent of this file, and by intercepting sodium's
    // own crypto_sign_verify_detached to prove the signature itself is
    // valid): its compact-encoding round trip (`optionalBuffer`) decodes a
    // ZERO-LENGTH buffer back as `null`, and `verifyReceipt` returns that
    // decoded userData as its SUCCESS value -- so when a candidate's
    // userData is empty, `verifyReceipt` returns `null`, and its caller
    // (`openAuth`) misreads that success-with-a-falsy-value as failure via
    // `if (!verifyReceipt(...))`, throwing 'Invalid reply'. Net effect:
    // blind-pairing-core cannot complete ANY pairing whose candidate
    // passes empty userData -- the common case, since most callers have no
    // app data to attach. Fixed here, not in node_modules: never let a
    // truly zero-length buffer reach blind-pairing's userData field.
    // [encodeOptionalBufferSafe]/[decodeOptionalBufferSafe] prefix a 1-byte
    // flag this wrapper controls (opaque to blind-pairing-core, invisible
    // outside this file) so the buffer it actually sees is never empty;
    // the flag is a separate leading byte, never mixed into real content,
    // so even a genuine single zero-byte userData round-trips correctly.
    case Method.PAIRING_CREATE_INVITE: {
      return withPairingErrors(async () => {
        // The invite's own "resource key" only exists to derive a unique
        // discovery channel -- this wrapper has no data structure to tie
        // an invite to (unlike the README's Autobase example), so a fresh
        // random key per invite is all that's needed.
        //
        // resourceKey/seed are kept (see the invites.set(...) call below)
        // for a SECOND reason, not just discovery: blind-pairing-core's own
        // MemberRequest.confirm({key}) REQUIRES crypto.discoveryKey(key) to
        // equal this invite's discoveryKey -- confirmed empirically
        // (flutter_pear-qfz's follow-up investigation) by isolated repro:
        // confirming with an unrelated key silently never resolves the
        // candidate's acceptInvite (it just times out, no thrown error at
        // all) as blind-pairing-core's own _openResponse rejects it. But
        // PearPairingCandidate.confirm's OWN documented contract (and what
        // flutter_pear_test's fake actually implements -- confirmed by
        // reading it, since fake vs schema disagreements are resolved in
        // the fake/schema's favor, never the real worklet's) is that the
        // APP dev picks an arbitrary key to share next (e.g. a fresh swarm
        // topic), with NO relationship to this invite's own internal
        // resourceKey. Reconciled below: PAIRING_CONFIRM_CANDIDATE always
        // confirms blind-pairing-core's required `key` with resourceKey
        // (satisfying its internal check), and carries the app's actual
        // chosen key in the `additional` field instead (signed with the
        // invite's own seed-derived keypair, verified by blind-pairing-core
        // itself on the candidate's side) -- PAIRING_ACCEPT_INVITE then
        // returns THAT signed-and-verified app key, not resourceKey, to the
        // Dart side. The wire contract (PAIRING_CONFIRM_CANDIDATE takes
        // {key}, PAIRING_ACCEPT_INVITE returns {key}) is unchanged either
        // way -- only this file's own use of blind-pairing-core's plumbing
        // underneath it.
        const resourceKey = crypto.randomBytes(32)
        const { invite, id, publicKey, discoveryKey, seed } = BlindPairing.createInvite(resourceKey, {
          expires: p.expiresAt || 0
        })
        const inviteIdHex = id.toString('hex')
        const candidates = new Map()
        const member = pairing.addMember({
          discoveryKey,
          onadd: (request) => {
            // onadd's returned promise is awaited internally by
            // blind-pairing before it moves on -- resolving it is exactly
            // what "wait for Method.PAIRING_CONFIRM_CANDIDATE" means here.
            return new Promise((resolve) => {
              try {
                request.open(publicKey)
              } catch (err) {
                // A malformed/tampered pairing request -- request.open()
                // throws synchronously on a decrypt/signature-verify
                // failure (blind-pairing-core's openAuth). Left uncaught,
                // this propagates through blind-pairing's own
                // Member._addRequest into Protomux's per-message rejection
                // handling, which destroys the WHOLE peer connection, not
                // just this one bad candidate (E5.6 review fix). Dropping
                // the request here (no candidate event, nothing further to
                // confirm) rejects just this one candidate instead.
                diagnostic('pairing request rejected', { error: String(err) })
                resolve()
                return
              }
              const candidateId = crypto.randomBytes(16).toString('hex')
              candidates.set(candidateId, { request, resolve })
              send({
                ev: EventName.PAIRING_CANDIDATE,
                p: {
                  inviteId: inviteIdHex,
                  candidateId,
                  userData: decodeOptionalBufferSafe(request.userData).toString('base64')
                }
              })
            })
          }
        })
        await member.ready()
        await member.flushed()
        invites.set(inviteIdHex, { member, candidates, resourceKey, seed })
        return { invite: invite.toString('base64'), inviteId: inviteIdHex }
      })
    }
    case Method.PAIRING_CONFIRM_CANDIDATE: {
      return withPairingErrors(async () => {
        const inviteEntry = getInviteOrThrow(p.inviteId)
        const candidateEntry = inviteEntry.candidates.get(p.candidateId)
        if (!candidateEntry) {
          const err = new Error('unknown candidate: ' + p.candidateId)
          err.code = ErrorCode.UNKNOWN_CANDIDATE
          throw err
        }
        // See PAIRING_CREATE_INVITE's own comment for why the app's actual
        // key travels as `additional` (signed with the invite's own
        // seed-derived keypair) rather than as blind-pairing-core's
        // required `key` field -- resourceKey goes there instead, purely to
        // satisfy blind-pairing-core's internal discoveryKey check.
        //
        // `additional.data` crosses the SAME buggy optionalBuffer encoding
        // userData does (see encodeOptionalBufferSafe's own comment) --
        // wrapped here too. A 32-byte PearKey is never actually empty in
        // normal use, but nothing here should rely on the Dart-side
        // assert-only length check (stripped in release builds) as the
        // only thing standing between a malformed key and a confusing
        // PAIRING_TIMEOUT instead of a clean rejection.
        //
        // confirm() first, delete only once it succeeds (E5.6 review fix):
        // confirm() can throw synchronously. Deleting beforehand meant a
        // failed confirm permanently discarded the candidate -- a retry
        // with a corrected key got UNKNOWN_CANDIDATE instead of succeeding,
        // and the candidate's own onadd promise was left resolved-never,
        // leaking a pending request inside blind-pairing's Member.
        const appKey = encodeOptionalBufferSafe(Buffer.from(p.key, 'base64'))
        const inviteKeyPair = crypto.keyPair(inviteEntry.seed)
        candidateEntry.request.confirm({
          key: inviteEntry.resourceKey,
          additional: { data: appKey, signature: crypto.sign(appKey, inviteKeyPair.secretKey) }
        })
        inviteEntry.candidates.delete(p.candidateId)
        candidateEntry.resolve()
        return null
      })
    }
    case Method.PAIRING_REVOKE: {
      return withPairingErrors(async () => {
        const inviteEntry = invites.get(p.inviteId)
        if (inviteEntry) {
          invites.delete(p.inviteId)
          // Unblock any candidate still awaiting confirmation BEFORE
          // closing the member (E5.6 review fix): blind-pairing's own
          // Member._addRequest awaits each candidate's onadd() promise
          // before its internal poll loop can terminate, so
          // member.close() below would otherwise hang forever on an
          // invite with an announced-but-not-yet-confirmed candidate.
          // Resolving without calling request.confirm() leaves that
          // candidate's own acceptInvite() unconfirmed -- it still times
          // out via its own bound, same as any other revoked invite.
          for (const candidateEntry of inviteEntry.candidates.values()) {
            candidateEntry.resolve()
          }
          inviteEntry.candidates.clear()
          await inviteEntry.member.close()
        }
        return null
      })
    }
    case Method.PAIRING_ACCEPT_INVITE: {
      return withPairingErrors(async () => {
        const inviteBytes = Buffer.from(p.invite, 'base64')
        let decoded
        try {
          decoded = BlindPairing.decodeInvite(inviteBytes)
        } catch (decodeErr) {
          const err = new Error('invalid invite: ' + String(decodeErr))
          err.code = ErrorCode.INVALID_INVITE
          throw err
        }
        // Enforced here, not by blind-pairing itself -- confirmed by
        // reading blind-pairing-core's source: `expires` is encoded into
        // the invite bytes verbatim but never checked by the library's
        // own pairing flow.
        if (decoded.expires && Date.now() > decoded.expires) {
          const err = new Error('invite expired')
          err.code = ErrorCode.INVITE_EXPIRED
          throw err
        }
        const realUserData = p.userData ? Buffer.from(p.userData, 'base64') : Buffer.alloc(0)
        const candidate = pairing.addCandidate({ invite: inviteBytes, userData: encodeOptionalBufferSafe(realUserData) })
        await candidate.ready()
        // candidate.pairing never resolves on its own if nobody ever
        // confirms (blind-pairing's own polling loop has no built-in
        // bound) -- this is also what makes a revoked invite "block
        // accept" rather than erroring immediately: revoking just means
        // nothing is left to confirm, so this bound is what eventually
        // surfaces that as a clean, typed failure instead of a silent
        // hang.
        // `!= null`, not `||` (E5.6 review fix): an explicit timeoutMs of 0
        // (fail-fast) is falsy in JS, so `||` silently substituted the
        // 30s default for it instead of honoring "return immediately".
        const timeoutMs = p.timeoutMs != null ? p.timeoutMs : 30000
        let timedOut = false
        const timeout = new Promise((resolve) => {
          setTimeout(() => {
            timedOut = true
            resolve(null)
          }, timeoutMs)
        })
        const paired = await Promise.race([candidate.pairing, timeout])
        if (timedOut || !paired) {
          await candidate.close()
          const err = new Error('pairing timed out')
          err.code = ErrorCode.PAIRING_TIMEOUT
          throw err
        }
        // paired.key is blind-pairing-core's own internal resourceKey (see
        // PAIRING_CREATE_INVITE's comment) -- meaningless to the app.
        // paired.data is the inviter's ACTUAL confirmed key, carried via
        // `additional` and already signature-verified by blind-pairing-core
        // itself before candidate.pairing ever resolves; unwrap the same
        // optionalBuffer-safety flag PAIRING_CONFIRM_CANDIDATE prefixed it
        // with.
        return { key: decodeOptionalBufferSafe(paired.data).toString('base64') }
      })
    }
    // E5.8 -- Autobase wrapper. See schema.dart's PearMethod doc comments
    // for the full contract of each of these. Uses withStorageErrors, not
    // its own wrapper, unlike E5.6 pairing -- every explicit E5.8 error
    // code is .storage category, matching every other data-structure
    // wrapper (base is a corestore-backed structure, unlike pairing's
    // handshake protocol).
    case Method.BASE_OPEN: {
      return withStorageErrors(async () => {
        if ((p.key == null) === (p.name == null)) {
          const err = new Error('base.open needs exactly one of name/key')
          err.code = ErrorCode.STORAGE_UNAVAILABLE
          throw err
        }
        const recipe = RECIPES[p.recipe]
        if (!recipe) {
          const err = new Error('unknown recipe: ' + p.recipe)
          err.code = ErrorCode.UNKNOWN_RECIPE
          throw err
        }
        // Autobase always derives its own local writer core as
        // store.get({name: 'local'}) INTERNALLY (confirmed against the
        // real package) -- so every base needs its OWN namespaced session
        // of `store`, or two different bases (by name or by key) would
        // silently collide on the identical writer core. Namespaced by
        // the name/key itself so the SAME name/key always resolves to the
        // SAME namespace (deterministic reopen, matching every other
        // wrapper's convention).
        const namespaceSeed = p.key || p.name
        let keyHex
        if (p.key) {
          keyHex = p.key
        } else {
          // A cheap scratch read of the SAME core Autobase would derive
          // internally, just to learn its key before deciding whether a
          // redundant reopen needs a fresh Autobase at all (E5.2/E5.5's
          // session-leak lesson applied proactively -- see DRIVE_OPEN's
          // own comment for the precedent this mirrors).
          const scratch = store.namespace(namespaceSeed).get({ name: 'local' })
          await scratch.ready()
          keyHex = scratch.key.toString('hex')
          await scratch.close()
        }
        if (!bases.has(keyHex) || closedBases.has(keyHex)) {
          const base = new Autobase(store.namespace(namespaceSeed), p.key ? Buffer.from(p.key, 'hex') : null, {
            open: recipe.open,
            apply: recipe.apply,
            valueEncoding: 'json'
          })
          await base.ready()
          // Autobase's own default for an apply()-time error with no
          // 'error' listener is crashSoon() -- kill the WHOLE worklet
          // process (confirmed against node_modules/autobase/index.js's
          // _onError: with zero 'error' listeners it calls crashSoon(err)
          // instead of this.close()+emit('error', err)). That's the right
          // call for a MALFORMED_OP (see autobase-recipes.js's doc), but
          // wrong for a genuine operational constraint local to just THIS
          // base (e.g. removeWriter refusing to remove the last indexer,
          // see handleWriterOp's comment) -- registering a listener here
          // makes _onError just close this one base instead, so every
          // other open core/bee/drive/base in this worklet generation
          // survives.
          base.on('error', () => {
            closedBases.add(keyHex)
            for (const [watchId, entry] of baseWatchers) {
              if (entry.baseKeyHex === keyHex) {
                baseWatchers.delete(watchId)
                entry.unlisten()
              }
            }
          })
          bases.set(keyHex, { base, recipe, appendQueue: Promise.resolve() })
          closedBases.delete(keyHex)
        }
        // writerKey: this worklet generation's OWN local writer identity
        // for this base -- the caller shares it (out of band, e.g. via
        // PearPairing) with whichever peer they want to admit via a
        // BASE_APPEND addWriter op.
        return { key: keyHex, writerKey: bases.get(keyHex).base.local.key.toString('hex') }
      })
    }
    case Method.BASE_REPLICATE: {
      return withStorageErrors(async () => {
        const { base } = getOpenBaseOrThrow(p.base)
        // base.replicate(streamOrConn) matches Hypercore/Corestore's own
        // replicate() signature exactly (confirmed against autobase's
        // source: it just delegates to this.store.replicate(...)), so the
        // same chained-stream helper every other E5.x wrapper shares works
        // here unchanged.
        replicateOverPeer(base, p.peer)
        return null
      })
    }
    case Method.BASE_APPEND: {
      return withStorageErrors(async () => {
        const entry = getOpenBaseOrThrow(p.base)
        // Serializes concurrent appends on the SAME base: crdtMap's
        // normalizeAppend below does a genuine async read of the current
        // view to auto-fill a del's `removes`, and Autobase's own append()
        // has multiple await points before a node is actually linearized
        // into the view -- with no per-base ordering, an overlapping
        // put-then-del on the same key could have the del's read run
        // before the put it's meant to observe is applied, silently
        // dropping nothing instead of the intended value. Chaining every
        // append off the base's own queue (which never rejects, so a
        // failed append doesn't wedge the ones behind it) makes BASE_APPEND
        // calls on one base strictly FIFO regardless of arrival order.
        const task = entry.appendQueue.catch(() => {}).then(async () => {
          const { base, recipe } = entry
          const value = recipe.normalizeAppend ? await recipe.normalizeAppend(base.view, p.value) : p.value
          // Validate BEFORE ever appending (see autobase-recipes.js's top
          // doc comment for why this must happen here, not just inside
          // apply()): apply() only SKIPS a MALFORMED_OP node so one writer's
          // shape bug can never brick the base, but that means a caller
          // who never validates gets no signal at all that their op was
          // silently dropped. Mirrors handleWriterOp's own dispatch order
          // (addWriter/removeWriter first, else the recipe's own op shape).
          if (value && typeof value === 'object' && value.addWriter != null) {
            validateAddWriter(value)
          } else if (value && typeof value === 'object' && value.removeWriter != null) {
            validateRemoveWriter(value)
          } else {
            recipe.validate(value)
          }
          await base.append(value)
          return null
        })
        entry.appendQueue = task.catch(() => {})
        return task
      })
    }
    case Method.BASE_GET: {
      return withStorageErrors(async () => {
        const { base, recipe } = getOpenBaseOrThrow(p.base)
        if (!recipe.get) {
          const err = new Error('base.get is not supported by the ' + p.base + ' recipe')
          err.code = ErrorCode.STORAGE_UNAVAILABLE
          throw err
        }
        return recipe.get(base.view, p.key)
      })
    }
    case Method.BASE_RANGE: {
      return withStorageErrors(async () => {
        const { base, recipe } = getOpenBaseOrThrow(p.base)
        if (recipe !== RECIPES.orderedLog) {
          const err = new Error('base.range is only supported by the orderedLog recipe')
          err.code = ErrorCode.STORAGE_UNAVAILABLE
          throw err
        }
        const start = p.start || 0
        const end = p.end != null ? p.end : base.view.length
        const entries = []
        for (let i = start; i < end; i++) {
          entries.push((await base.view.get(i)).toString('base64'))
        }
        return { entries }
      })
    }
    case Method.BASE_WATCH: {
      return withStorageErrors(async () => {
        const { base, recipe } = getOpenBaseOrThrow(p.base)
        const cores = recipe.viewCores(base.view)
        const onAppend = () => {
          send({ ev: EventName.BASE_UPDATE, p: { base: p.base, watch: p.watch } })
        }
        for (const core of cores) core.on('append', onAppend)
        baseWatchers.set(p.watch, {
          unlisten: () => { for (const core of cores) core.off('append', onAppend) },
          baseKeyHex: p.base
        })
        return null
      })
    }
    case Method.BASE_UNWATCH: {
      return withStorageErrors(async () => {
        const entry = baseWatchers.get(p.watch)
        if (entry) {
          // Scoped by base, same as BASE_CLOSE's cleanup loop below -- a
          // watchId naming the wrong base is a caller bug, not a silent
          // "sure, I'll unwatch whatever this id happens to point at".
          if (entry.baseKeyHex !== p.base) {
            const err = new Error('watch ' + p.watch + ' does not belong to base ' + p.base)
            err.code = ErrorCode.UNKNOWN_BASE
            throw err
          }
          baseWatchers.delete(p.watch)
          entry.unlisten()
        }
        return null
      })
    }
    case Method.BASE_CLOSE: {
      return withStorageErrors(async () => {
        const { base } = getBaseOrThrow(p.base)
        if (!closedBases.has(p.base)) {
          closedBases.add(p.base)
          // Closing a base also stops every watch still open on it -- same
          // as BEE_CLOSE/DRIVE_CLOSE's precedent.
          for (const [watchId, entry] of baseWatchers) {
            if (entry.baseKeyHex === p.base) {
              baseWatchers.delete(watchId)
              entry.unlisten()
            }
          }
          await base.close()
        }
        return null
      })
    }
    // Lets the E1 gate prove the JS error path end-to-end: message/code/stack
    // travel through the `err` envelope above into a typed PearException in
    // Dart (see flutter_pear/lib/src/exceptions.dart + rpc.dart).
    case Method.DEBUG_FORCE_ERROR: {
      const err = new Error((p && p.message) || 'forced error for E1 gate test')
      err.code = ErrorCode.FORCED_ERROR
      throw err
    }
    // E2.6 validation hook: throwing HERE would just become a normal err
    // response (this whole handler runs inside a Promise chain that
    // catches it) -- setTimeout escapes that chain entirely, so it reaches
    // Bare's uncaughtException handling for real, exercising the actual
    // crash-report path this ticket exists to prove.
    case Method.DEBUG_FORCE_CRASH: {
      setTimeout(() => {
        throw new Error((p && p.message) || 'forced crash for E2.6 validation')
      }, 0)
      return null
    }
    // E5.1 -- the platform-channel throughput benchmark's in-channel leg:
    // a raw round trip with no JS-side work (no base64 re-decode/re-encode
    // beyond what the RPC envelope itself already does) to attribute
    // latency to besides the transport.
    case Method.DEBUG_ECHO: {
      return { data: p.data }
    }
    default: {
      const err = new Error('unknown method: ' + m)
      err.code = ErrorCode.UNKNOWN_METHOD
      throw err
    }
  }
}
