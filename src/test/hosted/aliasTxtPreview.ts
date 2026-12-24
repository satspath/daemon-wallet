import { ArkAddress, isBtcAddress } from '@arkade-os/sdk'

// Lab only. A hosted LNURL endpoint is not a BOLT12 offer. Never invent one.
// Recognize just the canonical form emitted here, not arbitrary payment URIs.
export function previewAliasTxt(onchainAddress: string, arkAddress: string) {
  const candidate = `bitcoin:${onchainAddress}?ark=${arkAddress}`
  const parsed = readAliasTxtPreview(candidate)
  if (parsed?.arkAddress !== arkAddress || parsed.onchainAddress !== onchainAddress) return null
  return candidate
}

export function readAliasTxtPreview(uri: string) {
  if (uri.length > 512 || /\s/.test(uri)) return null
  const match = /^bitcoin:(bc1[a-z0-9]+)\?ark=(ark1[a-z0-9]+)$/.exec(uri)
  if (!match) return null
  const [, onchainAddress, arkAddress] = match
  try {
    if (!isBtcAddress(onchainAddress) || ArkAddress.decode(arkAddress).encode() !== arkAddress) return null
    return { onchainAddress, arkAddress }
  } catch {
    return null
  }
}
