'use strict'

function createPairingUI({ document, api, setIntervalFn = setInterval } = {}) {
  const el = id => document.getElementById(id)
  const target = el('target'), power = el('power'), toggle = el('toggle')
  const message = el('message')
  let current, labels, working = false, previous = '', pollError = '', actionError = '', lastCode = ''
  const lastError = () => actionError || pollError

  function recoverControls() {
    instructions()
    el('forget').disabled = working
  }

  function instructions() {
    if (!current) return
    const tray = target.value === 'tray'
    const noAction = tray && !['ps', 'ddcci', 'ps_ddcci'].includes(current.tray)
    const enabled = current.prefs.enabled
    power.disabled = enabled || tray || working
    target.disabled = enabled || working
    const offline = target.selectedOptions[0]?.disabled
    toggle.disabled = working || current.state === 'stopping' || (!enabled && (!target.value || noAction || offline))
    toggle.classList.toggle('stop', enabled)
    toggle.textContent = enabled ? labels.DISABLE : labels.ENABLE
    const extra = el('trayMode')
    if (tray) {
      const option = extra || new Option('', 'tray')
      option.id = 'trayMode'
      option.text = labels[current.tray?.toUpperCase()] || labels.NONE
      if (!extra) power.add(option)
      power.value = 'tray'
    } else if (extra) {
      extra.remove()
      power.value = String(current.prefs.power)
    }
    el('hint').textContent = noAction ? labels.TRAY_DISABLED : tray ? labels.TRAY_HINT :
      power.value === '5' ? labels.OFF_HINT : labels.STANDBY_HINT
    el('hint').classList.toggle('warn', noAction || (!tray && power.value === '5'))
  }

  function render(data) {
    const {prefs: p, state} = data
    document.body.dataset.state = state
    el('status').textContent = labels[state.toUpperCase()]
    const key = JSON.stringify([data.choices, p])
    if (key !== previous) {
      const editing = current && !current.prefs.enabled && !p.enabled
      const saved = editing ? target.value : p.target
      const found = data.choices.some(m => m.id === saved)
      target.replaceChildren()
      target.add(new Option(data.choices.length ? labels.CHOOSE : labels.WAITING, ''))
      for (const m of data.choices) target.add(new Option(m.name, m.id))
      if (!found && saved && saved !== 'tray') {
        const offline = new Option(labels.DISCONNECTED, saved)
        offline.disabled = true
        target.add(offline)
      }
      target.add(new Option(labels.ALL, 'tray'))
      target.value = saved || (data.choices.length === 1 ? data.choices[0].id : '')
      if (!editing) power.value = String(p.power)
      previous = key
    }
    current = data
    instructions()
    el('forget').hidden = !data.canForget
    el('forget').disabled = working
    el('pair').hidden = !data.pair
    el('info').hidden = !!data.pair
    if (data.pair) {
      if (lastCode !== data.pair.code) {
        el('qr').src = 'data:image/png;base64,' + data.pair.image
        lastCode = el('pin').textContent = data.pair.code
      }
    } else {
      el('qr').removeAttribute('src')
      lastCode = el('pin').textContent = ''
      const copy = {
        off: [labels.PHONE, data.canForget ? labels.RESUME : labels.SETUP],
        starting: [labels.STARTING, labels.STARTING_HINT],
        stopping: [labels.STOPPING, labels.STOPPING_HINT],
        paired: [labels.PAIRED_TITLE, labels.PAIRED_HINT],
        error: [labels.FAILED, data.error || labels.RETRY]
      }[state]
      el('title').textContent = copy[0]
      el('desc').textContent = copy[1]
    }
    const offline = p.enabled && p.target !== 'tray' && !data.choices.some(m => m.id === p.target)
    message.textContent = lastError() || (offline ? labels.OFFLINE :
      data.last ? new Date(data.last.at).toLocaleTimeString() + '  ·  ' + data.last.text :
      p.enabled ? labels.DISABLE_FIRST : labels.TRUST)
    message.classList.toggle('warn', !!(lastError() || offline || data.last?.failed))
  }

  async function update(task) {
    if (working) return
    working = true
    if (task) {
      instructions()
      el('forget').disabled = true
      actionError = ''
      pollError = ''
    }
    try {
      if (!labels) {
        labels = await api.labels()
        document.documentElement.lang = labels.LANG
        document.title = 'Twinkle Tray · ' + labels.TITLE
        for (const node of document.querySelectorAll('[data-i18n]')) node.textContent = labels[node.dataset.i18n]
      }
      const next = await (task ? task() : api.status())
      working = false
      // A later successful poll only clears a stale poll/IPC error.
      if (!task) pollError = ''
      render(next)
    } catch (err) {
      working = false
      if (task) actionError = err.message
      else pollError = err.message
      message.textContent = lastError()
      message.classList.add('warn')
      recoverControls()
    }
  }

  target.onchange = power.onchange = instructions
  toggle.onclick = () => update(() => current.prefs.enabled ? api.disable() : api.enable(target.value, Number(power.value) || 4))
  el('forget').onclick = () => update(() => api.forget())
  const ready = update()
  setIntervalFn(() => { if (!document.hidden) update() }, 1200)
  return {
    update,
    ready,
    snapshot: () => ({ working, lastError: lastError(), pollError, actionError, current })
  }
}

if (typeof window !== 'undefined' && window.appleHome && typeof document !== 'undefined') {
  createPairingUI({ document, api: window.appleHome })
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { createPairingUI }
}
