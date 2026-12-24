# Plan: «Create Alias» con rutas propias (sin llaves generadas por SatsPath)

## Objetivo

Daemon Wallet deja de ser «una wallet Arkade con alias» y pasa a ser la demostración de la
interoperabilidad de SatsPath: el usuario reclama `nombre@satspath.com` y publica **sus propias**
rutas de cobro. SatsPath nunca genera ni guarda llaves privadas de gasto.

- Cada ruta es opcional e independiente: on-chain, Lightning, Ark (próximamente).
- Basta con una sola ruta («solo tengo on-chain»).
- El QR de recepción es un BIP-21 unificado que cualquier wallet puede leer.

## Estado actual (por qué hoy no sirve)

| Pieza | Comportamiento actual | Archivo |
| --- | --- | --- |
| Onboarding | Solo «Create wallet» / «Restore wallet»; sin wallet no hay app | `src/App.tsx:169-180`, `src/screens/Init/Init.tsx` |
| Registro | Exige dirección Ark; on-chain exige Ark; LNURL exige on-chain | `src/lib/aliasClaim.ts:245-262` |
| On-chain | Solo `bc1p…` (la dirección de boarding de la propia wallet) | `isPilotBitcoinAddress`, `aliasClaim.ts:192` |
| Lightning | Solo LNURL de `arkade.money` | `isPilotLnurl`, `aliasClaim.ts:181` |
| Propiedad del alias | Firma Schnorr con la llave del contrato Ark de la wallet | `server/aliases/ownership.mjs` |
| Pubkeys del usuario | Solo `localStorage`, nunca se publican ni se usan | `aliasClaim.ts:433-586` |
| QR por alias | Compara el perfil con las direcciones de la wallet propia | `src/lib/aliasQr.ts` |

**Buena noticia:** el formato de perfil del SDK ya soporta lo que queremos
(`node_modules/@satspath/wasm/signed-profile/satspath_wasm.d.ts:73`):

- `Onchain`: `address`, `address_list[]`, `descriptor_hint`, `silent_payment_pubkey`
- `Lightning`: `lightning_address`, `lnurl`, `bolt12`, `receiver_pubkey`
- `Ark`: `server` + `pubkey` (+ `opaque_uri`)

El cambio está en la wallet y en el Worker, no en el protocolo.

## Estado (2026-12-20)

Decidido: el alias se controla con **passkey**. Implementado y probable en local (`pnpm start`):

