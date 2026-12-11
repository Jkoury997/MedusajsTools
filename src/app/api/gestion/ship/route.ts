import { NextRequest, NextResponse } from 'next/server';
import { medusaRequest, invalidateOrdersCache, getShippingOptionCodeMap } from '@/lib/medusa';
import { audit } from '@/lib/audit';
import { classifyMethod } from '@/lib/shipping';
import { requireRole } from '@/lib/session';
import { errorResponse } from '@/lib/http';
import { getEm } from '@/lib/db';
import { actorFromSession } from '@/lib/actor';

// POST /api/gestion/ship - Marcar pedido como enviado (crear shipment)
export async function POST(req: NextRequest) {
  try {
    const session = await requireRole('admin', 'ecommerce');
    const actor = await actorFromSession(await getEm(), session);
    const { orderId, orderDisplayId } = await req.json();

    if (!orderId) {
      return NextResponse.json(
        { success: false, error: 'orderId requerido' },
        { status: 400 }
      );
    }

    // Obtener el pedido con fulfillments e items de cada fulfillment y shipping methods
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const orderData = await medusaRequest<{ order: any }>(
      `/admin/orders/${orderId}?fields=+fulfillments.*,+fulfillments.items.*,+shipping_methods.*`
    );

    const order = orderData.order;
    const fulfillments = order.fulfillments || [];
    const fulfillmentStatus = order.fulfillment_status || '';
    const shippingMethod = order.shipping_methods?.[0];

    // Retiro en tienda ya no se usa (no hay más tiendas). Los pedidos viejos con
    // ese método no se despachan: crear el shipment le avisaría a la clienta.
    if (classifyMethod(shippingMethod, await getShippingOptionCodeMap()) === 'store_pickup') {
      return NextResponse.json(
        { success: false, error: 'Retiro en tienda ya no se usa: este pedido no se despacha' },
        { status: 400 }
      );
    }

    // Fulfillments que aún no se despacharon (con cumplimiento parcial un pedido
    // puede tener más de uno: lo pickeado + los faltantes recibidos).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pendingFulfillments = fulfillments.filter((f: any) => !f.shipped_at && !f.canceled_at);

    // Si ya está shipped o delivered en Medusa y no queda nada por despachar, no
    // hacer nada. 'partially_shipped' con fulfillments pendientes debe poder
    // completar el despacho (p. ej. reintento tras un fallo a mitad de camino).
    if (['shipped', 'partially_shipped', 'delivered'].includes(fulfillmentStatus) && pendingFulfillments.length === 0) {
      return NextResponse.json(
        { success: false, error: 'Este pedido ya fue enviado' },
        { status: 400 }
      );
    }

    if (pendingFulfillments.length === 0) {
      return NextResponse.json(
        { success: false, error: 'No hay fulfillments para enviar' },
        { status: 400 }
      );
    }

    // Para envíos normales: crear shipment en Medusa. Si hay más de un
    // fulfillment (cumplimiento parcial + faltantes recibidos) se despachan
    // todos juntos, pero el cliente recibe UNA sola notificación de envío.
    // Si algo ya se despachó antes (reintento), el cliente ya fue notificado.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let alreadyNotified = fulfillments.some((f: any) => !!f.shipped_at);
    for (const fulfillment of pendingFulfillments) {
      // Medusa v2 requiere items en el body del shipment (usando line_item_id, no fulfillment item id)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const shipmentItems = (fulfillment.items || []).map((item: any) => ({
        id: item.line_item_id,
        quantity: item.quantity,
      }));

      await medusaRequest(
        `/admin/orders/${orderId}/fulfillments/${fulfillment.id}/shipments`,
        {
          method: 'POST',
          body: { items: shipmentItems, no_notification: alreadyNotified },
        }
      );
      alreadyNotified = true;
    }

    invalidateOrdersCache();

    audit({
      action: 'order_ship',
      userName: actor.userName,
      userId: actor.userId,
      orderId,
      orderDisplayId: orderDisplayId || 0,
      details: `Pedido #${orderDisplayId || orderId} marcado como enviado`,
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    return errorResponse(error);
  }
}
