const BLINK_ADDRESS_RE = /^[a-z0-9._+-]{1,64}@blink\.sv$/
const BLINK_HOSTS = new Set(['lnurl.blink.sv', 'blink.sv'])
const BLINK_PATH_RE = /^\/lnurlp\/(?:[^/?#\\]+\/)*[^/?#\\]+$/
export const isBlinkAddress = (value) =>
  typeof value === 'string' && BLINK_ADDRESS_RE.test(value) && value !== '.@blink.sv' && value !== '..@blink.sv'

function resolveBlinkLimits(payment) {
  if (
    !payment || typeof payment !== 'object' || Array.isArray(payment) || payment.tag !== 'payRequest' || payment.status === 'ERROR' ||
    !Number.isSafeInteger(payment.minSendable) || !Number.isSafeInteger(payment.maxSendable) ||
    payment.minSendable <= 0 || payment.maxSendable < payment.minSendable
  ) return null
  return { min: payment.minSendable, max: payment.maxSendable }
}

function validateBlinkCallback(callback) {
  if (
    typeof callback !== 'string' ||
    callback.includes('?') ||
    callback.includes('#') ||
    callback.includes('\\')
  ) return null
  let url
  try { url = new URL(callback) } catch { return null }
  if (
    url.protocol !== 'https:' ||
    !BLINK_HOSTS.has(url.hostname) ||
    url.port !== '' ||
    url.username !== '' ||
    url.password !== '' ||
    url.hash !== '' ||
    url.search !== '' ||
    !BLINK_PATH_RE.test(url.pathname) ||
    url.href !== callback
  ) return null
  for (const seg of url.pathname.slice('/lnurlp/'.length).split('/')) {
    let decoded
    try { decoded = decodeURIComponent(seg) } catch { return null }
    if (!seg || decoded === '.' || decoded === '..' || /[/\\?#\s]/.test(decoded)) return null
  }
  return url.href
}

function validateBlinkMetadata(metadata, expectedAddress) {
  if (typeof metadata !== 'string' || !metadata) return false
  let fields
  try { fields = JSON.parse(metadata) } catch { return false }
  if (
    !Array.isArray(fields) ||
    !fields.every((f) => Array.isArray(f) && f.length === 2 && f.every((v) => typeof v === 'string')) ||
    !fields.some(([k]) => k === 'text/plain')
  ) return false
  const ids = fields.filter(([k]) => k === 'text/identifier')
  return ids.length === 1 && ids[0][1] === expectedAddress
}

// Check the same provider response before queuing a receiver change and before requesting an invoice.
export function blinkPayment(payment, address) {
  if (!isBlinkAddress(address)) return null
  const limits = resolveBlinkLimits(payment)
  if (!limits || !validateBlinkMetadata(payment.metadata, address)) return null
  const callback = validateBlinkCallback(payment.callback)
  return callback ? { ...limits, callback, metadata: payment.metadata } : null
}
