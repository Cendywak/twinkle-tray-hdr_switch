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

function fixture(t) {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1000 })
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-homekit-'))
  const state = {
    displays: { a: device('A'), b: device('B') },
    settings: { sleepAction: 'ps', names: { A: 'Desk' } },
    ready: true, off: [], sleep: [], loads: 0, sleepOK: true, startOK: true
  }
  let running = false, pending = 0
  const native = {
    start(dir) {
      fs.mkdirSync(dir, {recursive: true})
      if (!state.startOK) return false
      return running = true
    },
    status: () => ({state: running ? 'ready' : 'off'}),
    next() {
      if (!running) return -1
      const event = pending
      pending = 0
      return event
    },
    stop() { running = false }
  }
  const make = () => controller({
    directory,
    monitors: () => state.displays,
    settings: () => state.settings,
    available: () => state.ready,
    off: (...args) => { state.off.push(args); return true },
    sleep: (...args) => { state.sleep.push(args); return state.sleepOK },
    translate: key => key,
    loadNative: () => { state.loads++; return native }
  })
  const service = make()
  const press = async (remaining = 3000) => {
    pending = remaining
    t.mock.timers.tick(300)
    for (let n = 0; n < 8; n++) await Promise.resolve()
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

// Run the main-process DDC implementation with only its hardware/IPC boundary mocked.
test('HomeKit sends VCP 0xD6 off values only, preserving the local toggle and combined mode', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/electron.js'), 'utf8')
  const ast = require('@babel/parser').parse(source, {sourceType: 'script', allowReturnOutsideFunction: true})
  const names = ['waitForVCPWrite', 'writePowerVCP', 'turnOffDisplayDDC']
  const functions = ast.program.body.filter(n => n.type === 'FunctionDeclaration' && names.includes(n.id.name))
  const messages = []
  let reads = 0
  const monitorsEventEmitter = new EventEmitter()
  const context = {
    settings: {ddcPowerOffValue: 6},
    waitForMonitorWorkerIdle: async () => {},
    getVCP: async () => { reads++; return 4 },
    vcpWriteSeq: 0,
    monitorsEventEmitter,
    monitorsThread: {
      send: data => {
        messages.push({...data})
        queueMicrotask(() => monitorsEventEmitter.emit(`vcp::${data.requestId}`, {ok: true, requestId: data.requestId}))
        return Promise.resolve(true)
      }
    }
  }
  Object.assign(context, { setTimeout, clearTimeout, Promise })
  require('node:vm').runInNewContext(
    'let vcpWriteSeq = 0\n' + functions.map(n => source.slice(n.start, n.end)).join('\n'),
    context
  )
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
  const source = fs.readFileSync(path.join(__dirname, '../src/electron.js'), 'utf8')
  const ast = require('@babel/parser').parse(source, {sourceType: 'script', allowReturnOutsideFunction: true})
  const names = ['waitForVCPWrite', 'writePowerVCP', 'turnOffDisplayDDC']
  const functions = ast.program.body.filter(n => n.type === 'FunctionDeclaration' && names.includes(n.id.name))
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
  Object.assign(context, { setTimeout, clearTimeout, Promise })
  require('node:vm').runInNewContext(
    'let vcpWriteSeq = 0\n' + functions.map(n => source.slice(n.start, n.end)).join('\n'),
    context
  )
  failNext = true
  assert.equal(await context.turnOffDisplayDDC(target, false, 6, () => true), true)
  assert.deepEqual(messages.map(m => m.value), [4, 5])
  messages.length = 0
  assert.equal(await context.turnOffDisplayDDC(target, false, 6, () => true), true)
  assert.deepEqual(messages.map(m => m.value), [4, 5])
})

test('combined power-off still sends 5 when 4 fails, and succeeds if either write works', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/electron.js'), 'utf8')
  const ast = require('@babel/parser').parse(source, {sourceType: 'script', allowReturnOutsideFunction: true})
  const names = ['waitForVCPWrite', 'writePowerVCP', 'turnOffDisplayDDC']
  const functions = ast.program.body.filter(n => n.type === 'FunctionDeclaration' && names.includes(n.id.name))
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
  Object.assign(context, { setTimeout, clearTimeout, Promise })
  require('node:vm').runInNewContext(
    'let vcpWriteSeq = 0\n' + functions.map(n => source.slice(n.start, n.end)).join('\n'),
    context
  )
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
  const source = fs.readFileSync(path.join(__dirname, '../src/electron.js'), 'utf8')
  const ast = require('@babel/parser').parse(source, {sourceType: 'script', allowReturnOutsideFunction: true})
  const fn = ast.program.body.find(n => n.type === 'FunctionDeclaration' && n.id.name === 'sleepDisplays')
  const calls = []
  const context = {
    sleepTimeout: undefined,
    sleepPending: undefined,
    monitors: { a: { hwid: ['DISPLAY', 'MODEL', 'A'] } },
    turnOffDisplayDDC: async (...args) => { calls.push(args); return true },
    exec: () => { calls.push(['ps']) }
  }
  Object.assign(context, { setTimeout, clearTimeout, Promise })
  require('node:vm').runInNewContext(
    'let sleepTimeout, sleepPending\n' + source.slice(fn.start, fn.end),
    context
  )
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
