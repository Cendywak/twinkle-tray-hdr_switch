'use strict'
const path = require('node:path')

// Chromium loadFile() uppercases the Windows drive letter, while Node may keep
// the original casing. Compare decoded filesystem paths so that difference
// cannot reject the real pairing window, without accepting another file.
function filePathFromSenderURL(urlString, platform = process.platform) {
  let parsed
  try { parsed = new URL(urlString) } catch { return null }
  if (parsed.protocol !== 'file:') return null
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null
  if (parsed.host || parsed.hostname) return null
  let pathname
  try { pathname = decodeURIComponent(parsed.pathname) } catch { return null }
  if (!pathname) return null
  if (platform === 'win32') {
    if (/^\/[a-zA-Z]:($|\/)/.test(pathname)) pathname = pathname.slice(1)
    return pathname.replace(/\//g, '\\')
  }
  return pathname
}

function normalizePagePath(pagePath, platform = process.platform) {
  if (typeof pagePath !== 'string' || !pagePath) return null
  if (platform === 'win32') return pagePath.replace(/\//g, '\\')
  return path.posix.resolve(pagePath)
}

function samePagePath(actual, expected, platform = process.platform) {
  if (!actual || !expected) return false
  if (platform === 'win32') return actual.toLowerCase() === expected.toLowerCase()
  return actual === expected
}

function isTrustedPairingURL(senderURL, pagePath, platform = process.platform) {
  return samePagePath(
    filePathFromSenderURL(senderURL, platform),
    normalizePagePath(pagePath, platform),
    platform
  )
}

module.exports = { isTrustedPairingURL, filePathFromSenderURL }
