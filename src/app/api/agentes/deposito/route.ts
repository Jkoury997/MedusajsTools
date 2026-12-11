import { NextRequest, NextResponse } from 'next/server';
import { getEm } from '@/lib/db';
import { PickingSession, PickingWave } from '@/lib/entities';
import { esAgenteAutorizado } from '@/lib/agentes-auth';
import { isFaltanteClosed, isFaltanteOpen, pickOrderSession } from '@/lib/order-session';
import { loadWaveStats, orderIdsFromWaves } from '@/lib/wave-stats';

/**
 * GET /api/agentes/deposito?dias=7 — lo que ve el MCP de agentes de Medusa
 * (sección Depósito, 11/12/2026; Jorge: "hace todos" sobre "ver qué pedidos
 * están en preparación, las olas y qué operario las tiene, y los faltantes y
 * vouchers"). SOLO LECTURA, con `AGENTES_API_KEY` (Bearer).
 *
 * Sin datos de clientas: los pedidos van por su número. De un faltante
 * compensado sale si fue Crédito MK o voucher y el monto, NUNCA el código
 * (se puede usar en la tienda).
 */

const ESTADO_OLA: Record<string, string> = {
  draft: 'armada, sin empezar',
  picking: 'juntando',
  sorting: 'clasificando en la mesa',
  ready: 'lista para cerrar',
  completed: 'cerrada (despachada)',
  cancelled: 'cancelada',
};

const ESTADO_FALTANTE: Record<string, string> = {
  pending: 'pendiente',
  waiting: 'esperando mercadería',
  voucher: 'compensado',
  resolved: 'resuelto',
};

const segundos = (desde?: Date | null, hasta?: Date | null) =>
  desde && hasta ? Math.max(0, Math.round((hasta.getTime() - desde.getTime()) / 1000)) : null;

