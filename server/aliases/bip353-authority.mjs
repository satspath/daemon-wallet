import { DnsError, recordName } from './bip353-dns.mjs'

const digest = async (uri) => {
  if (uri === null) return null
  if (typeof uri !== 'string' || !uri.startsWith('bitcoin:') || uri.length > 2000) throw new DnsError('dns_busy')
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(uri))
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('')
}

// The initial pin comes from the exact, owner-tagged parent TXT. Never adopt
// an unrelated answer just because it happens to be signed.
export function ownerPublisher(alias, initial, storage, authority, automatic = false) {
  // New claims pin absence, never a value discovered in DNS.
  if ((automatic ? initial !== null : !/^[a-f0-9]{64}$/.test(initial)) || !authority?.publish)
    throw new DnsError('dns_unavailable')
  const [name, host] = alias.split('@')
  const fqdn = recordName(alias)
  const key = 'bip353-authority:' + alias
  const rpc = async (args) => {
    const r = await authority.publish({ rail: 'owner', name, host, ...(automatic ? { automatic: true } : {}), ...args })
    if (r?.status === 'conflict') throw new DnsError('dns_busy')
    if (r?.status !== 'ok' || r.fqdn !== fqdn || r.uri === undefined) throw new DnsError('dns_unavailable')
    return r.uri
  }
  const checkName = (target) => {
    if (target !== fqdn) throw new DnsError('dns_busy')
  }
  async function read() {
    const state = await storage.get(key)
    if (!state) throw new DnsError('dns_busy')
    const value = await rpc({ checkOnly: true })
    const current = await digest(value)
    if (current !== state.current && current !== state.pending) throw new DnsError('dns_busy')
    if ('pending' in state) await storage.put(key, { current })
    return { value, current }
  }
  async function write(previous, uri) {
    const { current } = await read()
    if (current !== previous) throw new DnsError('dns_busy')
    // A lost receipt may mean either version is live. Resolve it from both
    // authorities before trying the latest owner intent, including withdrawal.
    const pending = await digest(uri)
    await storage.put(key, { current, pending })
    if ((await rpc({ checkOnly: false, previous, uri })) !== uri) throw new DnsError('dns_unavailable')
    await storage.put(key, { current: pending })
    return pending
  }
  return {
    ttl: 60,
    automatic,
    async enroll(state) {
      if (state.alias !== alias) throw new DnsError('dns_busy')
      if (await storage.get(key)) return
      if (automatic && (state.target || state.offer || state.dns?.uri !== null)) throw new DnsError('dns_busy')
      // Check the durable owner intent before an alarm can rotate or withdraw it.
      if ((await digest(state.dns?.uri)) !== initial) throw new DnsError('dns_busy')
      const live = await rpc({ checkOnly: true })
      if (live !== state.dns.uri) throw new DnsError('dns_busy')
      await storage.transaction(async (tx) => {
        if (!(await tx.get(key))) await tx.put(key, { current: initial })
      })
    },
    async getRecord(target) {
      checkName(target)
      const { value, current } = await read()
      return value === null ? [] : [{ id: current, value, ours: true }]
    },
    createRecord(target, value) {
      checkName(target)
      return write(null, value)
    },
    updateRecord(id, target, value) {
      checkName(target)
      return write(id, value)
    },
    deleteRecord(id) {
      return write(id, null)
    },
  }
}
