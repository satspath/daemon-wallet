import * as sdk from '@satspath/wasm/signed-profile'
import { createWalletAdapter } from '@satspath/wasm/wallet'
import { initSync, Bip353Resolver, canonical_profile_json, verify_signed_profile } from '@satspath/wasm/signed-profile'
import { hex, base64urlnopad } from '@scure/base'

declare const __VERIFIER_SHA256__: string
const scope = self as unknown as DedicatedWorkerGlobalScope
let started = false
let serial = 0
let pending: ((data: ArrayBuffer | null) => void) | undefined

// The SDK requests one wire packet at a time. The parent supplies DNS and fixed operator
// response bytes. Proof building, signatures and consensus stay in the SDK.
Object.assign(scope, {
  async dnsPacket(request: Request) {
    const operator = request.method === 'GET' && request.url === 'https://arkade.computer/v1/info'
    const google = request.method === 'GET' && request.url.startsWith('https://dns.google/dns-query?dns=')
    if (!operator && !google && !(request.method === 'POST' && request.url === 'https://cloudflare-dns.com/dns-query'))
      throw Error()
    const packet = operator
      ? new Uint8Array()
      : google
        ? base64urlnopad.decode(new URL(request.url).searchParams.get('dns')!)
        : new Uint8Array(await request.arrayBuffer())
    if (request.signal.aborted || packet.length > 256 || pending) throw Error()
    return new Promise<Response>((resolve, reject) => {
      const abort = () => {
        pending = undefined
        reject(Error())
      }
      request.signal.addEventListener('abort', abort, { once: true })
      pending = (body) => {
        request.signal.removeEventListener('abort', abort)
        if (!body || request.signal.aborted) reject(Error())
        else
          resolve(
            new Response(body, {
              headers: { 'Content-Type': operator ? 'application/json' : 'application/dns-message' },
            }),
          )
      }
      scope.postMessage({ type: 'packet', id: ++serial, operator, google, packet })
    })
  },
})
scope.onmessage = async ({ data }) => {
  if (started) {
    if (data?.type === 'answer' && data.id === serial && pending) {
      const reply = pending
      pending = undefined
      reply(data.body instanceof ArrayBuffer && data.body.byteLength <= 65535 ? data.body : null)
    }
    return
  }
  started = true
  try {
    const { bytes, operation, input } = data
    if (
      !(bytes instanceof ArrayBuffer) ||
      bytes.byteLength > 8 * 1024 * 1024 ||
      typeof input !== 'string' ||
      input.length > 131072
    )
      throw Error()
    if (hex.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))) !== __VERIFIER_SHA256__) throw Error()
    initSync({ module: bytes })
    if (operation === 'prepare') {
      const value = await createWalletAdapter(sdk).prepare(JSON.parse(input))
      scope.postMessage({ type: 'result', value })
    } else if (operation === 'profile') scope.postMessage({ type: 'result', value: verify_signed_profile(input) })
    else if (operation === 'verifiedProfileBytes') {
      if (verify_signed_profile(input) !== true) throw Error()
      const parsed: unknown = JSON.parse(input)
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        Array.isArray(parsed) ||
        !Object.prototype.hasOwnProperty.call(parsed, 'profile')
      )
        throw Error()
      const profileJson = JSON.stringify((parsed as { profile: unknown }).profile)
      if (typeof profileJson !== 'string') throw Error()
      scope.postMessage({ type: 'result', value: canonical_profile_json(profileJson) })
    } else if (
      operation === 'alias' &&
      /^[a-z0-9-]{1,63}@(?:(?:ark\.)?(?:daemon\.)?|daemon\.ark\.)satspath\.com$/.test(input)
    ) {
      const resolver = new Bip353Resolver()
      try {
        scope.postMessage({ type: 'result', value: await resolver.resolve_alias_async(input) })
      } finally {
        resolver.free()
      }
    } else throw Error()
  } catch (error) {
    scope.postMessage({
      type: 'failure',
      code: typeof error === 'object' && error && 'code' in error ? error.code : 'worker_error',
    })
  }
}
