'use client';

import { useCallback, useEffect, useState } from 'react';
import { Card, Button, Alert } from '@/components/ui';

interface OldVoucher {
  id: string;
  code: string;
  createdAt: string;
  missing: string[];
  endsAt: string;
}

/**
 * Vouchers por faltante creados antes del 11/12/2026: no tenían tope de usos,
 * vencimiento ni el IVA bien. Este cartel aparece solo si queda alguno sin
 * proteger, con un botón que les pone las tres cosas.
 */
export function VouchersViejos() {
  const [vouchers, setVouchers] = useState<OldVoucher[] | null>(null);
  const [error, setError] = useState('');
  const [result, setResult] = useState('');
  const [working, setWorking] = useState(false);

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
      const res = await fetch('/api/admin/vouchers', { method: 'POST' });
      const data = await res.json();
      if (data.success) {
        setResult(`Listo: ${data.protected} vouchers ahora son de un solo uso, vencen y descuentan con IVA incluido.`);
      } else {
        const fallas = (data.failed || []).map((f: { code: string; error: string }) => `${f.code}: ${f.error}`).join(' · ');
        setError(data.error || `Se protegieron ${data.protected ?? 0}, fallaron algunos — ${fallas}`);
      }
      await load();
    } catch {
      setError('Error de conexión');
    } finally {
      setWorking(false);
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
        <h2 className="font-bold text-gray-900 mb-1">Vouchers viejos sin proteger: {vouchers.length}</h2>
        <p className="text-sm text-gray-600 mb-3">
          Los vouchers por faltante creados antes del 11/12/2026 se pueden usar más de una vez, no vencen y
          descuentan un 21 % más de lo que dicen. El botón les pone un solo uso, el IVA incluido y un vencimiento
          (180 días desde que se crearon, con al menos 30 días más desde hoy). Si alguno ya se usó, todavía le
          queda un uso más: Medusa no llevaba la cuenta.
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
      </Card>
    </div>
  );
}
