'use strict'
const {contextBridge, ipcRenderer} = require('electron')
const send = (action, value) => ipcRenderer.invoke('twinkle:apple-home', action, value)
contextBridge.exposeInMainWorld('appleHome', {
  labels: () => send('labels'),
  status: () => send('status'),
  enable: (target, power) => send('enable', {target, power}),
  disable: () => send('disable'),
  forget: () => send('forget')
})
