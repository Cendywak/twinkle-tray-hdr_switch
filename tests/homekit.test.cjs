const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { controller } = require('../src/homekit/service')

const target = 'DISPLAY#MODEL#A'
const device = id => ({id, type: 'ddcci', name: 'Display', hwid: ['DISPLAY', 'MODEL', id]})

function fixture(t) {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1000 })
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-homekit-'))
  const state = {
    displays: { a: device('A'), b: device('B') },
    settings: { sleepAction: 'ps', names: { A: 'Desk' } },
    ready: true, off: [], sleep: [], loads: 0
  }
  let running = false, pending = false
  const native = {
    start(dir) {
      fs.mkdirSync(dir, {recursive: true})
      return running = true
    },
    status: () => ({state: running ? 'ready' : 'off'}),
    next() {
      if (!running) return -1
      const event = Number(pending)
      pending = false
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
    sleep: (...args) => { state.sleep.push(args) },
    translate: key => key,
    loadNative: () => { state.loads++; return native }
  })
  const service = make()
  const press = async () => {
    pending = true
    t.mock.timers.tick(300)
    await Promise.resolve()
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
  const fn = ast.program.body.find(n => n.type === 'FunctionDeclaration' && n.id.name === 'turnOffDisplayDDC')
  const messages = []
  let reads = 0
  const context = {
    settings: {ddcPowerOffValue: 6},
    waitForMonitorWorkerIdle: async () => {},
    getVCP: async () => { reads++; return 4 },
    monitorsThread: {send: data => { messages.push({...data}); return Promise.resolve(true) }}
  }
  require('node:vm').runInNewContext(source.slice(fn.start, fn.end), context)
  const off = context.turnOffDisplayDDC
  for (const value of [4, 5]) {
    assert.equal(await off(target, false, value, () => true), true)
    assert.deepEqual(messages.shift(), {type: 'vcp', monitor: target, code: 0xD6, value})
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
