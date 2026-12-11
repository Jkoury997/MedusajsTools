import { config } from './config';

/**
 * Crédito MK por lo que faltó en un pedido (11/12/2026, Jorge: "¿Querés que el
 * voucher pase a ser crédito MK en lugar de un código? si"). Lo emite Medusa
 * (`POST /admin/orders/:id/credito-faltante`, servicio `credito-faltante` del
 * backend): un crédito personal de la clienta (solo lo usa ella, el saldo que
 * no gasta le queda), vence a los 180 días, nunca más que el total del pedido,
 * uno por pedido, y Medusa se lo avisa por email y por WhatsApp (el bot, con
 * la plantilla `credito_faltante`). La respuesta dice si salió cada aviso.
 */

export interface AvisoCredito {
  estado: 'enviado' | 'sin_permiso' | 'sin_telefono' | 'no_configurado' | 'omitido' | 'fallo' | 'ya_avisado';
  mensaje: string;
}

export interface CreditoFaltante {
  created: boolean;
  code: string;
  amount: number;
  expires_at: string | null;
  link: string;
  email: AvisoCredito;
  whatsapp: AvisoCredito;
}

export type ResultadoCredito =
  | { ok: true; credito: CreditoFaltante }
  /** `sinRuta`: el Medusa todavía no tiene la ruta (deploy viejo). */
  | { ok: false; status: number; message: string; sinRuta: boolean };

export async function pedirCreditoFaltante(orderId: string, amount: number): Promise<ResultadoCredito> {
  const basic = Buffer.from(`${config.medusaSecretApiKey}:`).toString('base64');
  const res = await fetch(
    `${config.medusaBackendUrl}/admin/orders/${encodeURIComponent(orderId)}/credito-faltante`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Basic ${basic}` },
      body: JSON.stringify({ amount }),
      cache: 'no-store',
    },
  );
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }

  if (res.ok) return { ok: true, credito: body as CreditoFaltante };

  const message = (body as { message?: unknown } | null)?.message;
  // La ruta de Medusa contesta 404 con un mensaje propio ("No encontramos el
  // pedido."); un 404 sin ese mensaje es que la ruta no existe todavía.
  const sinRuta = res.status === 404 && message !== 'No encontramos el pedido.';

  return {
    ok: false,
    status: res.status,
    message: typeof message === 'string' && message ? message : `Medusa respondió ${res.status}`,
    sinRuta,
  };
}
