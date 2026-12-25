// Input is a trusted offline export. Never infer the expected signer from DNS.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import init, { canonical_profile_json, verify_signed_profile } from '@satspath/wasm/signed-profile'

const wasm = new URL('satspath_wasm_bg.wasm', import.meta.resolve('@satspath/wasm/signed-profile'))
await init({ module_or_path: readFileSync(wasm) })

export function verifyPins(entries) {
  const pins = new Map()
  if (!Array.isArray(entries)) throw Error('invalid profile inventory')
  for (const { alias, arkDigest, identity, revision, signed } of entries) {
    const profile = signed?.profile
    if (!profile || typeof alias !== 'string' || pins.has(alias) ||
        typeof arkDigest !== 'string' || !/^[0-9a-f]{64}$/.test(arkDigest) ||
        typeof identity !== 'string' || !/^0[23][0-9a-f]{64}$/.test(identity) ||
        !Number.isSafeInteger(revision) || revision < 1 || profile.sequence !== revision ||
        profile.alias !== alias || profile.identity_pubkey !== identity || profile.revoked !== false ||
        !Array.isArray(profile.methods) || profile.methods.length !== 1 ||
        profile.methods[0].type !== 'Lightning' || !verify_signed_profile(JSON.stringify(signed)))
      throw Error('untrusted hosted profile')
    const bytes = canonical_profile_json(JSON.stringify(profile))
    pins.set(alias, { arkDigest, hash: createHash('sha256').update(bytes).digest('hex') })
  }
  return Object.fromEntries(pins)
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(verifyPins(JSON.parse(readFileSync(0, 'utf8')))))
  } catch {
    console.error('invalid trusted profile inventory')
    process.exitCode = 1
  }
}