| Pieza | Archivo | Estado |
| --- | --- | --- |
| Modelo y validación (descriptor → 20 direcciones, LN Address/LNURL, Ark, BIP-21) | `src/lib/externalAlias.ts` | Hecho, 18 tests |
| Servicio v2 con verificación WebAuthn (ES256/RS256), nonces de un uso, revisiones | `server/aliases/v2.mjs` | Hecho (`node --test server/aliases/v2.test.mjs`) |
| Adaptador para el Worker, Durable Object y límite por IP | `server/aliases/v2-worker.mjs`, `v2-worker.patch` | [Despliegue privado pendiente](satspath.md#passkey-aliases-v2) |
| Mock local del servicio | `plugins/vite-plugin-alias-mock.ts` | Hecho (código Founders local: `founders`) |
| Cliente passkey + sesión local | `src/lib/aliasControl.ts` | Hecho |
| Pantallas Create Alias / panel del alias / editar rutas | `src/screens/Alias/` | Hecho |
| Bienvenida: «Create alias» y «Ya tengo un alias» | `src/screens/Init/Init.tsx` | Hecho |

Pendiente:

- Aplicar y verificar el parche en el Worker privado, coordinar las reservas con el registro anterior y conectar
  LUD-16 ([lightning-delegation.md](./lightning-delegation.md)). Falta publicar TXT BIP-353 y perfil firmado + Nostr.
- Fase 5 (lado pagador): resolver perfiles sin Ark y elegir dirección de `address_list`.
- Test Playwright del flujo completo (necesita autenticador virtual de WebAuthn).
- Un usuario con wallet Arkade todavía no tiene acceso al panel del alias desde el dashboard.

## Decisiones que hay que tomar antes de programar

1. **¿Con qué se controla el alias?** Hoy lo controla la llave Ark de la wallet. Sin wallet hace
   falta otra «llave de control» para crear, editar y transferir el alias:
   - **Passkey (WebAuthn)** — recomendado para el piloto: funciona en móvil y escritorio, el
     usuario no maneja llaves, el servicio guarda solo la llave pública de la credencial.
   - **Llave Nostr propia** (NIP-07 / NIP-46 / Amber): más descentralizado, peor UX en móvil.
   - Nunca: pegar `nsec`, semillas ni llaves privadas.
2. **On-chain con descriptor:** recomendado **derivar en el dispositivo** una lista de direcciones
   (p. ej. 20) a partir del descriptor y publicar solo `address_list` + la primera en el TXT
   BIP-353. El descriptor/xpub **no se envía al servidor** (revelaría todo el historial).
   Alternativas: una sola dirección (simple, reutiliza dirección) o Silent Payments (el SDK aún
   no paga a `sp1…`).
3. **Verificación de rutas externas:** no exigir prueba de propiedad (BIP-322) en el piloto,
   igual que con una Lightning Address. A cambio, pantalla de revisión obligatoria y comprobación
   de formato, red y alcance del proveedor LNURL.
4. **¿Se mantiene la wallet Arkade?** Recomendado: «Create Alias» como acción principal y
   «Usar también una wallet» como secundaria, para no perder el flujo de pago SatsPath existente.

## Fases

### Fase 1 — Modelo y validación en el cliente

- Nuevo `src/lib/externalAlias.ts`:
  - Tipos `ExternalRoutes { onchain?, lightning?, ark? }` (al menos una).
  - Parser de descriptores `wpkh`/`tr` con `xpub`/`zpub` (`@scure/bip32`, `@scure/btc-signer`,
    ya son dependencias) y derivación de `address_list`.
  - Validación genérica de Lightning Address / LNURL (reutilizar `externalAddress` de
    `src/lib/externalLightning.ts` en vez de `isPilotLnurl`).
  - Ark: dirección `ark1…` o `server` + `pubkey` comprimida (reutilizar `validateCompressedPubkey`).
- Construcción del perfil `methods[]` desde esas rutas.
- Tests en `src/test/lib/externalAlias.test.ts`.

### Fase 2 — Servicio (Worker privado, entregado como patch)

El código del Worker no está en este repo; aquí solo viven módulos y patches (`server/aliases/`).

- `server/aliases/v2.mjs` + `v2-worker.mjs` + `v2-worker.patch` + tests:
  - `POST /api/aliases/v2/register`: nombre, dominio, rutas (cualquier subconjunto no vacío),
    registro de la llave de control (passkey). Sin exigir Ark ni LNURL de arkade.money.
  - `POST /api/aliases/v2/update`: cambio de rutas firmado por la llave de control
    (sustituye a la firma de `ownership.mjs` para estos alias).
  - Publicación: TXT BIP-353 on-chain, LUD-16 proxy al LNURL externo (ya existe en
    `external-lightning.patch`), perfil firmado + Nostr (ya existe).
- Mock de estos endpoints en desarrollo (plugin de Vite) para poder probar en `localhost`.

### Fase 3 — Onboarding «Create Alias»

- `Init.tsx`: botón principal **Create Alias**; «Create/Restore wallet» pasa a secundario.
- Nuevas pantallas en `src/screens/Init/Alias/`:
  1. Nombre + dominio (comprobar disponibilidad).
  2. Rutas: on-chain (descriptor o dirección), Lightning (dirección o LNURL),
     Ark (deshabilitado con «Próximamente»).
  3. Revisión: alias, cada destino completo, advertencia de privacidad.
  4. Crear passkey de control y reclamar.
  5. Éxito: QR + alias copiable.
- `App.tsx`: nuevo modo «solo alias» — sin `wallet.pubkey` pero con alias guardado, ir al
  panel del alias en lugar de `Pages.Init`.

### Fase 4 — Panel del alias y QR unificado

- Nueva página `AliasHome`: alias, rutas activas, editar rutas, compartir.
- Nuevo `src/lib/unifiedQr.ts`:
  - Solo on-chain: `bitcoin:<dirección>`
  - Solo Lightning: `lightning:<LNURL>`
  - Ambos: `bitcoin:<dirección>?lightning=<LNURL>` (BIP-21 unificado)
  - Alias visible bajo el QR; opción `satspath:alias` para wallets compatibles.
- Rotar la dirección on-chain del QR dentro de `address_list`.
- `aliasQr.ts`: verificar contra las rutas publicadas, no contra las direcciones de la wallet.

### Fase 5 — Lado pagador

- `satspathAuto.ts` / `satspath.ts`: aceptar perfiles sin Ark, elegir dirección de
  `address_list`, Lightning externo vía perfil firmado (ya cubierto para Blink; generalizar).
- Tests: perfil solo on-chain, solo Lightning, ambos.

### Fase 6 — Cierre

- i18n en/es/pt (hay test de paridad: `src/test/lib/i18n.parity.test.ts`).
- Actualizar `README.md` y `docs/satspath.md`.
- Playwright: flujo Create Alias completo contra el mock.

## Fuera de alcance por ahora

- Pagos a Ark sin wallet Ark (esperar al motor de swaps).
- Silent Payments.
- QR animado alternando rutas (las wallets pagadoras no lo interpretan de forma fiable;
  el BIP-21 unificado cubre el caso).

## Orden recomendado

Fase 1 → mock de Fase 2 → Fase 3 → Fase 4 (se puede probar todo en local) →
Fase 2 real en el Worker → Fase 5 → Fase 6.
