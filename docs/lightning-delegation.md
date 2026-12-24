# Delegación de Lightning Address (LUD-06 / LUD-16)

`nombre@satspath.com` responde con el objeto LNURL-pay de la wallet que el usuario eligió. La factura
y el pago van directos al proveedor: SatsPath no recibe, custodia ni reenvía fondos.

```
Wallet pagadora ── GET /.well-known/lnurlp/truja ──▶ Worker (routeV2)
                                                       │ ¿alias v1? → resolver v1 existente
                                                       ▼
                                            AliasV2 (Durable Object, v2.mjs)
                                                       │ destino principal → respaldo autorizado
                                                       ▼
                                            lightning.mjs: allowlist → DNS público → GET
                                                       │ https://blink.sv/.well-known/lnurlp/<usuario>
                                                       ▼
Wallet pagadora ◀── objeto del proveedor, validado y con todos sus campos
      │
      └── callback original ──▶ Blink ──▶ factura BOLT11 ──▶ pago directo
```

## Dos registros de alias

|                           | v1 (en producción)                         | v2 (esta implementación)                    |
| ------------------------- | ------------------------------------------ | ------------------------------------------- |
| Control del alias         | Llave Ark de la wallet                     | Passkey                                     |
| Cambiar destino Lightning | **SatsPath → Public keys → Payment rails** | **Editar rutas** en el panel del alias      |
| Delegación a Blink        | Ya funciona                                | Lista en el repo; el Worker aún no la sirve |

`truja@satspath.com` y `truja@daemon.satspath.com` son alias **v1**. v1 siempre tiene prioridad: un
registro v2 nunca puede tapar un alias existente.

## Piezas

| Pieza                                                 | Archivo                                  |
| ----------------------------------------------------- | ---------------------------------------- |
| Allowlist, selección, cliente LNURL, respuesta LUD-06 | `server/aliases/lightning.mjs`           |
| Validación de la respuesta de Blink (ya existía)      | `server/aliases/blink.mjs`               |
| Alias, passkey, auditoría, endpoints                  | `server/aliases/v2.mjs`                  |
| Conexión con el Worker, límites y apagado             | `server/aliases/v2-worker.mjs`           |
| HTTPS con IP validada, para Node                      | `server/aliases/pinned-fetch.mjs`        |
| Comprobación contra mainnet, sin pagar                | `scripts/check-lightning-delegation.mjs` |

Ruta publicada, firmada entera por la passkey:

```json
{ "lightning": { "address": "a@blink.sv", "fallback": "b@blink.sv", "enabled": false } }
```

`fallback` es opcional y solo se consulta si el principal falla **antes** de responder al pagador.
`enabled` solo se guarda cuando es `false`. No hace falta migrar datos: son campos opcionales nuevos.

## Seguridad

- **Metadata:** se devuelve la misma cadena, con espacios incluidos. El `description_hash` de la
  factura compromete esos caracteres exactos. No se modifica ni se firma ninguna factura.
- **SSRF:** la única URL posible es `https://<proveedor aprobado>/.well-known/lnurlp/<usuario>`. No se
  siguen redirecciones. Límites: 16 KB y 4 s por destino.
- **DNS rebinding:** en Node, la IP se valida dentro de la propia conexión. Un Worker no puede fijar la
  IP: allí se comprueban A y AAAA antes, y protegen además la allowlist, TLS y la falta de red privada.
- **Cambios de destino:** passkey con verificación de usuario, nonce de un solo uso y número de
  revisión. La pantalla muestra «Ahora» y «Después de firmar» antes de pedir la passkey.
- **Auditoría:** una entrada `audit:<alias>:<revisión>` por cambio, con las rutas anteriores y nuevas.
- **Ciclos:** ningún destino puede estar bajo `satspath.com`.
- **Propiedad:** que un destino responda no prueba de quién es. La interfaz lo dice así.
- La consulta pública de un alias no muestra el respaldo ni las rutas desactivadas.

