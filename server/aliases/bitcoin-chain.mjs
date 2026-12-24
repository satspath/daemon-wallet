// Reads payments to an address from Esplora-compatible servers. Only addresses are sent, never a
// descriptor. The server can delay a rotation or cause an early one. It cannot change a destination.
const TIMEOUT_MS = 5000
// Public servers limit bursts. A slow one is not waited for: the next one is asked as well.
const HEDGE_MS = 2000
const REST_MS = 60_000
const validCount = (n) => Number.isSafeInteger(n) && n >= 0
export const ESPLORA = ['https://mempool.space/api', 'https://blockstream.info/api']

/** @returns {{ used(address: string): Promise<boolean>, payments(address: string): Promise<{txid: string, sats: number, height: number | null}[]>, tip(): Promise<number> }} */
export function esploraChain({
  urls = ESPLORA,
  fetchImpl = (...args) => fetch(...args),
  hedgeMs = HEDGE_MS,
  timeoutMs = TIMEOUT_MS,
} = {}) {
  // Servers that failed or were slow a moment ago are asked last.
  const restingUntil = new Map()
  const rest = (url) => restingUntil.set(url, Date.now() + REST_MS)
  const isResting = (url) => Number((restingUntil.get(url) ?? 0) > Date.now())

  const ask = async (url, read, abort) => {
    const timer = setTimeout(() => abort.abort(), timeoutMs)
    try {
      const response = await fetchImpl(url, { redirect: 'manual', signal: abort.signal })
      if (response.ok) return read(await response.json())
      await response.body?.cancel?.().catch(() => {})
      throw new Error('status')
    } finally {
      clearTimeout(timer)
    }
  }
  // Only lookups that stand alone race. A payment and the tip decide a rotation together, so they keep
  // the order of the list and change server only when one fails.
  const get = (path, read, race = false) =>
    new Promise((resolve, reject) => {
      const queue = race ? [...urls].sort((a, b) => isResting(a) - isResting(b)) : [...urls]
      const open = new Set()
      let done = false
      let timer
      const next = () => {
        clearTimeout(timer)
        if (done) return
        const url = queue.shift()
        if (!url) {
          // An unreachable server must never look like an unused address.
          if (!open.size) reject(new Error('chain_unavailable'))
          return
        }
        const abort = new AbortController()
        open.add(abort)
        if (race && queue.length)
          timer = setTimeout(() => {
            rest(url)
            next()
          }, hedgeMs)
        ask(url + path, read, abort).then(
          (value) => {
            if (done) return
            done = true
            clearTimeout(timer)
            open.delete(abort)
            for (const other of open) other.abort()
            resolve(value)
          },
          () => {
            open.delete(abort)
            if (done) return
            rest(url)
            next()
          },
        )
      }
      next()
    })
  return {
    used: (address) =>
      get(
        `/address/${address}`,
        ({ chain_stats: chain, mempool_stats: mempool }) => {
          if (!validCount(chain.tx_count) || !validCount(mempool.tx_count)) throw new Error()
          return chain.tx_count > 0 || mempool.tx_count > 0
        },
        true,
      ),
    payments: (address) =>
      get(`/address/${address}/txs`, (txs) => {
        if (!Array.isArray(txs)) throw new Error()
        return txs
          .map((tx) => {
            if (typeof tx?.txid !== 'string' || !Array.isArray(tx.vout) || typeof tx.status?.confirmed !== 'boolean')
              throw new Error()
            if (tx.status.confirmed && !validCount(tx.status.block_height)) throw new Error()
            const sats = tx.vout.reduce((sum, out) => {
              if (out?.scriptpubkey_address !== address) return sum
              if (!Number.isSafeInteger(out.value)) throw new Error()
              return sum + out.value
            }, 0)
            return {
              txid: tx.txid,
              sats,
              height: tx.status.confirmed ? tx.status.block_height : null,
            }
          })
          .filter((tx) => tx.sats > 0)
      }),
    tip: () =>
      get('/blocks/tip/height', (height) => {
        if (!validCount(height)) throw new Error()
        return height
      }),
  }
}
