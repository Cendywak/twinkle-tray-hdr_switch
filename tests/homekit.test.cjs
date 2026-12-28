const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { EventEmitter } = require('node:events')
const { controller, accessoryIdentity } = require('../src/homekit/service')
const { findLicense } = require('../resources/build-homekit')

const target = 'DISPLAY#MODEL#A'
const device = id => ({id, type: 'ddcci', name: 'Display', hwid: ['DISPLAY', 'MODEL', id]})

const flush = () => new Promise(resolve => setImmediate(resolve))

function fixture(t, controls = {}) {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 1000 })
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-homekit-'))
  const state = {
    displays: { a: device('A'), b: device('B') },
    settings: { sleepAction: 'ps', names: { A: 'Desk' } },
    ready: true, off: [], sleep: [], loads: 0, sleepOK: true, startOK: true,
    running: false, starting: false, polls: 0
  }
  let pending = 0
  const native = {
    start(dir) {
      fs.mkdirSync(dir, {recursive: true})
      if (!state.startOK) return false
      return state.running = true
    },
    status() {
      state.polls++
      return {state: state.running ? (state.starting ? 'starting' : 'ready') : 'off'}
    },
    next() {
      if (!state.running) return -1
      const event = pending
      pending = 0
      return event
    },
    stop() { state.running = false }
  }
  const make = () => controller({
    directory,
    monitors: () => state.displays,
    settings: () => state.settings,
    available: () => state.ready,
    off: (...args) => { state.off.push(args); return true },
    sleep: (...args) => { state.sleep.push(args); return state.sleepOK },
    translate: key => key,
    loadNative: () => { state.loads++; return native },
    ...controls
  })
  const service = make()
  const press = async (remaining = 3000) => {
    pending = remaining
    t.mock.timers.tick(300)
    await flush()
  }
  t.after(async () => {
    await service.stop()
    fs.rmSync(directory, {recursive: true, force: true})
  })
  return { directory, state, make, service, press }
}

test('first launch is local only, invalid preferences do not load the accessory', async t => {
  const { service, state, directory } = fixture(t)
  service.restore()
  assert.equal(service.status().state, 'off')
  for (const power of [1, 6, '5', undefined]) {
    await assert.rejects(service.apply('enable', {target, power}))
  }
  await assert.rejects(service.apply('enable', {target: 'unknown', power: 4}))
  fs.writeFileSync(path.join(directory, 'config.json'), JSON.stringify({enabled: true, target, power: 1}))
  service.restore()
  assert.equal(service.status().state, 'error')
  assert.equal(state.loads, 0)
})

test('reordering displays cannot redirect a press or turn a display back on', async t => {
  const { service, state, press } = fixture(t)
  assert.match(service.status().choices[0].name, /Desk/)
  await service.apply('enable', {target, power: 5})
  state.displays = {b: device('B'), a: device('A')}
  await press()
  assert.equal(state.off.length, 1)
  assert.deepEqual(state.off[0].slice(0, 3), [target, false, 5])
  assert.equal(state.off[0][3](), true)
  delete state.displays.a
  await press()
  assert.equal(state.off[0][3](), false)
  assert.equal(state.off.length, 1)
  assert.equal(state.sleep.length, 0)
  assert.equal(service.status().last.failed, true)
})

test('respect blocked DDC devices, monitor worker readiness and expiry', async t => {
  const { service, state, press } = fixture(t)
  await service.apply('enable', {target, power: 4})
  state.settings.disableDDCDisplays = { '#A': true }
  await press()
  assert.equal(state.off.length, 0)
  state.settings.disableDDCDisplays = {}
  state.ready = false
  await press()
  assert.equal(state.off.length, 0)
  state.ready = true
  await press()
  assert.deepEqual(state.off[0].slice(0, 3), [target, false, 4])
  const valid = state.off[0][3]
  assert.equal(valid(), true)
  t.mock.timers.tick(3100)
  assert.equal(valid(), false)
})

test('disable cancels pending commands and preserves pairings, reset removes only pairings', async t => {
  const { directory, service, state, press, make } = fixture(t)
  await service.apply('enable', {target, power: 4})
  await press()
  const valid = state.off[0][3]
  const sentinel = path.join(directory, 'pairings', 'test')
  fs.writeFileSync(sentinel, 'test')
  await service.apply('disable')
  assert.equal(valid(), false)
  assert.equal(fs.existsSync(sentinel), true)
  const restored = make()
  restored.restore()
  assert.equal(restored.active(), false)
  await restored.apply('enable', {target, power: 4})
  assert.equal(valid(), false)
  await restored.stop()
  service.restore()
  assert.equal(service.active(), true)
  assert.equal(service.status().prefs.target, target)
  await service.apply('forget')
  assert.equal(fs.existsSync(sentinel), false)
  assert.equal(service.status().prefs.enabled, false)
  assert.equal(fs.existsSync(path.join(directory, 'config.json')), true)
})

