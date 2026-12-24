// Reads payments to an address from Esplora-compatible servers. Only addresses are sent, never a
// descriptor. The server can delay a rotation or cause an early one. It cannot change a destination.
const TIMEOUT_MS = 10_000
const validCount = (n) => Number.isSafeInteger(n) && n >= 0
export const ESPLORA = ['https://mempool.space/api', 'https://blockstream.info/api']

/** @returns {{ used(address: string): Promise<boolean>, payments(address: string): Promise<{txid: string, sats: number, height: number | null}[]>, tip(): Promise<number> }} */
export function esploraChain({ urls = ESPLORA, fetchImpl = (...args) => fetch(...args) } = {}) {
  const get = async (path, read) => {
    for (const url of urls) {
      try {
        const response = await fetchImpl(url + path, { redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) })
        if (response.ok) return read(await response.json())
      } catch {
        // Try the next server.
      }
    }
    // An unreachable server must never look like an unused address.
    throw new Error('chain_unavailable')
  }
  return {
    used: (address) =>
      get(`/address/${address}`, ({ chain_stats: chain, mempool_stats: mempool }) => {
        if (!validCount(chain.tx_count) || !validCount(mempool.tx_count)) throw new Error()
        return chain.tx_count > 0 || mempool.tx_count > 0
      }),
    payments: (address) =>
      get(`/address/${address}/txs`, (txs) => {
        if (!Array.isArray(txs)) throw new Error()
        for (const { status } of txs) {
          if (typeof status.confirmed !== 'boolean' || (status.confirmed && !validCount(status.block_height)))
            throw new Error()
        }
        return txs
          .map((tx) => ({
            txid: tx.txid,
            sats: tx.vout.reduce((sum, out) => sum + (out.scriptpubkey_address === address ? out.value : 0), 0),
            height: tx.status.confirmed ? tx.status.block_height : null,
          }))
          .filter((tx) => tx.sats > 0)
      }),
    tip: () =>
      get('/blocks/tip/height', (height) => {
        if (!validCount(height)) throw new Error()
        return height
      }),
  }
}
