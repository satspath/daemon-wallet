/*
 * Dedicated same-origin Web Worker whose response carries the narrow CSP:
 *   default-src 'none'; script-src 'wasm-unsafe-eval'
 *
 * It accepts only raw ArrayBuffer WASM bytes from the owning window, validates
 * message shape and the WebAssembly binary header/size bounds, compiles the
 * module without instantiating it, posts the WebAssembly.Module back, and
 * closes. It performs no network I/O and loads no external scripts.
 */
;(function () {
  'use strict'

  const PROTOCOL = 'satspath-wasm-compiler-v1'
  const REQUEST_KEYS = ['protocol', 'type', 'requestId', 'bytes']
  const MIN_WASM_BYTES = 8
  const MAX_WASM_BYTES = 8 * 1024 * 1024
  const WASM_MAGIC_AND_VERSION = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]

  let handled = false

  const isPlainObject = (value) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
    const proto = Object.getPrototypeOf(value)
    return proto === Object.prototype || proto === null
  }

  const hasExactKeys = (obj, expected) => {
    const keys = Object.keys(obj)
    if (keys.length !== expected.length) return false
    for (let i = 0; i < expected.length; i += 1) {
      if (!Object.prototype.hasOwnProperty.call(obj, expected[i])) return false
    }
    return true
  }

  const isValidRequestId = (value) => typeof value === 'string' && value.length > 0 && value.length <= 128

  const hasValidWasmHeader = (buffer) => {
    if (buffer.byteLength < MIN_WASM_BYTES || buffer.byteLength > MAX_WASM_BYTES) return false
    const header = new Uint8Array(buffer, 0, WASM_MAGIC_AND_VERSION.length)
    for (let i = 0; i < WASM_MAGIC_AND_VERSION.length; i += 1) {
      if (header[i] !== WASM_MAGIC_AND_VERSION[i]) return false
    }
    return true
  }

  const replyError = (requestId, code) => {
    self.postMessage({
      protocol: PROTOCOL,
      type: 'error',
      requestId,
      code,
    })
  }

  const closeWorker = () => {
    if (typeof self.close === 'function') self.close()
  }

  self.addEventListener('messageerror', () => {
    if (handled) return
    replyError(null, 'invalid_message')
  })

  self.addEventListener('message', (event) => {
    if (handled) return
    if (event.origin && (!self.location || event.origin !== self.location.origin)) return

    const data = event.data
    if (!isPlainObject(data)) {
      replyError(null, 'invalid_message')
      return
    }

    const requestId = isValidRequestId(data.requestId) ? data.requestId : null
    if (
      requestId === null ||
      !hasExactKeys(data, REQUEST_KEYS) ||
      data.protocol !== PROTOCOL ||
      data.type !== 'compile'
    ) {
      replyError(requestId, 'invalid_message')
      return
    }

    if (!(data.bytes instanceof ArrayBuffer) || !hasValidWasmHeader(data.bytes)) {
      replyError(requestId, 'invalid_bytes')
      return
    }

    if (typeof WebAssembly === 'undefined' || typeof WebAssembly.compile !== 'function') {
      handled = true
      replyError(requestId, 'wasm_unavailable')
      closeWorker()
      return
    }

    handled = true
    WebAssembly.compile(data.bytes).then(
      (module) => {
        if (!(module instanceof WebAssembly.Module)) {
          replyError(requestId, 'compile_failed')
          closeWorker()
          return
        }
        self.postMessage({
          protocol: PROTOCOL,
          type: 'compiled',
          requestId,
          module,
        })
        closeWorker()
      },
      () => {
        replyError(requestId, 'compile_failed')
        closeWorker()
      },
    )
  })
})()