test('all displays requires an explicit tray choice and a supported off action', async t => {
  const { service, state, press } = fixture(t)
  const choice = {target: 'tray', power: 4}
  state.settings.sleepAction = 'none'
  await assert.rejects(service.apply('enable', choice))
  state.settings.sleepAction = 'ddcci'
  await service.apply('enable', choice)
  await press()
  assert.equal(state.sleep[0][0], 'ddcci')
  assert.equal(state.sleep[0][2](), true)
  state.settings.sleepAction = 'none'
  assert.equal(state.sleep[0][2](), false)
  await press()
  assert.equal(state.sleep.length, 1)
  assert.equal(state.off.length, 0)
})

// Exercise the production functions without starting Electron or opening hardware.
function loadFunctions(file, names, context, globals = '') {
  const source = fs.readFileSync(path.join(__dirname, '../src', file), 'utf8')
  const ast = require('@babel/parser').parse(source, {sourceType: 'script', allowReturnOutsideFunction: true})
  const functions = ast.program.body.filter(n => n.type === 'FunctionDeclaration' && names.includes(n.id.name))
  assert.equal(functions.length, names.length)
  Object.assign(context, { Date, setTimeout, clearTimeout, Promise })
  require('node:vm').runInNewContext(globals + '\n' + functions.map(n => source.slice(n.start, n.end)).join('\n'), context)
  return context
}

function loadDisplayControls(context) {
  return loadFunctions('electron.js', ['waitForVCPWrite', 'writePowerVCP', 'turnOffDisplayDDC', 'sleepDisplays'],
    context, 'let sleepTimeout, sleepPending, vcpWriteSeq = 0')
}

// Keep the IPC boundary under test control so a request can be delayed in flight.
function displayFixture(t) {
  const { service, state, press } = fixture(t, {
    off: (...args) => main.turnOffDisplayDDC(...args),
    sleep: (...args) => main.sleepDisplays(...args)
  })
  const messages = []
  const events = new EventEmitter()
  const main = loadDisplayControls({
    settings: state.settings, monitors: { a: device('A') },
    waitForMonitorWorkerIdle: async () => {},
    monitorsEventEmitter: events,
    monitorsThread: { send(data) { messages.push(structuredClone(data)); return true } }
  })
  const tick = async ms => { t.mock.timers.tick(ms); await flush() }
  return { service, press, main, events, messages, tick }
}

for (const reason of ['expiry', 'disable', 'tray action change']) {
  test('combined mode skips the second write after ' + reason, async t => {
    const { service, press, main, events, messages, tick } = displayFixture(t)
    Object.assign(main.settings, {sleepAction: 'ddcci', ddcPowerOffValue: 6})
    await service.apply('enable', {target: 'tray', power: 4})
    await press(200)
    await tick(100)
    assert.deepEqual(messages.map(m => m.value), [4])
    if (reason === 'expiry') await tick(100)
    if (reason === 'disable') await service.apply('disable')
    if (reason === 'tray action change') main.settings.sleepAction = 'none'
    events.emit('vcp::' + messages[0].requestId, {ok: false})
    await flush()
    assert.deepEqual(messages.map(m => m.value), [4])
    if (reason === 'disable') assert.equal(service.status().last, null)
    else assert.equal(service.status().last.failed, true)
  })
}

