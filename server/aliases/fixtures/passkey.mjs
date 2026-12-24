import { b64url } from '../v2.mjs'

const ORIGIN = 'https://daemon.satspath.com'
const RP_ID = 'daemon.satspath.com'
const enc = new TextEncoder()
const sha = async (b) => new Uint8Array(await crypto.subtle.digest('SHA-256', b))
const cat = (...p) => {
  const o = new Uint8Array(p.reduce((n, x) => n + x.length, 0))
  let i = 0
  for (const x of p) (o.set(x, i), (i += x.length))
  return o
}

/** Raw r||s → DER, as real authenticators sign. */
function rawToDer(raw) {
  const int = (b) => {
    let i = 0
    while (i < b.length - 1 && b[i] === 0) i++
    b = b.slice(i)
    if (b[0] & 0x80) b = cat(new Uint8Array([0]), b)
    return cat(new Uint8Array([0x02, b.length]), b)
  }
  const body = cat(int(raw.slice(0, 32)), int(raw.slice(32)))
  return cat(new Uint8Array([0x30, body.length]), body)
}

/** A minimal software passkey. */
export async function makeAuthenticator({ rpId = RP_ID, origin = ORIGIN } = {}) {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
  const credId = crypto.getRandomValues(new Uint8Array(16))
  const spki = new Uint8Array(await crypto.subtle.exportKey('spki', keys.publicKey))
  let counter = 0
  const rpHash = await sha(enc.encode(rpId))
  const clientData = (type, challenge) =>
    enc.encode(JSON.stringify({ type, challenge: b64url.encode(challenge), origin, crossOrigin: false }))
  const count = () => {
    counter += 1
    const c = new Uint8Array(4)
    new DataView(c.buffer).setUint32(0, counter)
    return c
  }
  return {
    id: b64url.encode(credId),
    create(challenge) {
      const authData = cat(rpHash, new Uint8Array([0x45]), count(), new Uint8Array(16), new Uint8Array([0, 16]), credId)
      return {
        credential: { id: b64url.encode(credId), publicKey: b64url.encode(spki), alg: -7 },
        clientDataJSON: b64url.encode(clientData('webauthn.create', challenge)),
        authenticatorData: b64url.encode(authData),
      }
    },
    async get(challenge, { flags = 0x05 } = {}) {
      const cd = clientData('webauthn.get', challenge)
      const authData = cat(rpHash, new Uint8Array([flags]), count())
      const raw = new Uint8Array(
        await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, cat(authData, await sha(cd))),
      )
      return {
        credentialId: b64url.encode(credId),
        clientDataJSON: b64url.encode(cd),
        authenticatorData: b64url.encode(authData),
        signature: b64url.encode(rawToDer(raw)),
      }
    },
  }
}
