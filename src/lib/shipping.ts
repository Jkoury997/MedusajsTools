/**
 * Clasificación de envíos. Una única fuente de verdad para toda la app (olas,
 * gestión, pedido, stats, entrega, etiquetas).
 *
 * Primero por el TIPO de la opción de envío de Medusa (`type.code`, ej.
 * `fast_shipping`): no cambia si alguien renombra el método en el admin. Si la
 * opción no tiene un tipo conocido, por el NOMBRE del método (como antes). El
 * retiro en tienda ya no se usa (no hay más tiendas): la categoría queda para
 * reconocer los pedidos viejos con ese método.
 */
import { config } from './config';

export type ShippingCategory =
  | 'factory_pickup'
  | 'store_pickup'
  | 'express'
  | 'correo'
  | 'via_cargo'
  | 'expreso_cliente'
  | 'other';

const norm = (s?: string) =>
  (s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, ''); // sacar acentos

/**
 * Clasifica un método de envío por su nombre. El ORDEN importa: resuelve
 * ambigüedades (p. ej. "Vía Cargo a sucursal" es via_cargo, no retiro en tienda).
 */
export function classifyShippingName(name?: string): ShippingCategory {
  const n = norm(name);
  if (!n) return 'other';
  if (n.includes('fabrica')) return 'factory_pickup';
  if (n.includes('cargo')) return 'via_cargo';
  if (n.includes('expreso')) return 'expreso_cliente';
  if (n.includes('rapido') || n.includes('express')) return 'express';
  if (n.includes('correo')) return 'correo';
  if (n.includes('tienda') || n.includes('oficial') || n.includes('retiro') || n.includes('pickup'))
    return 'store_pickup';
  return 'other';
}

/**
 * `type.code` de la opción de envío de Medusa → categoría. Se puede extender o
 * pisar con la variable `SHIPPING_TYPE_GROUPS` (JSON) sin tocar código.
 */
export const SHIPPING_CODE_CATEGORY: Record<string, ShippingCategory> = {
  fast_shipping: 'express',
  shipping_address_classic: 'correo',
  correo_pickup: 'correo',
  via_cargo_customer: 'via_cargo',
  express_shipping_customer: 'expreso_cliente',
  pickup_factory: 'factory_pickup',
};

const CATEGORIES: ShippingCategory[] = [
  'factory_pickup', 'store_pickup', 'express', 'correo', 'via_cargo', 'expreso_cliente', 'other',
];

/** Mapa code→categoría efectivo: el de arriba pisado por la variable de entorno. */
function codeCategories(): Record<string, string> {
  return { ...SHIPPING_CODE_CATEGORY, ...config.shippingTypeGroups };
}

/** Categoría por `type.code`, o null si el code no se conoce. */
export function classifyShippingCode(code?: string | null): ShippingCategory | null {
  if (!code) return null;
  const mapped = codeCategories()[code];
  return mapped && (CATEGORIES as string[]).includes(mapped) ? (mapped as ShippingCategory) : null;
}

export interface ShippingMethodLike {
  name?: string | null;
  shipping_option_id?: string | null;
  shipping_option?: { type?: { code?: string | null } | null } | null;
}

/**
 * Categoría de un método de envío: por `type.code` (del propio método o del
 * mapa `shipping_option_id → code` de `getShippingOptionCodeMap`) y, si no se
 * conoce, por el nombre.
 */
export function classifyMethod(
  method: ShippingMethodLike | null | undefined,
  codeMap?: Record<string, string>,
): ShippingCategory {
  const code =
    method?.shipping_option?.type?.code ||
    (method?.shipping_option_id && codeMap ? codeMap[method.shipping_option_id] : undefined);
  return classifyShippingCode(code) || classifyShippingName(method?.name || undefined);
}

interface OrderLike {
  shipping_methods?: ShippingMethodLike[] | null;
}

/** Categoría de envío de una orden (toma el primer método). */
export function classifyOrder(order: OrderLike, codeMap?: Record<string, string>): ShippingCategory {
  return classifyMethod(order.shipping_methods?.[0], codeMap);
}

const CATEGORY_LABELS: Record<ShippingCategory, string> = {
  factory_pickup: 'Retiro en Fábrica',
  store_pickup: 'Retiro en Tienda',
  express: 'Envío Rápido',
  correo: 'Correo Argentino',
  via_cargo: 'Vía Cargo Sucursal',
  expreso_cliente: 'Expreso a Cargo del Cliente',
  other: 'Envío',
};


/** Etiqueta legible de un método (o null si no se reconoce). */
export function getShippingLabel(
  method: ShippingMethodLike | null | undefined,
  codeMap?: Record<string, string>,
): string | null {
  const cat = classifyMethod(method, codeMap);
  return cat === 'other' ? null : CATEGORY_LABELS[cat];
}