test('a queued fallback is rechecked when a monitor refresh finishes', async t => {
  const { service, press, main, events, messages, tick } = displayFixture(t)
  Object.assign(main.settings, {sleepAction: 'ddcci', ddcPowerOffValue: 6})
  const source = fs.readFileSync(path.join(__dirname, '../src/electron.js'), 'utf8')
  const queue = source.slice(source.indexOf('const monitorCommandsThatMutateWorkerState'), source.indexOf('let monitorsThreadReal'))
  const worker = {
    monitorsThreadReal: {connected: true, exitCode: null, send: main.monitorsThread.send},
    monitorsThreadReady: true, isRefreshing: false, activeCapabilitiesEnrichmentPromise: null,
    queuedRefreshPromise: null, monitorRefreshGeneration: 1
  }
  main.monitorsThread = require('node:vm').runInNewContext(queue + '\nmonitorsThread', worker)
  await service.apply('enable', {target: 'tray', power: 4})
  await press(500)
  await tick(100)
  assert.equal(messages[0].expiresAt, Date.now() + 400)
  worker.isRefreshing = true
  events.emit('vcp::' + messages[0].requestId, {ok: false})
  await flush()
  assert.deepEqual(messages.map(m => m.value), [4])
  await service.apply('disable')
  worker.isRefreshing = false
  await worker.flushQueuedMonitorCommands()
  await flush()
  assert.deepEqual(messages.map(m => m.value), [4])
  assert.deepEqual(events.eventNames(), [])
})

test('the worker enforces the original press deadline after queue and busy waits', async t => {
  const { service, press, main, events, messages, tick } = displayFixture(t)
  const writes = []
  const worker = loadFunctions('Monitors.js',
    ['handleMonitorMessage', 'setVCP', 'isDDCBlocked', 'getDDCBlockedKeys', 'vcpStr'], {
      monitors: main.monitors, settings: main.settings, busyLevel: 0, vcpCache: {},
      process: { send(reply) { events.emit(reply.type, reply) } },
      ddcci: { _setVCP(id, code, value) { writes.push(value) } },
      wait: ms => new Promise(resolve => setTimeout(resolve, ms))
    })
  await service.apply('enable', {target, power: 4})
  await press(200)
  await tick(199)
  await worker.handleMonitorMessage(messages.shift())
  await flush()
  assert.deepEqual(writes, [4])
  assert.equal(service.status().last.text, 'SENT')

  await press(200)
  await tick(4001)
  assert.equal(service.status().last.failed, true)
  await worker.handleMonitorMessage(messages.shift())
  assert.deepEqual(writes, [4])

  await press(100)
  worker.busyLevel = 1
  const pending = worker.handleMonitorMessage(messages.shift())
  worker.busyLevel = 0
  await tick(100)
  await pending
  assert.equal(service.status().last.failed, true)
  assert.deepEqual(writes, [4])

  // A local tray write does not inherit a previous HomeKit deadline.
  await worker.handleMonitorMessage({type: 'vcp', monitor: target, code: 0xD6, value: 5, requestId: 'local'})
  assert.deepEqual(writes, [4, 5])
})

test('software display-off waits for PowerShell and checks PostMessage', async t => {
  const { service, press, main, tick } = displayFixture(t)
  let complete
  main.exec = (command, options, callback) => { complete = callback }
  await service.apply('enable', {target: 'tray', power: 4})
  for (const [error, stdout, expected] of [
    [new Error('PowerShell failed'), '1', 'NOT_READY'],
    [null, '0\r\n', 'NOT_READY'],
    [null, '', 'NOT_READY'],
    [null, '1\r\n', 'SENT']
  ]) {
    const previous = service.status().last
    complete = null
    await press()
    await tick(100)
    assert.equal(service.status().last, previous)
    complete(error, stdout)
    await flush()
    assert.equal(service.status().last.text, expected)
  }
})

test('HomeKit sends VCP 0xD6 off values only, preserving the local toggle and combined mode', async () => {
  const messages = []
  let reads = 0
  const monitorsEventEmitter = new EventEmitter()
  const context = {
    settings: {ddcPowerOffValue: 6},
    waitForMonitorWorkerIdle: async () => {},
    getVCP: async () => { reads++; return 4 },
    monitorsEventEmitter,
    monitorsThread: {
      send: data => {
        messages.push({...data})
        queueMicrotask(() => monitorsEventEmitter.emit(`vcp::${data.requestId}`, {ok: true, requestId: data.requestId}))
        return Promise.resolve(true)
      }
    }
  }
  loadDisplayControls(context)
  const off = context.turnOffDisplayDDC
  for (const value of [4, 5]) {
    assert.equal(await off(target, false, value, () => true), true)
    const sent = messages.shift()
    assert.equal(sent.type, 'vcp')
    assert.equal(sent.monitor, target)
    assert.equal(sent.code, 0xD6)
    assert.equal(sent.value, value)
    assert.ok(sent.requestId)
  }
  const hold = Promise.withResolvers()
  context.waitForMonitorWorkerIdle = () => hold.promise
  let connected = true
  const pending = off(target, false, 4, () => connected)
  connected = false
  hold.resolve()
  assert.equal(await pending, false)
  assert.equal(await off(target, false, 1), false)
  assert.equal(reads, 0)
  assert.equal(messages.length, 0)
  await off(target)
  await off(target, true)
  assert.deepEqual(messages.map(m => m.value), [4, 5, 1])
  assert.equal(reads, 1)
})

