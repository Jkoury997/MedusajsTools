import { NextRequest, NextResponse } from 'next/server';
import { getEm } from '@/lib/db';
import { audit } from '@/lib/audit';
import { medusaRequest, invalidateOrdersCache } from '@/lib/medusa';
import { fulfillRemainingForOrder } from '@/lib/fulfillment';
import { requireRole } from '@/lib/session';
import { errorResponse } from '@/lib/http';
import { randomBytes } from 'crypto';
import { findOrderSession } from '@/lib/order-session';
import { actorFromSession } from '@/lib/actor';
import { withLock } from '@/lib/lock';
import { voucherPromotionBody } from '@/lib/voucher';
import { pedirCreditoFaltante, type AvisoCredito } from '@/lib/credito-faltante';

function generateVoucherCode(orderDisplayId: number): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let random = '';
  const bytes = randomBytes(6);
  for (let i = 0; i < 6; i++) {
    random += chars[bytes[i] % chars.length];
  }
  return `VOUCHER-${orderDisplayId}-${random}`;
}

// POST /api/gestion/faltantes/voucher - Compensar el faltante y resolverlo.
// Desde el 11/12/2026 la compensación es un Crédito MK de la clienta (lo emite
// Medusa y se lo avisa por email y WhatsApp: lib/credito-faltante.ts). Si el
// Medusa todavía no tiene esa ruta (deploy viejo), cae al voucher de promoción
// de antes (un solo uso, con vencimiento e IVA incluido). La ruta conserva el
// nombre "voucher" y los campos voucherCode / voucherValue de la sesión.
export async function POST(req: NextRequest) {
  try {
    const authSession = await requireRole('admin', 'ecommerce');
    const em = await getEm();
    const actor = await actorFromSession(em, authSession);
    const { orderId, value, notes } = await req.json();

    if (!orderId) {
      return NextResponse.json(
        { success: false, error: 'orderId y value son requeridos' },
        { status: 400 }
      );
    }

    // Validar value: número finito > 0 y <= 1.000.000 (rechaza negativos, strings, NaN)
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 1_000_000) {
      return NextResponse.json(
        { success: false, error: 'value debe ser un número mayor a 0 y menor o igual a 1.000.000' },
        { status: 400 }
      );
    }

    // Una compensación por pedido a la vez: dos toques (o dos personas) no crean dos.
    return await withLock(`pedido:${orderId}`, 'Ya se está generando el crédito de este pedido. Esperá unos segundos y actualizá.', async () => {
    // Obtener sesión (con items para poder armar el fulfillment con lo pickeado)
    const session = await findOrderSession(em, orderId, { populate: ['items'] });
    if (!session) {
      return NextResponse.json(
        { success: false, error: 'Sesión no encontrada' },
        { status: 404 }
      );
    }

    // Cierra el cumplimiento COMPLETO en Medusa: lo pickeado + los faltantes.
    // Los faltantes se compensan con el crédito (no se van a enviar) pero se
    // registran como cumplidos para que el pedido quede "Cumplido" en Medusa y
    // pase a "Por enviar", en vez de quedar parcial para siempre. Se cumple el
    // REMANENTE contra lo ya cumplido (p. ej. el parcial de lo pickeado creado
    // al completar el picking), así que es idempotente.
    async function ensureFulfillment(): Promise<{ created: boolean; error?: string }> {
      try {
        const targetByLineItem = new Map<string, number>();
        for (const it of session!.items.getItems()) {
          const totalQty = it.quantityPicked + (it.quantityMissing || 0);
          if (totalQty > 0) targetByLineItem.set(it.lineItemId, totalQty);
        }
        if (targetByLineItem.size === 0) return { created: false };
        await fulfillRemainingForOrder(orderId, targetByLineItem);
        session!.fulfillmentStatus = 'created';
        invalidateOrdersCache();
        return { created: true };
      } catch (fulfillError) {
        console.error('[Voucher] Error creating fulfillment:', fulfillError);
        session!.fulfillmentStatus = 'failed';
        return { created: false, error: fulfillError instanceof Error ? fulfillError.message : String(fulfillError) };
      }
    }

    // Idempotencia: si ya está resuelto, no crear otra compensación.
    // Pero igual aseguramos el fulfillment (puede haber quedado sin crear o fallado).
    if (session.faltanteResolution === 'voucher' || (session.voucherCode && session.voucherCode.length > 0)) {
      const fulfillment = await ensureFulfillment();
      await em.flush();
      const existingValue = session.voucherValue ?? 0;
      return NextResponse.json({
        success: true,
        giftCard: {
          id: session.voucherCode || '',
          code: session.voucherCode || '',
          value: existingValue,
          balance: existingValue,
        },
        voucherCode: session.voucherCode || '',
        voucherValue: existingValue,
        orderDisplayId: session.orderDisplayId,
        alreadyResolved: true,
        fulfillmentCreated: fulfillment.created,
        ...(fulfillment.error ? { fulfillmentError: fulfillment.error } : {}),
      });
    }

    const roundedValue = Math.round(value);
    let code = '';
    let tipo: 'credito' | 'promo' = 'credito';
    let avisos: { email: AvisoCredito; whatsapp: AvisoCredito } | null = null;
    let expiresAt: string | null = null;
    let promotionId: string | null = null;

    const credito = await pedirCreditoFaltante(orderId, roundedValue);
    if (credito.ok) {
      code = credito.credito.code;
      avisos = { email: credito.credito.email, whatsapp: credito.credito.whatsapp };
      expiresAt = credito.credito.expires_at;
    } else if (credito.sinRuta) {
      // Medusa sin la ruta nueva: el voucher de promoción de antes.
      tipo = 'promo';
      code = generateVoucherCode(session.orderDisplayId || 0);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const orderData = await medusaRequest<{ order: any }>(`/admin/orders/${orderId}?fields=currency_code`);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const promoData = await medusaRequest<{ promotion: any }>('/admin/promotions', {
        method: 'POST',
        body: voucherPromotionBody({
          code,
          value: roundedValue,
          currencyCode: orderData.order?.currency_code || 'ars',
          orderDisplayId: session.orderDisplayId || 0,
        }),
      });
      promotionId = promoData.promotion?.id ?? null;
    } else {
      return NextResponse.json({ success: false, error: credito.message }, { status: credito.status });
    }

    const etiqueta = tipo === 'credito' ? 'Crédito MK' : 'Voucher';

    // Actualizar sesión con la resolución.
    // Los campos estructurados son la fuente de verdad; la nota humana se mantiene por compat.
    session.voucherCode = code;
    session.voucherValue = roundedValue;
    session.faltanteResolution = 'voucher';
    session.faltanteResolvedAt = new Date();
    session.faltanteNotes = `${etiqueta}: ${code} - Valor: $${roundedValue}${notes ? ` - ${notes}` : ''}`;

    // Cerrar el cumplimiento COMPLETO en Medusa (el faltante va por el crédito).
    const fulfillment = await ensureFulfillment();
    await em.flush();

    // Audit log
    audit({
      action: 'item_missing',
      userName: actor.userName,
      userId: actor.userId,
      orderId,
      orderDisplayId: session.orderDisplayId,
      details: `${etiqueta} creado: ${code} por $${roundedValue}${fulfillment.created ? ' - Fulfillment creado' : ''}${avisos ? ` - WhatsApp: ${avisos.whatsapp.estado}, email: ${avisos.email.estado}` : ''}`,
      metadata: {
        resolution: 'voucher',
        tipo,
        promotionId,
        promotionCode: code,
        promotionValue: roundedValue,
        ...(avisos ? { whatsapp: avisos.whatsapp.estado, email: avisos.email.estado } : {}),
        fulfillmentCreated: fulfillment.created,
        ...(fulfillment.error ? { fulfillmentError: fulfillment.error } : {}),
        notes,
      },
    });

    // Datos para mandarlo a mano si el WhatsApp del bot no salió.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const orderData = await medusaRequest<{ order: any }>(
      `/admin/orders/${orderId}?fields=+shipping_address.*,+customer.*`
    ).catch(() => null);
    const order = orderData?.order;
    const customerName = order?.shipping_address?.first_name || order?.customer?.first_name || '';
    const phone = order?.shipping_address?.phone || '';

    return NextResponse.json({
      success: true,
      tipo,
      giftCard: {
        id: promotionId || code,
        code,
        value: roundedValue,
        balance: roundedValue,
      },
      expiresAt,
      avisos,
      customer: {
        name: customerName,
        phone,
      },
      voucherCode: code,
      voucherValue: roundedValue,
      orderDisplayId: session.orderDisplayId,
      fulfillmentCreated: fulfillment.created,
      ...(fulfillment.error ? { fulfillmentError: fulfillment.error } : {}),
    });
    });
  } catch (error) {
    return errorResponse(error);
  }
}
