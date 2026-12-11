// Texto del Crédito MK por un faltante, para mandarlo a mano por WhatsApp si el
// aviso del bot no salió (sin teléfono, bot caído…). Puro: lo usan las
// pantallas del navegador. El aviso automático es la plantilla
// `credito_faltante` del bot (ver lib/credito-faltante.ts).
export function mensajeCredito(name: string, displayId: number, value: number, code: string): string {
  return `Hola ${name || 'de nuevo'}! Te escribimos de Marcela Koury por tu pedido #${displayId}. Algunos artículos no estuvieron disponibles y no van en el envío. Para compensarte te dejamos $${value} de crédito para tu próxima compra en la tienda online. Tu código es *${code}* y lo usás en el checkout tocando "Usar mi crédito". Disculpá las molestias!`;
}