test('combined power-off awaits the first VCP write and surfaces worker failure', async () => {
  const messages = []
  const monitorsEventEmitter = new EventEmitter()
  let failNext = false
  const context = {
    settings: {ddcPowerOffValue: 6},
    waitForMonitorWorkerIdle: async () => {},
    getVCP: async () => 4,
    monitorsEventEmitter,
    monitorsThread: {
      send: data => {
        messages.push({...data})
        const ok = !failNext
        failNext = false
        queueMicrotask(() => monitorsEventEmitter.emit(`vcp::${data.requestId}`, {ok, requestId: data.requestId}))
        return Promise.resolve(true)
      }
    }
  }
  loadDisplayControls(context)
  failNext = true
  assert.equal(await context.turnOffDisplayDDC(target, false, 6, () => true), true)
  assert.deepEqual(messages.map(m => m.value), [4, 5])
  messages.length = 0
  assert.equal(await context.turnOffDisplayDDC(target, false, 6, () => true), true)
  assert.deepEqual(messages.map(m => m.value), [4, 5])
})

test('combined power-off still sends 5 when 4 fails, and succeeds if either write works', async () => {
  const messages = []
  const monitorsEventEmitter = new EventEmitter()
  const results = { 4: false, 5: true }
  const context = {
    settings: {ddcPowerOffValue: 6},
    waitForMonitorWorkerIdle: async () => {},
    getVCP: async () => 4,
    monitorsEventEmitter,
    monitorsThread: {
      send: data => {
        messages.push({...data})
        queueMicrotask(() => monitorsEventEmitter.emit(`vcp::${data.requestId}`, {ok: results[data.value], requestId: data.requestId}))
        return Promise.resolve(true)
      }
    }
  }
  loadDisplayControls(context)
  assert.equal(await context.turnOffDisplayDDC(target, false, 6, () => true), true)
  assert.deepEqual(messages.map(m => m.value), [4, 5])
  messages.length = 0
  results[4] = true
  results[5] = false
  assert.equal(await context.turnOffDisplayDDC(target, false, 6, () => true), true)
  assert.deepEqual(messages.map(m => m.value), [4, 5])
  messages.length = 0
  results[4] = false
  results[5] = false
  assert.equal(await context.turnOffDisplayDDC(target, false, 6, () => true), false)
  assert.deepEqual(messages.map(m => m.value), [4, 5])
})

test('tray display-off reports failure when the delayed action cannot run', async t => {
  const { service, state, press } = fixture(t)
  state.settings.sleepAction = 'ddcci'
  await service.apply('enable', {target: 'tray', power: 4})
  state.sleepOK = false
  await press()
  assert.equal(state.sleep.length, 1)
  assert.equal(service.status().last.failed, true)
})

test('JS expiry uses the leftover Go budget instead of a fresh 3s window', async t => {
  const { service, state, press } = fixture(t)
  await service.apply('enable', {target, power: 4})
  await press(400)
  const valid = state.off[0][3]
  assert.equal(valid(), true)
  t.mock.timers.tick(500)
  assert.equal(valid(), false)
})

test('enable persists only after the accessory actually starts', async t => {
  const { service, state, directory } = fixture(t)
  state.startOK = false
  await assert.rejects(service.apply('enable', {target, power: 4}))
  assert.equal(service.status().prefs.enabled, false)
  assert.equal(fs.existsSync(path.join(directory, 'config.json')), false)
  state.startOK = true
  await service.apply('enable', {target, power: 4})
  assert.equal(JSON.parse(fs.readFileSync(path.join(directory, 'config.json'), 'utf8')).enabled, true)
  const identity = accessoryIdentity(directory)
  assert.match(identity.serial, /^TT-[A-Z0-9]+$/)
  assert.match(identity.name, /^Twinkle Off/)
  assert.equal(identity.port, 51839)
  assert.deepEqual(accessoryIdentity(directory), identity)
})

