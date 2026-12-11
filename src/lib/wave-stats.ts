/**
 * Métricas de las olas de picking.
 *
 * Desde que el depósito trabaja por olas, cada pedido de una ola se guarda al
 * cerrarla como una PickingSession "completada" (`lib/wave-complete.ts`) para
 * que siga el camino de siempre (por enviar, faltantes, despacho). Pero esas
 * sesiones NO sirven para medir: no tienen duración (`durationSeconds` vacío,
 * contaba como 0 s y bajaba todos los promedios), quedan a nombre de quien
 * CERRÓ la ola (no de quien recolectó) y la recolección es de toda la ola, no
 * de cada pedido.
 *
 * Acá se mide la ola entera, con sus propios tiempos:
 *  - recolección: de `pickingStartedAt` a `sortingStartedAt`,
 *  - clasificación: de `sortingStartedAt` al último pedido listo (`readyAt`),
 *  - total: de `pickingStartedAt` al cierre (`completedAt`).
 * Y por persona, con lo que registra la auditoría: cada `wave_pick` (unidades
 * recolectadas, `metadata.qty`) y cada `wave_sort` (una unidad clasificada). El
 * tiempo de recolección / clasificación de la ola se reparte entre quienes
 * trabajaron en proporción a sus unidades.
 */
import type { EntityManager } from '@mikro-orm/postgresql';
import { AuditLog, PickingWave, PickingWaveOrder, User } from './entities';

const DAY_MS = 24 * 60 * 60 * 1000;

function secondsBetween(a?: Date | null, b?: Date | null): number {
  if (!a || !b) return 0;
  return Math.max(0, Math.round((new Date(b).getTime() - new Date(a).getTime()) / 1000));
}

export interface WaveStat {
  waveId: string;
  displayNumber: number;
  completedAt: Date | null;
  orders: number;
  unitsRequired: number;
  unitsPicked: number;
  unitsShort: number;
  pickSeconds: number;
  sortSeconds: number;
  totalSeconds: number;
}

export interface WavePersonStat {
  userId: string;
  userName: string;
  /** Olas en las que recolectó algo. */
  wavesPicked: number;
  unitsPicked: number;
  /** Su parte del tiempo de recolección (proporcional a sus unidades). */
  pickSeconds: number;
  /** Olas en las que clasificó algo. */
  wavesSorted: number;
  unitsSorted: number;
  sortSeconds: number;
}

export interface WaveSummary {
  waves: number;
  orders: number;
  unitsRequired: number;
  unitsPicked: number;
  unitsShort: number;
  accuracy: number;
  avgOrdersPerWave: number;
  avgPickSeconds: number;
  avgSortSeconds: number;
  avgTotalSeconds: number;
  /** Tiempo total de las olas (recolección + clasificación) / pedidos. */
  avgSecondsPerOrder: number;
  /** Tiempo de recolección / unidades recolectadas. */
  pickSecondsPerUnit: number;
  /** Tiempo de clasificación / unidades clasificadas. */
  sortSecondsPerUnit: number;
  fastestWaveSeconds: number;
  slowestWaveSeconds: number;
}

export interface WaveStatsResult {
  summary: WaveSummary;
  waves: WaveStat[];
  perPerson: WavePersonStat[];
}