export async function GET(req: NextRequest) {
  if (!esAgenteAutorizado(req)) {
    return NextResponse.json({ success: false, error: 'No autorizado' }, { status: 401 });
  }
  try {
    const diasRaw = Number(req.nextUrl.searchParams.get('dias'));
    const dias = Number.isFinite(diasRaw) && diasRaw >= 1 ? Math.min(Math.floor(diasRaw), 90) : 7;
    const ahora = new Date();
    const desde = new Date(ahora.getTime() - dias * 86_400_000);
    const em = await getEm();

    const [olasAbiertas, olasDelPeriodo, enCurso, completadas] = await Promise.all([
      em.find(
        PickingWave,
        { status: { $in: ['draft', 'picking', 'sorting', 'ready'] } },
        { populate: ['orders', 'lines'], orderBy: { createdAt: 'ASC' } },
      ),
      em.find(
        PickingWave,
        { $or: [{ completedAt: { $gte: desde } }, { cancelledAt: { $gte: desde } }] },
        { populate: ['orders'] },
      ),
      em.find(PickingSession, { status: 'in_progress' }, { orderBy: { startedAt: 'ASC' } }),
      em.find(
        PickingSession,
        { status: 'completed', completedAt: { $gte: desde } },
        { populate: ['items'] },
      ),
    ]);

    // Faltantes: también los de antes del período que siguen abiertos.
    const faltantesViejos = await em.find(
      PickingSession,
      {
        status: 'completed',
        totalMissing: { $gt: 0 },
        faltanteResolution: { $in: ['pending', 'waiting'] },
        completedAt: { $lt: desde },
      },
      { populate: ['items'], limit: 300, orderBy: { completedAt: 'DESC' } },
    );

    // Una sesión por pedido (la misma regla que la pantalla de Faltantes).
    const porPedido = new Map<string, PickingSession[]>();
    for (const s of [...completadas, ...faltantesViejos]) {
      const l = porPedido.get(s.orderId) ?? [];
      l.push(s);
      porPedido.set(s.orderId, l);
    }
    const sesiones = [...porPedido.values()]
      .map((l) => pickOrderSession(l))
      .filter((s): s is PickingSession => !!s);

    const olas = olasAbiertas.map((w) => {
      const lineas = w.lines.getItems();
      return {
        ola: w.displayNumber,
        estado: ESTADO_OLA[w.status] ?? w.status,
        mesa: w.stationId,
        armada_por: w.createdByName,
        creada: w.createdAt,
        juntando_desde: w.pickingStartedAt ?? null,
        clasificando_desde: w.sortingStartedAt ?? null,
        minutos_abierta: Math.round((ahora.getTime() - w.createdAt.getTime()) / 60000),
        pedidos: w.orders
          .getItems()
          .sort((a, b) => a.letter.localeCompare(b.letter))
          .map((o) => ({
            pedido: o.orderDisplayId,
            letra: o.letter,
            estado: o.status === 'ready' ? 'listo' : o.status === 'sorting' ? 'clasificando' : 'pendiente',
          })),
        unidades: {
          a_juntar: lineas.reduce((n, l) => n + l.quantityRequired, 0),
          juntadas: lineas.reduce((n, l) => n + l.quantityPicked, 0),
          faltan_en_la_recoleccion: lineas.reduce((n, l) => n + l.quantityShort, 0),
        },
      };
    });

    const armando = enCurso.map((s) => ({
      pedido: s.orderDisplayId,
      operario: s.userName,
      desde: s.startedAt,
      minutos: Math.round((ahora.getTime() - s.startedAt.getTime()) / 60000),
      unidades: { pedidas: s.totalRequired, juntadas: s.totalPicked },
    }));

    // Olas cerradas en el período, medidas enteras (lib/wave-stats.ts, 11/12/2026):
    // los pedidos de una ola quedan como sesión completada SIN duración y a
    // nombre de quien cerró la ola, así que no se miden como picking suelto.
    const [olasMedidas, deOlas] = await Promise.all([
      loadWaveStats(em, desde, ahora),
      orderIdsFromWaves(em, completadas.map((s) => s.orderId)),
    ]);

    // Por operario: solo el picking SUELTO (pedido por pedido) del período
    const operarios = new Map<
      string,
      { pedidos: number; unidades: number; faltantes: number; segundos: number; con_tiempo: number }
    >();
    for (const s of completadas) {
      if (deOlas.has(s.orderId)) continue;
      const quien = s.completedByName || s.userName || '(sin nombre)';
      const o = operarios.get(quien) ?? { pedidos: 0, unidades: 0, faltantes: 0, segundos: 0, con_tiempo: 0 };
      o.pedidos++;
      o.unidades += s.totalPicked;
      o.faltantes += s.totalMissing;
      const d = s.durationSeconds ?? segundos(s.startedAt, s.completedAt);
      if (d !== null && d > 0) {
        o.segundos += d;
        o.con_tiempo++;
      }
      operarios.set(quien, o);
    }

    const faltantes = sesiones
      .filter((s) => (s.totalMissing || 0) > 0)
      .map((s) => {
        const cerrado = isFaltanteClosed(s);
        const codigo = s.voucherCode || '';
        return {
          pedido: s.orderDisplayId,
          armado: s.completedAt ?? null,
          operario: s.completedByName || s.userName,
          unidades_faltantes: s.totalMissing,
          estado: cerrado
            ? s.faltanteResolution === 'resolved' && !codigo
              ? 'resuelto'
              : 'compensado'
            : ESTADO_FALTANTE[s.faltanteResolution || 'pending'] ?? 'pendiente',
          abierto: isFaltanteOpen(s),
          compensacion: codigo
            ? {
                tipo: codigo.toUpperCase().startsWith('VOUCHER-') ? 'voucher' : 'credito_mk',
                valor: s.voucherValue ?? null,
                cuando: s.faltanteResolvedAt ?? null,
              }
            : null,
          productos: s.items
            .getItems()
            .filter((i) => i.quantityMissing > 0)
            .map((i) => ({ sku: i.sku ?? null, faltan: i.quantityMissing, recibidas: i.quantityReceived })),
        };
      })
      .sort((a, b) => Number(b.abierto) - Number(a.abierto) || (b.pedido ?? 0) - (a.pedido ?? 0));

    const cerradas = olasDelPeriodo.filter((w) => w.status === 'completed');
    const durOlas = cerradas
      .map((w) => segundos(w.pickingStartedAt ?? w.createdAt, w.completedAt))
      .filter((d): d is number => d !== null && d > 0);

    return NextResponse.json({
      success: true,
      generado: ahora,
      dias,
      ahora: {
        olas_abiertas: olas.length,
        pedidos_en_olas: olas.reduce((n, o) => n + o.pedidos.length, 0),
        pedidos_armandose_sueltos: armando.length,
        faltantes_abiertos: faltantes.filter((f) => f.abierto).length,
      },
      olas,
      armando,
      periodo: {
        pedidos_armados: completadas.length,
        unidades_juntadas: completadas.reduce((n, s) => n + s.totalPicked, 0),
        pedidos_con_faltante: completadas.filter((s) => s.totalMissing > 0).length,
        unidades_faltantes: completadas.reduce((n, s) => n + s.totalMissing, 0),
        olas_cerradas: cerradas.length,
        olas_canceladas: olasDelPeriodo.filter((w) => w.status === 'cancelled').length,
        minutos_promedio_por_ola: durOlas.length
          ? Math.round(durOlas.reduce((a, b) => a + b, 0) / durOlas.length / 60)
          : null,
        compensado: {
          creditos_mk: faltantes.filter((f) => f.compensacion?.tipo === 'credito_mk').length,
          vouchers: faltantes.filter((f) => f.compensacion?.tipo === 'voucher').length,
          monto: faltantes.reduce((n, f) => n + (f.compensacion?.valor ?? 0), 0),
        },
      },
      olas_medidas: {
        resumen: {
          olas: olasMedidas.summary.waves,
          pedidos: olasMedidas.summary.orders,
          unidades_pedidas: olasMedidas.summary.unitsRequired,
          unidades_juntadas: olasMedidas.summary.unitsPicked,
          unidades_que_faltaron: olasMedidas.summary.unitsShort,
          precision_pct: olasMedidas.summary.accuracy,
          pedidos_por_ola: olasMedidas.summary.avgOrdersPerWave,
          minutos_recoleccion_por_ola: Math.round(olasMedidas.summary.avgPickSeconds / 6) / 10,
          minutos_clasificacion_por_ola: Math.round(olasMedidas.summary.avgSortSeconds / 6) / 10,
          minutos_total_por_ola: Math.round(olasMedidas.summary.avgTotalSeconds / 6) / 10,
          segundos_por_pedido: olasMedidas.summary.avgSecondsPerOrder,
          segundos_recoleccion_por_unidad: olasMedidas.summary.pickSecondsPerUnit,
          segundos_clasificacion_por_unidad: olasMedidas.summary.sortSecondsPerUnit,
          ola_mas_rapida_minutos: Math.round(olasMedidas.summary.fastestWaveSeconds / 6) / 10,
          ola_mas_lenta_minutos: Math.round(olasMedidas.summary.slowestWaveSeconds / 6) / 10,
        },
        olas: olasMedidas.waves.slice(0, 50).map((w) => ({
          ola: w.displayNumber,
          cerrada: w.completedAt,
          pedidos: w.orders,
          unidades_pedidas: w.unitsRequired,
          unidades_juntadas: w.unitsPicked,
          unidades_que_faltaron: w.unitsShort,
          minutos_recoleccion: Math.round(w.pickSeconds / 6) / 10,
          minutos_clasificacion: Math.round(w.sortSeconds / 6) / 10,
          minutos_total: Math.round(w.totalSeconds / 6) / 10,
        })),
        por_persona: olasMedidas.perPerson.map((p) => ({
          operario: p.userName,
          olas_que_recolecto: p.wavesPicked,
          unidades_recolectadas: p.unitsPicked,
          segundos_por_unidad_recolectada: p.unitsPicked ? Math.round(p.pickSeconds / p.unitsPicked) : null,
          olas_que_clasifico: p.wavesSorted,
          unidades_clasificadas: p.unitsSorted,
          segundos_por_unidad_clasificada: p.unitsSorted ? Math.round(p.sortSeconds / p.unitsSorted) : null,
        })),
      },
      operarios: [...operarios.entries()]
        .map(([nombre, o]) => ({
          operario: nombre,
          pedidos: o.pedidos,
          unidades: o.unidades,
          unidades_faltantes: o.faltantes,
          minutos_promedio_por_pedido: o.con_tiempo ? Math.round(o.segundos / o.con_tiempo / 6) / 10 : null,
        }))
        .sort((a, b) => b.pedidos - a.pedidos),
      faltantes,
    });
  } catch (e) {
    console.error('[agentes/deposito]', e);
    return NextResponse.json({ success: false, error: 'No se pudo leer el depósito' }, { status: 500 });
  }
}
