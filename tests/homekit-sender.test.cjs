const test = require('node:test')
const assert = require('node:assert/strict')
const { isTrustedPairingURL } = require('../src/homekit/sender')

const windowsPage = 'C:\\Twinkle Tray\\resources\\app.asar\\src\\homekit\\pair.html'

test('Windows pairing IPC accepts Chromium and Node drive-letter casing', () => {
  assert.equal(isTrustedPairingURL('file:///C:/Twinkle%20Tray/resources/app.asar/src/homekit/pair.html', windowsPage, 'win32'), true)
  assert.equal(isTrustedPairingURL('file:///c:/Twinkle%20Tray/resources/app.asar/src/homekit/pair.html', windowsPage, 'win32'), true)
  assert.equal(isTrustedPairingURL('file:///C:/twinkle tray/resources/app.asar/src/homekit/pair.html', windowsPage, 'win32'), true)
})

test('pairing IPC still rejects a different file, query, or non-file sender', () => {
  assert.equal(isTrustedPairingURL('file:///C:/Twinkle%20Tray/resources/app.asar/src/homekit/other.html', windowsPage, 'win32'), false)
  assert.equal(isTrustedPairingURL('file:///D:/Twinkle%20Tray/resources/app.asar/src/homekit/pair.html', windowsPage, 'win32'), false)
  assert.equal(isTrustedPairingURL('file:///C:/Twinkle%20Tray/resources/app.asar/src/homekit/pair.html?x=1', windowsPage, 'win32'), false)
  assert.equal(isTrustedPairingURL('https://example.invalid/pair.html', windowsPage, 'win32'), false)
  assert.equal(isTrustedPairingURL('file:///tmp/pair.html', '/tmp/pair.html', 'linux'), true)
  assert.equal(isTrustedPairingURL('file:///tmp/other.html', '/tmp/pair.html', 'linux'), false)
  assert.equal(isTrustedPairingURL('file://remote-host/Twinkle%20Tray/resources/app.asar/src/homekit/pair.html', windowsPage, 'win32'), false)
  assert.equal(isTrustedPairingURL('file://nas/share/pair.html', '/share/pair.html', 'linux'), false)
})