/** Olas cerradas en el período (por `completedAt`), con su gente. */
export async function loadWaveStats(em: EntityManager, from?: Date | null, to?: Date | null): Promise<WaveStatsResult> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const where: Record<string, any> = { status: 'completed' };
  if (from || to) {
    where.completedAt = {};
    if (from) where.completedAt.$gte = from;
    if (to) where.completedAt.$lte = to;
  }
  const waves = await em.find(PickingWave, where, { populate: ['orders', 'lines'], orderBy: { completedAt: 'DESC' } });

  const stats: WaveStat[] = waves.map((w) => {
    const lines = w.lines.getItems();
    const orders = w.orders.getItems();
    const lastReady = orders.reduce<Date | null>(
      (max, o) => (o.readyAt && (!max || o.readyAt > max) ? o.readyAt : max),
      null,
    );
    const start = w.pickingStartedAt || w.createdAt;
    const sortEnd = lastReady || w.completedAt || null;
    return {
      waveId: w.id,
      displayNumber: w.displayNumber,
      completedAt: w.completedAt ?? null,
      orders: orders.length,
      unitsRequired: lines.reduce((s, l) => s + l.quantityRequired, 0),
      unitsPicked: lines.reduce((s, l) => s + l.quantityPicked, 0),
      unitsShort: lines.reduce((s, l) => s + l.quantityShort, 0),
      pickSeconds: secondsBetween(start, w.sortingStartedAt),
      sortSeconds: secondsBetween(w.sortingStartedAt, sortEnd),
      totalSeconds: secondsBetween(start, w.completedAt),
    };
  });

  // Quién recolectó y clasificó: de la auditoría de esas olas.
  const byWave = new Map(stats.map((s) => [s.waveId, s]));
  const perPersonMap = new Map<string, WavePersonStat>();
  if (waves.length > 0) {
    const earliest = waves.reduce(
      (min, w) => Math.min(min, new Date(w.createdAt).getTime()),
      Number.POSITIVE_INFINITY,
    );
    const latest = waves.reduce((max, w) => Math.max(max, new Date(w.completedAt || w.updatedAt).getTime()), 0);
    const logs = await em.find(
      AuditLog,
      {
        action: { $in: ['wave_pick', 'wave_sort'] },
        createdAt: { $gte: new Date(earliest - DAY_MS), $lte: new Date(latest + DAY_MS) },
      },
      { fields: ['action', 'userName', 'user', 'metadata'] },
    );

    // unidades por ola × persona
    const units = new Map<string, { pick: Map<string, number>; sort: Map<string, number> }>();
    const names = new Map<string, string>();
    for (const log of logs) {
      const waveId = (log.metadata as { waveId?: string } | undefined)?.waveId;
      if (!waveId || !byWave.has(waveId)) continue;
      const userId = log.user?.id || log.userName || 'admin';
      if (!names.has(userId)) names.set(userId, log.userName === 'admin' ? 'Admin' : log.userName);
      let u = units.get(waveId);
      if (!u) {
        u = { pick: new Map(), sort: new Map() };
        units.set(waveId, u);
      }
      if (log.action === 'wave_pick') {
        const qty = Number((log.metadata as { qty?: number } | undefined)?.qty) || 1;
        u.pick.set(userId, (u.pick.get(userId) || 0) + qty);
      } else {
        u.sort.set(userId, (u.sort.get(userId) || 0) + 1);
      }
    }

    // Nombres reales (la auditoría de las olas guarda el id en `userName`).
    const ids = [...names.keys()].filter((id) => id !== 'admin');
    if (ids.length > 0) {
      const users = await em.find(User, { id: { $in: ids } }, { fields: ['id', 'name'] });
      for (const u of users) names.set(u.id, u.name);
    }

    const person = (userId: string): WavePersonStat => {
      let p = perPersonMap.get(userId);
      if (!p) {
        p = {
          userId,
          userName: names.get(userId) || userId,
          wavesPicked: 0,
          unitsPicked: 0,
          pickSeconds: 0,
          wavesSorted: 0,
          unitsSorted: 0,
          sortSeconds: 0,
        };
        perPersonMap.set(userId, p);
      }
      return p;
    };

    for (const [waveId, u] of units) {
      const w = byWave.get(waveId)!;
      const pickTotal = [...u.pick.values()].reduce((a, b) => a + b, 0);
      for (const [userId, n] of u.pick) {
        const p = person(userId);
        p.wavesPicked += 1;
        p.unitsPicked += n;
        p.pickSeconds += pickTotal > 0 ? Math.round((w.pickSeconds * n) / pickTotal) : 0;
      }
      const sortTotal = [...u.sort.values()].reduce((a, b) => a + b, 0);
      for (const [userId, n] of u.sort) {
        const p = person(userId);
        p.wavesSorted += 1;
        p.unitsSorted += n;
        p.sortSeconds += sortTotal > 0 ? Math.round((w.sortSeconds * n) / sortTotal) : 0;
      }
    }
  }

  const n = stats.length;
  const sum = (f: (s: WaveStat) => number) => stats.reduce((a, s) => a + f(s), 0);
  const orders = sum((s) => s.orders);
  const unitsRequired = sum((s) => s.unitsRequired);
  const unitsPicked = sum((s) => s.unitsPicked);
  const pickSeconds = sum((s) => s.pickSeconds);
  const sortSeconds = sum((s) => s.sortSeconds);
  const totals = stats.map((s) => s.totalSeconds).filter((t) => t > 0);

  return {
    summary: {
      waves: n,
      orders,
      unitsRequired,
      unitsPicked,
      unitsShort: sum((s) => s.unitsShort),
      accuracy: unitsRequired > 0 ? Math.round((unitsPicked / unitsRequired) * 1000) / 10 : 100,
      avgOrdersPerWave: n > 0 ? Math.round((orders / n) * 10) / 10 : 0,
      avgPickSeconds: n > 0 ? Math.round(pickSeconds / n) : 0,
      avgSortSeconds: n > 0 ? Math.round(sortSeconds / n) : 0,
      avgTotalSeconds: n > 0 ? Math.round(sum((s) => s.totalSeconds) / n) : 0,
      avgSecondsPerOrder: orders > 0 ? Math.round((pickSeconds + sortSeconds) / orders) : 0,
      pickSecondsPerUnit: unitsPicked > 0 ? Math.round(pickSeconds / unitsPicked) : 0,
      sortSecondsPerUnit: unitsPicked > 0 ? Math.round(sortSeconds / unitsPicked) : 0,
      fastestWaveSeconds: totals.length ? Math.min(...totals) : 0,
      slowestWaveSeconds: totals.length ? Math.max(...totals) : 0,
    },
    waves: stats,
    perPerson: [...perPersonMap.values()].sort((a, b) => b.unitsPicked + b.unitsSorted - (a.unitsPicked + a.unitsSorted)),
  };
}

/**
 * De estos pedidos, cuáles salieron de una ola cerrada: sus PickingSession son
 * las que materializa el cierre de la ola y no se miden como picking suelto.
 */
export async function orderIdsFromWaves(em: EntityManager, orderIds: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  const unique = [...new Set(orderIds)];
  for (let i = 0; i < unique.length; i += 500) {
    const chunk = unique.slice(i, i + 500);
    const rows = await em.find(
      PickingWaveOrder,
      { orderId: { $in: chunk }, wave: { status: 'completed' } },
      { fields: ['orderId'] },
    );
    for (const r of rows) out.add(r.orderId);
  }
  return out;
}
