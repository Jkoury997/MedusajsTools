# MedusajsTools — sistema de picking de Marcela Koury

Guía para asistentes de IA. Leela antes de tocar nada: esta app la usa el
depósito todos los días y cada cierre de ola despacha pedidos reales.

## Qué es
App del depósito (Next.js 16, PWA, login por PIN) para preparar los pedidos de
la tienda (Medusa, repo `marcelakoury/medusa`): olas de picking → clasificación
en la mesa → cierre de ola (crea el fulfillment en Medusa, que da de alta el
envío en Correo) → faltantes (recepción o voucher) → despacho (shipment: Medusa
le avisa a la clienta) → entrega en fábrica. El admin de Medusa abre
`/pedido/:id` con el botón "Imprimir remito".

## Dónde corre
- Vercel, team "Apps", proyecto `medusajs-tools` (`medusajs-tools.vercel.app`).
  Deploy automático desde `main`. Es serverless: NADA de estado en memoria
  sirve para coordinar (cada pedido puede caer en otra instancia).
- Base propia: Postgres `Postgres-Picking`, dentro del proyecto Railway
  `medusa-prod`.
- Habla con Medusa con la secret API key (admin total) por `lib/medusa.ts`.

## Reglas y trampas
- **El schema NO se migra solo al deployar.** `npm run db:setup` lo actualiza a
  mano contra la base. Antes de sumar columnas/tablas, pensá si se puede
  evitar (ej. el límite de PIN usa `audit_logs`, los candados usan advisory
  locks de Postgres). Si hace falta, avisá que hay que correr `db:setup`.
- **Acciones que tocan Medusa y no se pueden repetir** (fulfillment, voucher,
  shipment): con `withLock` de `lib/lock.ts`. Cerrar una ola dos veces a la vez
  despachaba el mismo pedido dos veces y dejaba reservas de stock colgadas
  (ver `services/stock-control` en medusa).
