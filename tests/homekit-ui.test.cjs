const test = require('node:test')
const assert = require('node:assert/strict')
const { createPairingUI } = require('../src/homekit/pair')

class FakeClassList {
  constructor() { this.names = new Set() }
  toggle(name, force) {
    if (force) this.names.add(name)
    else this.names.delete(name)
  }
  add(name) { this.names.add(name) }
}

class FakeNode {
  constructor(id) {
    this.id = id
    this.disabled = false
    this.hidden = false
    this.textContent = ''
    this.value = ''
    this.classList = new FakeClassList()
    this.dataset = {}
    this.options = []
  }
  get selectedOptions() {
    return this.options.filter(item => item.value === this.value)
  }
  add(option) {
    this.options.push(option)
    if (!this.value) this.value = option.value
  }
  replaceChildren() {
    this.options = []
    this.value = ''
  }
  remove() { this.removed = true }
  removeAttribute() {}
}

function fakeDocument() {
  const ids = ['target', 'power', 'toggle', 'message', 'status', 'hint', 'forget', 'pair', 'info', 'qr', 'pin', 'title', 'desc']
  const nodes = Object.fromEntries(ids.map(id => [id, new FakeNode(id)]))
  nodes.power.value = '4'
  return {
    hidden: false,
    title: '',
    body: { dataset: {} },
    documentElement: { lang: '' },
    getElementById: id => nodes[id] || (nodes[id] = new FakeNode(id)),
    querySelectorAll: () => [],
    nodes
  }
}

const labels = {
  LANG: 'en', TITLE: 'Apple Home', DISABLE: 'Disable HomeKit', ENABLE: 'Enable HomeKit',
  CHOOSE: 'Select a display', WAITING: 'Waiting', ALL: 'All', DISCONNECTED: 'Offline',
  TRAY_DISABLED: 'Tray disabled', TRAY_HINT: 'Tray hint', OFF_HINT: 'Off hint', STANDBY_HINT: 'Standby hint',
  NONE: 'None', PHONE: 'Phone', RESUME: 'Resume', SETUP: 'Setup', STARTING: 'Starting',
  STARTING_HINT: 'Starting hint', STOPPING: 'Stopping', STOPPING_HINT: 'Stopping hint',
  PAIRED_TITLE: 'Paired', PAIRED_HINT: 'Paired hint', FAILED: 'Failed', RETRY: 'Retry',
  OFFLINE: 'Offline display', DISABLE_FIRST: 'Disable first', TRUST: 'Trust',
  OFF: 'Off', READY: 'Ready', PAIRED: 'Paired', ERROR: 'Error', STOPPING: 'Stopping'
}

function status(extra = {}) {
  return {
    state: 'off',
    prefs: { enabled: false, target: 'DISPLAY#MODEL#A', power: 4 },
    choices: [{ id: 'DISPLAY#MODEL#A', name: 'Desk' }],
    tray: 'ps',
    canForget: true,
    ...extra
  }
}

test('successful status polls clear a stale poll error', async () => {
  const document = fakeDocument()
  let fail = true
  const api = {
    labels: async () => labels,
    status: async () => {
      if (fail) throw new Error('poll failed')
      return status()
    }
  }
  global.Option = class Option {
    constructor(text, value) { this.text = text; this.value = value; this.disabled = false }
  }
  const ui = createPairingUI({ document, api, setIntervalFn: () => 0 })
  await ui.ready
  assert.equal(ui.snapshot().lastError, 'poll failed')
  assert.equal(document.nodes.message.textContent, 'poll failed')
  fail = false
  await ui.update()
  assert.equal(ui.snapshot().lastError, '')
  assert.equal(document.nodes.message.textContent, 'Trust')
  assert.equal(document.nodes.message.classList.names.has('warn'), false)
})

test('failed actions restore the forget button and other controls', async () => {
  const document = fakeDocument()
  const api = {
    labels: async () => labels,
    status: async () => status(),
    forget: async () => { throw new Error('forget failed') }
  }
  global.Option = class Option {
    constructor(text, value) { this.text = text; this.value = value; this.disabled = false }
  }
  const ui = createPairingUI({ document, api, setIntervalFn: () => 0 })
  await ui.ready
  document.nodes.forget.hidden = false
  await ui.update(() => api.forget())
  assert.equal(ui.snapshot().working, false)
  assert.equal(document.nodes.forget.disabled, false)
  assert.equal(document.nodes.toggle.disabled, false)
  assert.equal(document.nodes.message.textContent, 'forget failed')
  await ui.update()
  assert.equal(ui.snapshot().actionError, 'forget failed')
  assert.equal(ui.snapshot().lastError, 'forget failed')
  assert.equal(document.nodes.message.textContent, 'forget failed')
})

test('a successful poll clears only poll errors, not a previous action error', async () => {
  const document = fakeDocument()
  let pollFail = false
  const api = {
    labels: async () => labels,
    status: async () => {
      if (pollFail) throw new Error('poll failed')
      return status()
    },
    enable: async () => { throw new Error('enable failed') }
  }
  global.Option = class Option {
    constructor(text, value) { this.text = text; this.value = value; this.disabled = false }
  }
  const ui = createPairingUI({ document, api, setIntervalFn: () => 0 })
  await ui.ready
  await ui.update(() => api.enable('DISPLAY#MODEL#A', 4))
  assert.equal(document.nodes.message.textContent, 'enable failed')
  pollFail = true
  await ui.update()
  pollFail = false
  await ui.update()
  assert.equal(ui.snapshot().pollError, '')
  assert.equal(ui.snapshot().actionError, 'enable failed')
  assert.equal(document.nodes.message.textContent, 'enable failed')
})
