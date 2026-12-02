'use client';

import { Button } from '@flake/ui';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { api } from '@/lib/client';

/**
 * "<storm> has had no visits for 12 h. Close it?" (issue 249), on the dashboard and on the storm's own board. Closing
 * bills nothing, since there are no visits. Keep it open quiets this for a day.
 */
export function IdleStorm({ id, name, hours, onBoard = false }: { id: string; name: string; hours: number; onBoard?: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      router.refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mb-3 rounded-md border border-warn-line bg-warn-tint p-3 text-sm text-warn-ink" data-testid="idle-storm" data-storm={id}>
      <p className="font-semibold text-ink">{onBoard ? 'This storm' : name} has had no visits for {hours} h. Close it?</p>
      <p className="mt-1">Nobody has opened a route or finished a lot. Closing bills nothing. Left alone, Flake closes it at 48 h.</p>
      <div className="mt-2 flex flex-wrap gap-2">
        <Button size="sm" variant="accent" disabled={busy} data-testid="idle-close" onClick={() => void run(() => api(`/api/storms/${id}/close`, { body: { force: false, discard: true } }))}>Close it</Button>
        <Button size="sm" variant="outline" disabled={busy} data-testid="idle-keep" onClick={() => void run(() => api(`/api/storms/${id}/snooze`, { method: 'POST' }))}>Keep it open</Button>
      </div>
      {error ? <p className="mt-2 text-danger" role="alert">{error}</p> : null}
    </div>
  );
}