- **Faltantes → Crédito MK** (desde el 11/12/2026, Jorge: "¿Querés que el voucher pase a ser crédito MK en lugar de un código? si"): `api/gestion/faltantes/voucher` le pide a Medusa `POST /admin/orders/:id/credito-faltante` (`lib/credito-faltante.ts`) y Medusa emite el crédito personal y lo avisa por email y WhatsApp (bot, plantilla `credito_faltante`). La app solo muestra el resultado de cada aviso; el botón de WhatsApp a mano (`lib/credito-mensaje.ts`) aparece solo si el del bot no salió. Si Medusa todavía no tiene la ruta (404 sin "No encontramos el pedido."), cae al voucher de promoción de siempre. Un código que empieza con `VOUCHER-` es un voucher viejo; si no, es un Crédito MK.
- **Vouchers** (`lib/voucher.ts`): un solo uso SIEMPRE (`limit: 1`), SIN
  vencimiento (Jorge, 11/12/2026: "es sin vencimiento el voucher pero el unico
  uso tiene que ser siempre") e IVA incluido (`is_tax_inclusive`). Los viejos
  (antes del 11/12) no tenían tope y Medusa no contó sus usos (`used` en 0): el
  botón de Admin → Faltantes busca los usos en los pedidos no cancelados y da
  de baja (`status: inactive`) los que ya se usaron. El valor se calcula con lo
  que la clienta pagó con IVA. No se atan al email (Medusa compara letra por
  letra y solo cuando el carrito ya tiene el email).
- **Métricas de picking por olas** (`lib/wave-stats.ts`, desde el 11/12/2026;
  Jorge: "las metricas de picking las esta tomando todas mal porque ahora es
  por olas"): al cerrar una ola, cada pedido se guarda como PickingSession
  completada SIN duración y a nombre de quien cerró. Esas sesiones NO se
  miden: las olas se miden enteras (recolección = `pickingStartedAt` →
  `sortingStartedAt`; clasificación = hasta el último `readyAt`) y por persona
  con la auditoría (`wave_pick` con `metadata.qty`, `wave_sort` = 1 unidad;
  el tiempo de la ola se reparte según las unidades de cada una). Las sesiones
  de ola se reconocen por estar en una ola cerrada y no tener `durationSeconds`.
  Lo usan `/api/picking/history` (Admin → Historial), `/api/picking/users/:id`
  (tarjetas de Usuarios, 90 días) y `/api/stats/picking` (`waves`).
- **Quién hizo algo** sale de la sesión (`lib/actor.ts`), nunca del body.
- **PIN**: `lib/pin-auth.ts` es el único lugar que identifica por PIN (login y
  entrega en fábrica), siempre con el límite de `lib/rate-limit.ts`. No hay
  pantalla para que un usuario cambie su PIN: lo cambia un admin en Usuarios.
- **Tipo de envío** (`lib/shipping.ts`): primero el `type.code` de la opción de
  Medusa, después el nombre. Un código nuevo se suma en
  `SHIPPING_CODE_CATEGORY` o con la variable `SHIPPING_TYPE_GROUPS`.
- Next 16: el archivo de auth es `src/proxy.ts` (ex `middleware.ts`). Las
  páginas y rutas con datos de clientas además chequean la sesión adentro (la
  versión 16.1.6 tenía formas conocidas de saltear el middleware).
- **MCP de agentes de Medusa** (`/api/agentes/*`, desde el 11/12/2026): solo
  lectura, con su propia llave `AGENTES_API_KEY` (Bearer; vacía = nadie entra),
  chequeada en `src/proxy.ts` y en cada handler (`lib/agentes-auth.ts`).
  `GET /api/agentes/deposito?dias=7`: olas abiertas, pedidos armándose,
  faltantes y operarios. Nunca devuelve el código de un crédito o voucher (se
  puede usar en la tienda) ni datos de clientas: solo tipo y monto.
  Desde el 11/12/2026 también `olas_medidas` (resumen, cada ola cerrada y por
  persona, de `lib/wave-stats.ts`) y `operarios` cuenta SOLO el picking suelto
  (los pedidos de una ola se miden en la ola).
- `docs/historico/`: planes y auditorías de mayo–junio 2026. No describen el
  estado actual.

## Verificación
- `npx tsc --noEmit` + `npx next build`.
- No hay tests automáticos en el repo. Para probar contra una base real:
  Postgres descartable + `npm run db:setup` + `next start` con un Medusa de
  mentira (así se probaron el candado, el límite de PIN y el voucher el
  11/12/2026).

## Bitácora
- **2026-12-11** — `/api/agentes/deposito` suma las olas medidas enteras
  (Claude, rama `claude/project-thread-y5jbey`; Jorge: "sumalo siempre tenes
  que agregar las cosas al mcp porque lo usan"): `olas_medidas` con
  `loadWaveStats` y `operarios` sin los pedidos de olas (contaban a nombre de
  quien cerraba la ola y sin tiempo). Lo lee el MCP de Medusa
  (`deposito_olas_cerradas`, medusa PR #MEDNUM). Sin tablas nuevas. Verificado
  con `tsc` y `next build`; sin probar contra una base.
- **2026-12-11** — Métricas de picking por olas (Claude, rama
  `claude/project-thread-2metjf`; Jorge: "las metricas de picking las esta
  tomando todas mal porque ahora es por holas"): NUEVO `lib/wave-stats.ts`;
  Historial muestra las olas (recolección, clasificación, por pedido, por
  unidad) y lo de cada persona en las olas; Usuarios muestra olas, unidades y
  tiempo por unidad de 90 días. Antes cada pedido de una ola contaba con 0 s y
  a nombre de quien cerró la ola. Probado contra un Postgres local con una ola
  de mentira (tiempos y reparto por persona). Sin tablas nuevas.
- **2026-12-11** — Vouchers sin vencimiento y de un solo uso siempre (Claude,
  rama `claude/project-thread-2metjf`; Jorge: "es sin vencimiento el voucher
  pero el unico uso tiene que ser siempre"): `lib/voucher.ts` ya no crea
  campaña con fecha de fin; el botón "Proteger vouchers" les saca el
  vencimiento a los que lo tienen y, en vez de dejarles un uso más, da de baja
  los que ya se usaron (los busca en los pedidos, de a ~1.000 por llamada).
  Revisado ese día desde el admin: 190 vouchers, 74 usados, una clienta reusó
  dos en el #4306.
- **2026-12-11** — Lectura para el MCP de agentes de Medusa, sección Depósito
  (Claude, rama `claude/project-thread-g7422y`; Jorge: "hace todos"): NUEVOS
  `app/api/agentes/deposito/route.ts` y `lib/agentes-auth.ts`, variable nueva
  `AGENTES_API_KEY` en Vercel (sin ella la ruta da 401). Sin tablas nuevas.
  Probado con `next start` contra un Postgres local. PR #92.
- **2026-12-11** — El faltante se compensa con Crédito MK (Claude, rama
  `claude/project-thread-2metjf`): NUEVOS `lib/credito-faltante.ts` y
  `lib/credito-mensaje.ts`; la ruta del voucher pide el crédito a Medusa
  (medusa #947) y cae al voucher de promoción si Medusa no tiene la ruta;
  Faltantes, Gestión y Despacho dicen "Crédito MK". Probado contra un Medusa de
  mentira (crédito, monto de más, sin ruta). PR #91.
- **2026-12-11** — Revisión completa y arreglos (Claude, rama
  `claude/project-thread-2metjf`): vouchers de un solo uso con vencimiento e
  IVA incluido + botón en Admin → Faltantes para proteger los viejos; Next
  16.1.6 → 16.5.1 (vulnerabilidades críticas) y `middleware.ts` → `proxy.ts`;
  candado al cerrar ola y al generar voucher; límite de PIN en la base; se
  sacó `PUT /api/picking/auth` (dejaba descubrir PIN ajenos) y la entrega en
  fábrica valida el PIN en el servidor; admins con usuario propio; tipo de
  envío por código; fuera mongoose y el script de migración desde Mongo.
