# Pickup System — Marcela Koury

Sistema de pickeo / preparación de pedidos sobre **Next.js 16** (App Router, React 19),
**PostgreSQL + MikroORM** y proxy a **Medusa v2**. Flujo: picking → packing →
faltantes/vouchers → envío/entrega + panel admin. (El portal de tienda se sacó:
ya no hay tiendas. Las tablas `stores`, `store_deliveries` y `store_shipments`
quedan en la base con el historial.)

## Requisitos

- Node 22+
- PostgreSQL (instancia dedicada para este sistema)
- Un backend Medusa v2 accesible

## Variables de entorno (`.env.local`)

Todas son **obligatorias** (la app falla al arrancar si falta alguna; no hay defaults):

| Variable | Descripción |
|----------|-------------|
| `DATABASE_URL` | Conexión a Postgres, ej. `postgres://user:pass@host:5432/pickup` |
| `SESSION_SECRET` | Secreto para firmar las sesiones (HMAC). Largo y aleatorio. |
| `ADMIN_PIN` | PIN de administrador. |
| `MEDUSA_BACKEND_URL` | URL del backend Medusa. |
| `MEDUSA_SECRET_API_KEY` | API key (Basic) de Medusa. |
| `STATS_API_KEY` | API key de SOLO LECTURA para el dashboard externo. |
| `STATS_CORS_ORIGIN` | (opcional) Orígenes CORS permitidos, separados por coma. Sin valor = mismo origen. |

## Setup

```bash
npm install
# 1) Crear el schema en el Postgres dedicado
npm run db:setup
# 2) Levantar
npm run dev
```

## Arquitectura

- `src/lib/config.ts` — configuración validada (sin defaults).
- `src/lib/db.ts` — init de MikroORM (cache global + `em.fork()` por request).
- `src/lib/entities/*` — entidades (EntitySchema). `picking_items` es tabla hija de `picking_sessions`.
- `src/lib/session.ts` — `getSession` / `requireSession` / `requireRole` (HMAC, compare en tiempo constante).
- `src/lib/medusa.ts` — cliente de Medusa + cache de órdenes.
- `src/lib/shipping.ts` — clasificación de envíos **dinámica** por el nombre del método que envía Medusa.
- `src/proxy.ts` — auth (Next 16 renombró `middleware.ts` a `proxy.ts`): la `STATS_API_KEY` solo autoriza GET; las mutaciones requieren sesión; CORS por allowlist.
- `src/lib/shipping.ts` — tipo de envío por el `type.code` de la opción de Medusa y, si no se conoce, por el nombre.
- `src/lib/lock.ts` — candado de Postgres (cerrar ola, generar voucher): dos toques no hacen la acción dos veces.
- `src/lib/credito-faltante.ts` — pide a Medusa el Crédito MK por un faltante (Medusa lo avisa por email y WhatsApp).
- `src/lib/credito-mensaje.ts` — el mensaje de WhatsApp para mandar el crédito a mano si el bot no pudo.
- `src/lib/voucher.ts` — vouchers por faltante (respaldo si Medusa no tiene la ruta del crédito): un solo uso, vencen a los 180 días, IVA incluido.
- `src/lib/rate-limit.ts` — límite de PIN fallidos guardado en `audit_logs` (anda con varias instancias de Vercel).
- `src/components/ui/*` — design system (Button, Card, Badge, Input/PinInput, Alert, Spinner, Modal/ConfirmDialog, Tabs, AuthCard).

## Seguridad

- Sesiones HMAC en cookie httpOnly (picker, ecommerce y admin).
- PIN hasheado con HMAC + pepper (migración lazy de los sha256 heredados en el primer login).
- Roles: gestión (mutaciones) y `users` (write) exigen rol admin o ecommerce según la acción.
- Admins con usuario propio (rol `admin` en Usuarios): el historial queda con su nombre. El PIN maestro `ADMIN_PIN` sigue andando como "Admin (PIN maestro)".
- PIN fallidos: 10 por IP y 100 en total cada 15 minutos (`rate-limit.ts`). Quedan en Auditoría como "PIN incorrecto".
- Un usuario desactivado no puede seguir operando con la sesión que tenía abierta (`lib/actor.ts`).

## Scripts

| Script | Acción |
|--------|--------|
| `npm run dev` | Servidor de desarrollo |
| `npm run build` | Build de producción |
| `npm run lint` | ESLint |
| `npm run db:setup` | Crea/actualiza el schema de Postgres |