Para aprobar otro proveedor, añade a `PROVIDERS` su dominio y un validador que fije los hosts de su
callback, y actualiza `LIGHTNING_PROVIDERS` en `src/lib/externalAlias.ts` (un test compara ambos).

## Despliegue

El código del Worker es privado y no está en este repositorio. Estos pasos **no se han probado sobre
él**. Despliega el Worker antes que la interfaz: un push a `master` publica la wallet automáticamente.

1. Copia `lightning.mjs`, `v2.mjs`, `v2-worker.mjs`, `blink.mjs` y `external.mjs` junto al Worker.
2. En `index.mjs`, exporta el Durable Object:

   ```js
   import { createAliasV2 } from './v2-worker.mjs'
   import { checkPublic } from './external.mjs'
   import { providerRequest } from './routes.mjs'
   export const AliasV2 = createAliasV2({
     checkHost: (host) => checkPublic(host, providerRequest, fetch),
     takenInV1,
   })
   ```

3. Escribe `takenInV1(env, name, domain)`. Debe devolver `true` para **todo** nombre que v1 sirva o
   reserve: filas del registro (`slot(env, name, domain).railsSnapshot()`), `isProtectedName` y las
   instancias antiguas del daemon. Si no puede leer el registro, debe lanzar un error.
4. En `worker.mjs`, al principio de `fetch`, antes de las rutas actuales:

   ```js
   const v2 = await routeV2(request, env, { takenInV1 })
   if (v2) return v2
   ```

5. En los registros v1 (`/api/aliases/register`, `/api/aliases/founders` y transferencias), responde
   `409` si `await takenInV2(request, env, name, domain)`, antes de reservar. **Sin este paso, un
   registro v1 posterior podría quedarse con los pagos de un alias v2.**
6. En `wrangler.toml`, con un `namespace_id` y un `tag` de migración libres:

   ```toml
   [[durable_objects.bindings]]
   name = "ALIAS_V2"
   class_name = "AliasV2"

   [[migrations]]
   tag = "alias-v2"
   new_sqlite_classes = ["AliasV2"]

   [[ratelimits]]
   name = "ALIAS_V2_LIMIT"
   namespace_id = "49176"
   simple = { limit = 120, period = 60 }

   [vars]
   LIGHTNING_DELEGATION = "off"
   ```

   Guarda `FOUNDERS_CODE` como secreto. Sin él no se pueden registrar alias v2 en `@satspath.com`.

7. Despliega con el flag en `off` y ejecuta los tests del Worker. Nada debe cambiar.
8. Cambia el flag a `on`, registra un alias de prueba y compruébalo:

   ```
   node scripts/check-lightning-delegation.mjs destino@blink.sv prueba@daemon.satspath.com --invoice
   ```

## Registro separado de Arkade (compatibilidad con Phoenix)

Phoenix consulta primero `<nombre>.user._bitcoin-payment.<dominio>`. Si ese TXT existe sin una oferta
BOLT12 (`lno=`), se detiene con «oferta BOLT12 no válida» y no prueba LNURL. Si no existe, sigue con LNURL.
Los alias v1 publican ahí Arkade, su marcador de desactivado o el hash del perfil, y los tres casos fallan.

La solución mueve ese contenido a `<nombre>.user._bitcoin-payment.ark.<dominio>`, igual que Bitcoin usa
`btc.`. El nombre estándar queda libre.

- **Wallet:** consulta el nombre estándar y, solo si falla, el de `ark.`. Exige las mismas pruebas DNSSEC,
  de operador y de dirección. Solo para alias gestionados en `satspath.com` y `daemon.satspath.com`.
- **Servidor:** `replace.mjs` borra y crea el registro en un mismo lote de Cloudflare. Si encuentra un
  registro ajeno, duplicado o ausente, no escribe nada.
- **Interruptor:** `ARK_DNS_SPLIT`. Sin valor no cambia nada. Admite una lista de alias separados por comas
  (`truja@daemon.satspath.com`) o `on` para todos.

