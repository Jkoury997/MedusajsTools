import { NextRequest, NextResponse } from 'next/server';
import { getEm } from '@/lib/db';
import { User, StoreDelivery } from '@/lib/entities';
import { audit } from '@/lib/audit';
import { medusaRequest, invalidateOrdersCache, getShippingOptionCodeMap } from '@/lib/medusa';
import { classifyMethod } from '@/lib/shipping';
import { requireSession } from '@/lib/session';
import { identifyByPin } from '@/lib/pin-auth';
import { getClientIp, isLoginBlocked, registerFailedLogin, blockedMessage } from '@/lib/rate-limit';
import { errorResponse } from '@/lib/http';

// POST /api/picking/deliver - Marcar como entregado un pedido de retiro en fábrica
export async function POST(req: NextRequest) {
  try {
    // Requiere sesión válida (estación logueada) y el PIN de quien entrega: en
    // una estación compartida el que entrega puede no ser el titular de la
    // sesión. El PIN se valida ACÁ (antes el navegador mandaba un userId que
    // cualquiera podía cambiar).
    await requireSession();
    const em = await getEm();
    const { orderId, orderDisplayId, pin } = await req.json();

    if (!orderId) {
      return NextResponse.json(
        { success: false, error: 'orderId es requerido' },
        { status: 400 }
      );
    }

    const ip = getClientIp(req);
    const limited = await isLoginBlocked(em, ip);
    if (limited.blocked) {
      return NextResponse.json({ success: false, error: blockedMessage(limited) }, { status: 429 });
    }
    const who = await identifyByPin(em, pin);
    if (!who) {
      await registerFailedLogin(em, ip, 'entrega en fábrica');
      return NextResponse.json({ success: false, error: 'PIN incorrecto' }, { status: 401 });
    }
    const userName = who.name;
    const actorRef: User | undefined = who.user;

    // Verificar que no se haya entregado ya
    const existing = await em.findOne(StoreDelivery, { orderId });
    if (existing) {
      return NextResponse.json(
        { success: false, error: `Este pedido ya fue entregado el ${existing.deliveredAt.toLocaleDateString('es-AR')} por ${existing.deliveredByName}` },
        { status: 400 }
      );
    }

    // Marcar como delivered en Medusa
    let delivered = false;
    let deliverError = '';

    try {
      // Obtener el pedido con fulfillments y shipping methods
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const orderData = await medusaRequest<{ order: any }>(
        `/admin/orders/${orderId}?fields=+fulfillments.*,+shipping_methods.*`
      );

      const methods = orderData.order.shipping_methods || [];
      const method = methods[0];

      // Esta entrega es solo para retiro en fábrica (ya no hay tiendas).
      if (classifyMethod(method, await getShippingOptionCodeMap()) !== 'factory_pickup') {
        return NextResponse.json(
          { success: false, error: 'Solo se pueden entregar pedidos de retiro en fábrica' },
          { status: 403 }
        );
      }

      const order = orderData.order;
      const fulfillmentStatus = order.fulfillment_status || '';
      const fulfillments = order.fulfillments || [];

      console.log('[deliver] Order ID:', orderId);
      console.log('[deliver] Fulfillment status:', fulfillmentStatus);
      console.log('[deliver] Fulfillments count:', fulfillments.length);

      // Si ya está delivered, no hacer nada
      if (fulfillmentStatus === 'delivered') {
        console.log('[deliver] Pedido ya está delivered');
        delivered = true;
      } else if (fulfillments.length === 0) {
        deliverError = 'No hay fulfillments para marcar como entregado';
      } else {
        // Marcar cada fulfillment como delivered
        for (const fulfillment of fulfillments) {
          if (fulfillment.delivered_at) {
            console.log('[deliver] Fulfillment', fulfillment.id, 'ya está delivered');
            continue;
          }
          console.log('[deliver] Marcando fulfillment', fulfillment.id, 'como delivered');
          await medusaRequest(`/admin/orders/${orderId}/fulfillments/${fulfillment.id}/mark-as-delivered`, {
            method: 'POST',
            body: {},
          });
        }
        delivered = true;
      }
    } catch (error) {
      deliverError = error instanceof Error ? error.message : 'Error al marcar como entregado en Medusa';
      console.error('[deliver] Medusa error:', error);
    }

    // Si no se pudo marcar en Medusa, no permitir la entrega
    if (!delivered) {
      return NextResponse.json(
        { success: false, error: `No se pudo marcar como entregado en Medusa: ${deliverError}` },
        { status: 500 }
      );
    }

    // Registrar entrega (la tabla se llama store_deliveries por historia; las
    // entregas de fábrica van sin tienda).
    const delivery = em.create(StoreDelivery, {
      orderId,
      orderDisplayId: orderDisplayId || 0,
      storeId: '',
      storeName: '',
      deliveredBy: actorRef,
      deliveredByName: userName,
      deliveredAt: new Date(),
      shipmentCreated: delivered,
    });
    await em.persistAndFlush(delivery);

    // Invalidar cache de pedidos
    invalidateOrdersCache();

    // Audit log
    audit({
      action: 'order_deliver',
      userName,
      userId: actorRef ? actorRef.id : undefined,
      orderId,
      orderDisplayId,
      details: `Pedido #${orderDisplayId} entregado por ${userName} (retiro en fábrica)`,
      metadata: { delivered },
    });

    return NextResponse.json({
      success: true,
      delivery: {
        id: delivery.id,
        deliveredAt: delivery.deliveredAt,
        deliveredByName: delivery.deliveredByName,
        delivered,
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}
