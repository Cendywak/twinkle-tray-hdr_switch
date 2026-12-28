'use strict'
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const trayActions = ['ps', 'ddcci', 'ps_ddcci']
const defaultPort = 51839
const pressBudgetMS = 3000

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

function accessoryIdentity(directory) {
  const file = path.join(directory, 'identity.json')
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  let saved = null
  try { saved = JSON.parse(fs.readFileSync(file, 'utf8')) } catch {}
  const host = String(os.hostname() || 'PC').replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'PC'
  const identity = {
    name: typeof saved?.name === 'string' && saved.name.trim() ? saved.name.trim().slice(0, 64) : `Twinkle Off (${host})`,
    serial: typeof saved?.serial === 'string' && /^TT-[A-Z0-9-]{4,32}$/.test(saved.serial)
      ? saved.serial
      : 'TT-' + crypto.randomBytes(6).toString('hex').toUpperCase(),
    port: Number.isInteger(saved?.port) && saved.port > 0 && saved.port < 65536 ? saved.port : defaultPort
  }
  if (!saved || saved.name !== identity.name || saved.serial !== identity.serial || saved.port !== identity.port) {
    fs.writeFileSync(file + '.tmp', JSON.stringify(identity), { mode: 0o600 })
    fs.renameSync(file + '.tmp', file)
  }
  return identity
}

// Do not load native code or open a listener until explicitly enabled.
function native() {
  const { app } = require('electron')
  const root = app.isPackaged ? process.resourcesPath : path.resolve(__dirname, '../../bin')
  const filename = process.platform === 'win32' ? 'twinkle-hap.dll' : 'twinkle-hap.so'
  const dll = require('koffi').load(path.join(root, 'homekit', filename))
  const read = dll.func('int TTRead(void *dst, int capacity)')
  const startNative = dll.func('int TTStart(const char *root, const char *name, const char *serial, int port)')
  const buffer = Buffer.alloc(16384)
  return {
    start: (dir, identity) => startNative(dir, identity.name, identity.serial, identity.port),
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
  let generation = 0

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

  async function press(remaining = pressBudgetMS) {
    if (!prefs.enabled || busy || !timer) return
    const request = prefs
    const {target, power} = request
    const budget = Math.max(0, Math.min(pressBudgetMS, Number(remaining) || 0))
    const expiresAt = Date.now() + budget
    const validRequest = () => prefs === request && !!timer && available() && Date.now() < expiresAt
    try {
      if (!available() || budget <= 0) throw new Error(t('NOT_READY'))
      if (target === 'tray') {
        const mode = settings().sleepAction
        if (!trayActions.includes(mode)) throw new Error(t('TRAY_DISABLED'))
        const sent = await sleep(mode, 100, () => validRequest() && settings().sleepAction === mode, expiresAt)
        if (!sent) throw new Error(t('NOT_READY'))
      } else {
        if (!connected(target)) throw new Error(t('OFFLINE'))
        // A true HomeKit write is a button press. Never call the power toggle.
        const sent = await off(target, false, power, () => validRequest() && connected(target), expiresAt)
        if (!sent) throw new Error(t('NOT_READY'))
      }
      if (prefs === request) last = { at: Date.now(), text: t('SENT') }
    } catch (e) {
      if (prefs === request) last = { at: Date.now(), text: String(e.message || e), failed: true }
    }
  }

  async function waitUntilReady(run) {
    for (let n = 0; n < 80; n++) {
      // A disable or reset can cancel an automatic restore between polls.
      if (run !== generation) return false
      const info = lib.status()
      if (info.state === 'error') throw new Error(info.error || t('FAILED'))
      if (info.state === 'ready' || info.state === 'paired') return true
      // The 280ms poll can clear timer after Go exits; surface that status first.
      if (!timer) throw new Error(info.error || t('STOPPING'))
      await wait(50)
    }
    throw new Error(t('FAILED'))
  }

  async function start() {
    error = ''
    if (timer) return true
    const run = ++generation
    try {
      lib ||= loadNative()
      const identity = accessoryIdentity(directory)
      if (!lib.start(pairs, identity)) throw new Error(t('STOPPING'))
      timer = setInterval(() => {
        const event = lib.next()
        if (event < 0) { clearInterval(timer); timer = null }
        if (event > 0) void press(event)
      }, 280)
      timer.unref()
      return await waitUntilReady(run)
    } catch (e) {
      if (run !== generation) return false
      try { await stop(String(e.message || e)) } catch {}
      return false
    }
  }

  async function stop(reason = '') {
    generation++
    clearInterval(timer)
    timer = null
    error = reason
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
      if (saved.enabled) void start()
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
        const next = {enabled: true, target, power}
        if (!valid(next)) throw new Error(t('INVALID'))
        if (!await start()) throw new Error(error || t('FAILED'))
        // persist publishes the new preferences only after the atomic rename.
        // Never leave an accessory listening when the enable action failed.
        try {
          persist(next)
        } catch (e) {
          await stop()
          throw e
        }
        last = null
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

module.exports = { controller, displays, accessoryIdentity }
