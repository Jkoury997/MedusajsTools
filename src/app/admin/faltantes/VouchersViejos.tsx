'use client';

import { useCallback, useEffect, useState } from 'react';
import { Card, Button, Alert } from '@/components/ui';

interface OldVoucher {
  id: string;
  code: string;
  createdAt: string;
  missing: string[];
}

/**
 * Vouchers por faltante creados antes del 11/12/2026: no tenían tope de usos
 * ni el IVA bien, y algunos del 11/12 nacieron con vencimiento (Jorge, ese
 * día: los vouchers no vencen y son siempre de un solo uso). Este cartel
 * aparece solo si queda alguno así, con un botón que busca en los pedidos
 * cuáles ya se usaron (esos se dan de baja) y a los demás les deja un solo
 * uso, el IVA incluido y ningún vencimiento.
 */
export function VouchersViejos() {
  const [vouchers, setVouchers] = useState<OldVoucher[] | null>(null);
  const [error, setError] = useState('');
  const [result, setResult] = useState('');
  const [working, setWorking] = useState(false);
  const [progress, setProgress] = useState('');

  const load = useCallback(async (isCancelled: () => boolean = () => false) => {
    try {
      const res = await fetch('/api/admin/vouchers');
      const data = await res.json();
      if (isCancelled()) return;
      if (data.success) setVouchers(data.vouchers);
      else setError(data.error || 'No se pudieron leer los vouchers');
    } catch {
      if (!isCancelled()) setError('No se pudieron leer los vouchers');
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      await load(() => cancelled);
    })();
    return () => {
      cancelled = true;
    };
  }, [load]);

  async function protect() {
    setWorking(true);
    setError('');
    try {
      // 1) Qué vouchers ya se usaron: Medusa no lo contaba, se mira en los pedidos.
      const usados = new Set<string>();
      let offset: number | null = 0;
      while (offset !== null) {
        setProgress(`Buscando en los pedidos… (${offset})`);
        const res: Response = await fetch('/api/admin/vouchers', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ paso: 'buscar', offset }),
        });
        const data: { success: boolean; error?: string; codes: string[]; next: number | null } = await res.json();
        if (!data.success) throw new Error(data.error || 'No se pudieron revisar los pedidos');
        for (const c of data.codes) usados.add(c);
        offset = data.next;
      }
      // 2) Proteger: los usados se dan de baja; el resto, un solo uso y sin vencimiento.
      setProgress('Protegiendo los vouchers…');
      const res = await fetch('/api/admin/vouchers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paso: 'proteger', usados: [...usados] }),
      });
      const data = await res.json();
      if (data.success) {
        setResult(
          `Listo: ${data.protected} vouchers arreglados. ${data.bajas} ya se habían usado y quedaron dados de baja; ` +
            'los demás sirven una sola vez, sin vencimiento y con IVA incluido.',
        );
      } else {
        const fallas = (data.failed || []).map((f: { code: string; error: string }) => `${f.code}: ${f.error}`).join(' · ');
        setError(data.error || `Se arreglaron ${data.protected ?? 0}, fallaron algunos — ${fallas}`);
      }
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Error de conexión');
    } finally {
      setWorking(false);
      setProgress('');
    }
  }

  if (result && vouchers?.length === 0) {
    return <div className="max-w-lg mx-auto px-4 pt-4"><Alert tone="success">{result}</Alert></div>;
  }
  if (error) {
    return <div className="max-w-lg mx-auto px-4 pt-4"><Alert tone="error">{error}</Alert></div>;
  }
  if (!vouchers || vouchers.length === 0) return null;

  return (
    <div className="max-w-lg mx-auto px-4 pt-4">
      <Card className="border-amber-300">
        <h2 className="font-bold text-gray-900 mb-1">Vouchers para arreglar: {vouchers.length}</h2>
        <p className="text-sm text-gray-600 mb-3">
          Los vouchers por faltante creados antes del 11/12/2026 se pueden usar más de una vez y descuentan un
          21 % más de lo que dicen. El botón busca en los pedidos cuáles ya se usaron y los da de baja; a los
          demás les deja un solo uso, el IVA incluido y ningún vencimiento. Tarda alrededor de un minuto.
        </p>
        <ul className="text-xs text-gray-500 mb-3 max-h-32 overflow-auto">
          {vouchers.map((v) => (
            <li key={v.id}>
              {v.code} — le falta: {v.missing.join(', ')}
            </li>
          ))}
        </ul>
        <Button onClick={protect} loading={working} fullWidth>
          Proteger los {vouchers.length} vouchers
        </Button>
        {progress && <p className="text-xs text-gray-500 mt-2">{progress}</p>}
      </Card>
    </div>
  );
}
