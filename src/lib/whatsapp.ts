import { formatWhatsAppNumber } from './format';

/** URL de WhatsApp (wa.me) con un mensaje. */
export function buildWhatsAppUrl(phone: string, message: string): string {
  return `https://wa.me/${formatWhatsAppNumber(phone)}?text=${encodeURIComponent(message)}`;
}
