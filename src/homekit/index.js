'use strict'
const { app, BrowserWindow, ipcMain, dialog } = require('electron')
const path = require('node:path')
const { controller } = require('./service')
const { isTrustedPairingURL } = require('./sender')

module.exports = function attach(controls) {
  const t = controls.translate
  const labels = () => Object.fromEntries(Object.keys(require('../localization/en.json'))
    .filter(key => key.startsWith('HOMEKIT_'))
    .map(key => [key.slice(8), t(key.slice(8))]))
  const directory = path.join(app.getPath('userData'), 'AppleHome')
  const service = controller({directory, ...controls})
  const page = path.join(__dirname, 'pair.html')
  let win, quitting = false

  function show() {
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore()
      win.show(); win.focus()
      return
    }
    win = new BrowserWindow({
      title: 'Twinkle Tray · ' + t('TITLE'), width: 796, height: 562, useContentSize: true,
      minWidth: 710, minHeight: 545, show: false, autoHideMenuBar: true,
      backgroundColor: '#f5f5f8',
      webPreferences: {preload: path.join(__dirname, 'preload.js'), sandbox:true, contextIsolation:true, nodeIntegration:false}
    })
    win.setMenu(null)
    win.webContents.setWindowOpenHandler(() => ({action:'deny'}))
    win.webContents.on('will-navigate', event => event.preventDefault())
    win.on('closed', () => {win = null})
    win.once('ready-to-show', () => win?.show())
    win.loadFile(page)
  }
  ipcMain.handle('twinkle:apple-home', async (e, action, selection) => {
    if (!win || e.sender !== win.webContents || e.senderFrame !== win.webContents.mainFrame ||
      !isTrustedPairingURL(e.senderFrame.url, page)) throw new Error('Invalid Apple Home window')
    if (action === 'labels') return labels()
    if (action === 'status') return service.status()
    if (action === 'forget') {
      const choice = await dialog.showMessageBox(win, {
        type:'question', title: t('TITLE'), message: t('FORGET_PROMPT'),
        detail: t('FORGET_DETAILS'),
        buttons: [t('CANCEL'), t('FORGET')],defaultId:0,cancelId:0
      })
      if (choice.response !== 1) return service.status()
    }
    await service.apply(action,selection)
    return service.status()
  })
  app.on('before-quit', event => {
    if (!quitting && service.active()) {
      event.preventDefault()
      quitting = true
      service.stop().catch(() => {}).finally(() => app.quit())
    }
  })
  return {show, restore:service.restore}
}
