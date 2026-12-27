'use strict'
const fs = require('node:fs')
const path = require('node:path')
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const trayActions = ['ps', 'ddcci', 'ps_ddcci']

// Use the same device path and disabled instance IDs as the monitor worker.
// Never address a monitor by name or its position in the display list.
function displays(monitors, settings) {
  const blocked = Object.entries(settings.disableDDCDisplays || {}).filter(([, disabled]) => disabled)
  return Object.values(monitors || {}).filter(m =>
    (m?.type === 'ddcci' || m?.ddcciSupported || m?.features?.['0xD6']) &&
    Array.isArray(m.hwid) && m.hwid.length >= 2 &&
    !blocked.some(([key]) => m.hwid.join('#').includes(key))
  ).map((m, index) => ({
    id: m.hwid.join('#'),
    name: (settings.names?.[m.id] || m.name || m.hwid[1]) + '  ·  ' + (index + 1)
  }))
}

// Do not load native code or open a listener until explicitly enabled.
function native() {
  const { app } = require('electron')
  const root = app.isPackaged ? process.resourcesPath : path.resolve(__dirname, '../../bin')
  const filename = process.platform === 'win32' ? 'twinkle-hap.dll' : 'twinkle-hap.so'
  const dll = require('koffi').load(path.join(root, 'homekit', filename))
  const read = dll.func('int TTRead(void *dst, int capacity)')
  const buffer = Buffer.alloc(16384)
  return {
    start: dll.func('int TTStart(const char *root)'),
    next: dll.func('int TTNext(void)'),
    stop: dll.func('void TTStop(void)'),
    status() {
      const n = read(buffer, buffer.length)
      if (n < 0) throw new Error('HomeKit status unavailable')
      try { return JSON.parse(buffer.toString('utf8', 0, n)) }
      finally { buffer.fill(0) }
    }
  }
}

function controller({ directory, monitors, settings, off, sleep, available, translate: t, loadNative = native }) {
  const record = path.join(directory, 'config.json')
  const pairs = path.join(directory, 'pairings')
  const list = () => displays(monitors(), settings())
  const connected = target => list().some(m => m.id === target)
  let prefs = { enabled: false, target: '', power: 4 }
  let lib, timer, error = '', last = null, busy = false

  function valid(p) {
    return typeof p?.enabled === 'boolean' && typeof p.target === 'string' &&
      [4, 5].includes(p.power) && (!p.enabled || p.target.length > 0)
  }

  function persist(p) {
    if (!valid(p)) throw new Error(t('INVALID'))
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
    fs.writeFileSync(record + '.tmp', JSON.stringify(p), { mode: 0o600 })
    fs.renameSync(record + '.tmp', record)
    prefs = p
  }

  async function press() {
    if (!prefs.enabled || busy || !timer) return
    const request = prefs
    const {target, power} = request
    const expires = Date.now() + 3000
    const validRequest = () => prefs === request && !!timer && available() && Date.now() < expires
    try {
      if (!available()) throw new Error(t('NOT_READY'))
      if (target === 'tray') {
        const mode = settings().sleepAction
        if (!trayActions.includes(mode)) throw new Error(t('TRAY_DISABLED'))
        sleep(mode, 100, () => validRequest() && settings().sleepAction === mode)
      } else {
        if (!connected(target)) throw new Error(t('OFFLINE'))
        // A true HomeKit write is a button press. Never call the power toggle.
        const sent = await off(target, false, power, () => validRequest() && connected(target))
        if (!sent) throw new Error(t('NOT_READY'))
      }
      if (prefs === request) last = { at: Date.now(), text: t('SENT') }
    } catch (e) {
      if (prefs === request) last = { at: Date.now(), text: String(e.message || e), failed: true }
    }
  }

  function start() {
    error = ''
    if (!prefs.enabled || timer) return
    try {
      lib ||= loadNative()
      if (!lib.start(pairs)) throw new Error(t('STOPPING'))
      timer = setInterval(() => {
        const event = lib.next()
        if (event < 0) { clearInterval(timer); timer = null }
        if (event === 1) void press()
      }, 280)
      timer.unref()
    } catch (e) { error = String(e.message || e) }
  }

  async function stop() {
    clearInterval(timer)
    timer = null
    error = ''
    if (!lib) return
    lib.stop()
    for (let n = 0; n < 90; n++) {
      if (lib.next() === -1) return
      await wait(40)
    }
    throw new Error(t('STOPPING'))
  }

  function restore() {
    try {
      if (!fs.existsSync(record)) return
      const saved = JSON.parse(fs.readFileSync(record, 'utf8'))
      if (!valid(saved)) throw new Error(t('INVALID'))
      prefs = saved
      start()
    } catch (e) { error = String(e.message || e) }
  }

  async function apply(action, selection) {
    if (busy) throw new Error(t('BUSY'))
    busy = true
    try {
      if (action === 'enable') {
        const {target, power} = selection || {}
        if (prefs.enabled) throw new Error(t('DISABLE_FIRST'))
        if (target !== 'tray' && !connected(target)) throw new Error(t('OFFLINE'))
        if (target === 'tray' && !trayActions.includes(settings().sleepAction)) throw new Error(t('TRAY_DISABLED'))
        persist({enabled: true, target, power})
        last = null
        start()
      } else if (action === 'disable' || action === 'forget') {
        // Stop even if writing the preference fails (e.g. disk full).
        try { persist({...prefs, enabled: false}) } finally { await stop() }
        if (action === 'forget') fs.rmSync(pairs, {recursive: true, force: true})
        last = null
      } else { throw new Error(t('INVALID')) }
    } finally { busy = false }
  }

  function status() {
    let info = lib ? lib.status() : {state: 'off'}
    if (error) info = {state: 'error', error}
    return {...info, prefs, choices: list(), tray: settings().sleepAction, last, canForget: fs.existsSync(pairs)}
  }
  return { restore, apply, status, stop, active: () => !!timer }
}

module.exports = { controller, displays }