Orden de despliegue:

1. Publicar la wallet y `dns.mjs`. El relay debe aceptar `ark.` antes de mover ningún registro.
2. Esperar a que las wallets abiertas se actualicen. Una versión anterior no encontrará Arkade en los alias
   ya movidos.
3. Copiar `replace.mjs` al Worker privado. Revisar allí todo lo que lea o publique el nombre estándar, en
   especial `publish.mjs` con `mustExist`, el registro de alias nuevos y sus reintentos: este repositorio no
   contiene ese código. Tras registrar un alias, llamar a `replaceDns(env, row, row, dns)`.
4. Activar `ARK_DNS_SPLIT` con un solo alias y ejecutar `replaceDns(env, row, row, dns)` para él dentro de su
   Durable Object, sin otra operación pendiente. Es idempotente.
5. Esperar 5 minutos (TTL 300). Comprobar que Phoenix acepta la dirección escrita y que otra wallet SatsPath
   todavía puede pagarle por Arkade. Después, ampliar la lista o usar `on`.

Rollback: quitar el alias de `ARK_DNS_SPLIT` y repetir la llamada del paso 4. El registro vuelve al nombre
estándar. No retires antes la versión nueva de `replace.mjs`: la anterior no reconoce el nombre `ark.`.

Límites: otras wallets que lean Arkade en el nombre BIP-353 estándar dejarán de encontrarlo. El publicador
`authoritative` no tiene zonas `ark.` y rechaza este modo sin escribir. Los alias v2 no publican ese TXT.

## Apagado y rollback

- **Inmediato:** `LIGHTNING_DELEGATION = "off"`. Todas las peticiones vuelven al Worker actual. Los
  alias v2 dejan de resolver y de poder editarse, pero sus datos se conservan.
- **Completo:** `wrangler rollback` a la versión anterior. No borres la clase `AliasV2`: eliminaría los
  alias registrados.
- **Un solo alias:** su dueño desactiva «Recibir por Lightning» o firma otro destino.

Una wallet que ya recibió el callback anterior todavía puede completar ese pago.

## Primera transferencia en mainnet

La inicia una persona, desde una wallet distinta de la receptora.

1. `truja@daemon.satspath.com` ya delega en `trujasx@blink.sv`: envíale entre 1 y 100 sats.
2. Para `truja@satspath.com`, cambia antes el destino en <https://daemon.satspath.com>, con la wallet
   que registró el alias: guarda `trujasx@blink.sv` en **Lightning from another wallet**; en **Payment
   rails** elige `truja@satspath.com`, mantén Lightning activo, selecciona esa dirección y publica.
3. Comprueba que ambos resultados coinciden:

   ```
   node scripts/check-lightning-delegation.mjs trujasx@blink.sv truja@satspath.com --invoice
   ```

4. Envía entre 1 y 100 sats y confirma la llegada en Blink.

## Tests

```
node --test server/aliases/*.test.mjs
pnpm test:unit
```

El flujo completo con passkey virtual y el proveedor real es opcional y no paga nada:

```
LIVE_LIGHTNING=una@blink.sv LIVE_LIGHTNING_ALT=otra@blink.sv pnpm exec playwright test alias-lightning
```

## Limitaciones

- Solo Blink está aprobado en v2. Con un único proveedor, el respaldo no cubre una caída de Blink.
- La metadata nombra la cuenta de Blink. El pagador la ve, y una wallet que exija que coincida con el
  alias escrito rechazaría el pago. No se altera para evitarlo.
- **Phoenix rechaza los alias v1 escritos como dirección** hasta activar el registro separado de
  Arkade (ver arriba). Mientras tanto, el QR LNURL del alias evita esa consulta.
- Falta probar con varias wallets externas y completar una transferencia real.
- Quien controle la cuenta de Blink, o Blink mismo, controla los fondos recibidos allí.