test('failed config write after native startup rolls back and allows retry', async t => {
  const { service, state, directory, press } = fixture(t)
  await service.apply('enable', {target, power: 4})
  await service.apply('disable')
  const previous = service.status().prefs
  const temp = path.join(directory, 'config.json.tmp')
  fs.mkdirSync(temp) // The identity and native start succeed, only the config write fails.
  await assert.rejects(service.apply('enable', {target, power: 5}), {path: temp})
  assert.equal(state.running, false)
  assert.equal(service.active(), false)
  assert.deepEqual(service.status().prefs, previous)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, 'config.json'))), previous)
  await press()
  assert.equal(state.off.length, 0)
  fs.rmdirSync(temp)
  await service.apply('enable', {target, power: 5})
  assert.equal(service.status().prefs.power, 5)
  assert.equal(service.active(), true)
})

for (const action of ['disable', 'forget']) {
  test(action + ' cancels a pending restore without a late startup error', async t => {
    const { service, state, directory } = fixture(t)
    fs.writeFileSync(path.join(directory, 'config.json'), JSON.stringify({enabled: true, target, power: 4}))
    state.starting = true
    service.restore()
    assert.equal(service.status().state, 'starting')
    await service.apply(action)
    assert.equal(service.status().state, 'off')
    t.mock.timers.tick(50)
    await flush()
    assert.equal(service.status().state, 'off')
    assert.equal(service.status().prefs.enabled, false)
    assert.equal(service.active(), false)
  })
}

test('a cancelled restore cannot poll a replacement session', async t => {
  const { service, state, directory } = fixture(t)
  fs.writeFileSync(path.join(directory, 'config.json'), JSON.stringify({enabled: true, target, power: 4}))
  state.starting = true
  service.restore()
  await service.apply('disable')
  state.starting = false
  await service.apply('enable', {target, power: 5})
  const polls = state.polls
  t.mock.timers.tick(50)
  await flush()
  assert.equal(state.polls, polls)
  assert.equal(service.status().state, 'ready')
  assert.equal(service.status().prefs.power, 5)
})

test('license collection accepts common Go module license filenames', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-license-'))
  fs.writeFileSync(path.join(directory, 'COPYING.LESSER'), 'lgpl')
  fs.writeFileSync(path.join(directory, 'NOTICE'), 'notice')
  assert.equal(path.basename(findLicense(directory)), 'COPYING.LESSER')
  fs.writeFileSync(path.join(directory, 'LICENSE.md'), 'mit')
  assert.equal(path.basename(findLicense(directory)), 'LICENSE.md')
  fs.rmSync(directory, {recursive: true, force: true})
})

test('sleepDisplays resolves only after the delayed off action finishes', async () => {
  const calls = []
  const context = {
    monitors: { a: { hwid: ['DISPLAY', 'MODEL', 'A'] } },
    turnOffDisplayDDC: async (...args) => { calls.push(args); return true },
    exec: (cmd, opts, done) => { calls.push(['ps']); done(null, '1\r\n') }
  }
  loadFunctions('electron.js', ['sleepDisplays'], context, 'let sleepTimeout, sleepPending')
  let allowed = true
  const pending = context.sleepDisplays('ddcci', 20, () => allowed)
  allowed = false
  assert.equal(await pending, false)
  assert.equal(calls.length, 0)
  allowed = true
  assert.equal(await context.sleepDisplays('ps', 20, () => true), true)
  assert.deepEqual(calls, [['ps']])
  context.monitors = {}
  calls.length = 0
  assert.equal(await context.sleepDisplays('ddcci', 20, () => true), false)
  assert.equal(calls.length, 0)
})

test('startup wait surfaces the Go error after the poll loop sees the accessory exit', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1000 })
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-homekit-start-'))
  let running = false, exited = false
  const native = {
    start(dir) {
      fs.mkdirSync(dir, {recursive: true})
      running = true
      return true
    },
    status: () => exited ? {state: 'error', error: 'HAP bind failed'} : {state: running ? 'starting' : 'off'},
    next() {
      if (!running) return -1
      running = false
      exited = true
      return -1
    },
    stop() { running = false }
  }
  const service = controller({
    directory,
    monitors: () => ({ a: device('A') }),
    settings: () => ({ sleepAction: 'ps' }),
    available: () => true,
    off: async () => true,
    sleep: async () => true,
    translate: key => key,
    loadNative: () => native
  })
  const pending = service.apply('enable', {target, power: 4})
  await Promise.resolve()
  t.mock.timers.tick(280)
  await assert.rejects(pending, /HAP bind failed/)
  assert.equal(service.status().prefs.enabled, false)
  assert.equal(fs.existsSync(path.join(directory, 'config.json')), false)
  await service.stop()
  fs.rmSync(directory, {recursive: true, force: true})
})
