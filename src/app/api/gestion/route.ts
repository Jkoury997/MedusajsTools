import { NextRequest, NextResponse } from 'next/server';
import { getEm } from '@/lib/db';
import { PickingSession } from '@/lib/entities';
import { getAllPaidOrders, getShippingOptionCodeMap, isCashPayment, isMercadoLibreOrder } from '@/lib/medusa';
import { classifyOrder } from '@/lib/shipping';
import { pickOrderSession, isFaltanteOpen } from '@/lib/order-session';

/**
 * Precio por unidad realmente PAGADO por el cliente: total de la línea (IVA y
 * descuentos incluidos) dividido por la cantidad. En pagos en efectivo la
 * exención pone las tax lines en 0, así que el total ya viene sin IVA — no hay
 * que special-casear. `unit_price` es el precio base SIN IVA: usarlo para el
 * voucher subcompensaba a los clientes que pagaron IVA (MP/transferencia).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function paidUnitPrice(medusaItem: any): number {
  if (!medusaItem) return 0;
  const qty = Number(medusaItem.quantity);
  const total = Number(medusaItem.total);
  if (qty > 0 && Number.isFinite(total)) return total / qty;
  return medusaItem.unit_price || 0;
}

// GET /api/gestion?tab=por-preparar|preparados|faltantes|por-enviar|enviados
export async function GET(req: NextRequest) {
  try {
    const tab = req.nextUrl.searchParams.get('tab') || 'por-preparar';

    const em = await getEm();

    // Obtener todos los pedidos pagados de Medusa
    const [allOrders, codeMap] = await Promise.all([getAllPaidOrders(), getShippingOptionCodeMap()]);

    // Sesiones (completadas + en progreso) SOLO de los pedidos en pantalla: antes
    // se traían todas las de la historia (con sus ítems) en cada carga.
    const allSessions = await em.find(
      PickingSession,
      { status: { $in: ['completed', 'in_progress'] }, orderId: { $in: allOrders.map((o: { id: string }) => o.id) } },
      { populate: ['items'] }
    );

    // Si un pedido tiene más de una sesión completada, manda la misma que usan
    // los botones de faltantes (ver pickOrderSession).
    const completedByOrder = new Map<string, PickingSession[]>();
    const inProgressSessionMap = new Map<string, any>();
    for (const s of allSessions) {
      if (s.status === 'completed') {
        const list = completedByOrder.get(s.orderId);
        if (list) list.push(s); else completedByOrder.set(s.orderId, [s]);
      } else if (s.status === 'in_progress') {
        inProgressSessionMap.set(s.orderId, s);
      }
    }
    const completedSessionMap = new Map<string, PickingSession>();
    for (const [orderId, list] of completedByOrder) {
      const picked = pickOrderSession(list);
      if (picked) completedSessionMap.set(orderId, picked);
    }

    // Clasificar pedidos
    const results: any[] = [];

    for (const order of allOrders) {
      const completedSession = completedSessionMap.get(order.id);
      const inProgressSession = inProgressSessionMap.get(order.id);
      const fulfillmentStatus = order.fulfillment_status || 'not_fulfilled';

      // Clasificación única del envío (por tipo de la opción y, si no, por nombre)
      const shippingMethod = order.shipping_methods?.[0];
      const shippingName = shippingMethod?.name || '';
      const shippingCategory = classifyOrder(order, codeMap);
      const isExpress = shippingCategory === 'express';
      // Retiro en tienda ya no se usa (no hay más tiendas). Los pedidos viejos
      // con ese método quedan en Medusa como preparados: se tratan como ya
      // enviados, para que nunca vuelvan a "Por enviar".
      const isLegacyStorePickup = shippingCategory === 'store_pickup';
      const customerPhone = order.shipping_address?.phone || order.billing_address?.phone || order.customer?.phone || null;
      const cashPayment = isCashPayment(order);

      // Timestamps reales de despacho (para agrupar la tab Enviados por fecha).
      const fulfillments: { shipped_at?: string | null; delivered_at?: string | null }[] = order.fulfillments || [];
      const shippedAt = fulfillments.map((f) => f.shipped_at).filter(Boolean).sort().pop() || null;
      const deliveredAt = fulfillments.map((f) => f.delivered_at).filter(Boolean).sort().pop() || null;

      const orderData: Record<string, any> = {
        id: order.id,
        displayId: order.display_id,
        email: order.email,
        total: order.total,
        createdAt: order.created_at,
        customerName: order.customer?.first_name && order.customer?.last_name
          ? `${order.customer.first_name} ${order.customer.last_name}`
          : order.shipping_address?.first_name && order.shipping_address?.last_name
            ? `${order.shipping_address.first_name} ${order.shipping_address.last_name}`
            : order.email || order.customer?.email || 'Sin nombre',
        address: order.shipping_address
          ? `${order.shipping_address.address_1}, ${order.shipping_address.city}`
          : null,
        province: order.shipping_address?.province || null,
        fulfillmentStatus,
        shippingMethod: shippingName || null,
        isExpress,
        itemCount: (order.items || []).reduce((sum: number, item: any) => sum + (item.quantity || 0), 0),
        customerPhone,
        isCashPayment: cashPayment,
        // Mercado Libre: indica si la orden viene de ML para mostrar badge y etiqueta
        isMercadoLibre: isMercadoLibreOrder(order),
        mlShipmentId: order.metadata?.ml_shipment_id || null,
        mlOrderId: order.metadata?.ml_order_id || null,
        mlShipmentStatus: order.metadata?.ml_shipment_status || null,
        mlTrackingNumber: order.metadata?.ml_tracking_number || null,
        // Para la tab Enviados: fecha real de despacho + DNI de quien retira.
        shippedAt,
        deliveredAt,
        dni: order.shipping_address?.metadata?.dni || null,
        session: completedSession ? {
          totalRequired: completedSession.totalRequired,
          totalPicked: completedSession.totalPicked,
          totalMissing: completedSession.totalMissing,
          packed: completedSession.packed,
          packedAt: completedSession.packedAt,
          userName: completedSession.userName,
          completedAt: completedSession.completedAt,
          durationSeconds: completedSession.durationSeconds,
          faltanteResolution: completedSession.faltanteResolution,
          faltanteResolvedAt: completedSession.faltanteResolvedAt,
          faltanteNotes: completedSession.faltanteNotes,
          voucherCode: completedSession.voucherCode,
          voucherValue: completedSession.voucherValue,
          missingItems: completedSession.items.getItems()
            .filter((i: any) => {
              const missing = i.quantityMissing || 0;
              const received = i.quantityReceived || 0;
              // Solo mostrar items que aún no fueron recibidos completamente
              return missing > 0 && received < missing;
            })
            .map((i: any) => {
              const medusaItem = order.items?.find((oi: any) => oi.id === i.lineItemId);
              const remaining = (i.quantityMissing || 0) - (i.quantityReceived || 0);
              return {
                lineItemId: i.lineItemId,
                sku: i.sku,
                barcode: i.barcode,
                // external_id del producto = código que se muestra; cae a sku de variante.
                externalId: medusaItem?.variant?.product?.external_id || i.sku || null,
                color: medusaItem?.variant?.metadata?.color || null,
                size: medusaItem?.variant?.metadata?.size || null,
                quantityRequired: i.quantityRequired,
                quantityPicked: i.quantityPicked,
                quantityMissing: remaining,
                unitPrice: paidUnitPrice(medusaItem),
              };
            }) || [],
        } : null,
        // Info de sesión en progreso (para tab por-preparar)
        inProgressSession: inProgressSession ? {
          userName: inProgressSession.userName,
          totalRequired: inProgressSession.totalRequired,
          totalPicked: inProgressSession.totalPicked,
          progressPercent: inProgressSession.totalRequired > 0
            ? Math.round((inProgressSession.totalPicked / inProgressSession.totalRequired) * 100)
            : 0,
          startedAt: inProgressSession.startedAt,
        } : null,
      };

      switch (tab) {
        case 'por-preparar':
          // Pedidos no preparados: not_fulfilled o partially_fulfilled, sin sesión completada
          if (['not_fulfilled', 'partially_fulfilled'].includes(fulfillmentStatus) && !completedSession) {
            results.push(orderData);
          }
          break;

        case 'faltantes':
          // Pedidos con faltantes no resueltos (pending o esperando mercadería)
          if (completedSession && isFaltanteOpen(completedSession)) {
            results.push(orderData);
          }
          break;

        case 'por-enviar':
          // Pedidos fulfilled o partially_fulfilled, sin faltantes sin resolver, listos para enviar
          // (sin los retiros en tienda viejos)
          if (['fulfilled', 'partially_fulfilled'].includes(fulfillmentStatus) && completedSession) {
            if (!isFaltanteOpen(completedSession) && !isLegacyStorePickup) {
              results.push(orderData);
            }
          }
          break;

        case 'enviados':
          // Pedidos enviados (NO entregados):
          // 1. Envíos normales con status shipped/partially_shipped en Medusa
          // 2. Retiros en tienda viejos (en Medusa siguen en fulfilled)
          if (['shipped', 'partially_shipped'].includes(fulfillmentStatus)) {
            results.push(orderData);
          } else if (isLegacyStorePickup && ['fulfilled', 'partially_fulfilled'].includes(fulfillmentStatus)) {
            results.push(orderData);
          }
          break;
      }
    }

    // Ordenar: express primero, luego por fecha (más viejo primero)
    results.sort((a, b) => {
      if (a.isExpress && !b.isExpress) return -1;
      if (!a.isExpress && b.isExpress) return 1;
      return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
    });

    // Contar para badges
    const counts: Record<string, number> = { 'por-preparar': 0, faltantes: 0, 'por-enviar': 0, enviados: 0 };
    for (const order of allOrders) {
      const completedSession = completedSessionMap.get(order.id);
      const fs = order.fulfillment_status || 'not_fulfilled';

      // Retiro en tienda viejo (misma clasificación que el loop de arriba)
      const orderIsLegacyStorePickup = classifyOrder(order, codeMap) === 'store_pickup';

      // Cada badge usa EXACTAMENTE la misma condición que su lista en el switch
      // de arriba, para que el contador coincida con lo que se ve al entrar.
      // Importante: el faltante NO depende del fulfillment_status — un pedido con
      // sesión completada y faltante sin resolver cuenta aunque siga not_fulfilled.
      const hasUnresolvedFaltantes = !!completedSession && isFaltanteOpen(completedSession);

      if (['not_fulfilled', 'partially_fulfilled'].includes(fs) && !completedSession) {
        counts['por-preparar']++;
      }
      if (hasUnresolvedFaltantes) {
        counts.faltantes++;
      }
      if (['fulfilled', 'partially_fulfilled'].includes(fs) && completedSession && !hasUnresolvedFaltantes && !orderIsLegacyStorePickup) {
        counts['por-enviar']++;
      }
      if (['shipped', 'partially_shipped'].includes(fs) || (orderIsLegacyStorePickup && ['fulfilled', 'partially_fulfilled'].includes(fs))) {
        counts.enviados++;
      }
    }

    return NextResponse.json({ success: true, orders: results, counts });
  } catch (error) {
    console.error('[Gestion API] Error:', error);
    return NextResponse.json({ success: false, error: 'Error al cargar datos' }, { status: 500 });
  }
}
