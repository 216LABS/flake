'use client';

import { Button, Input, Label, Select } from '@flake/ui';
import { useRouter } from 'next/navigation';
import { useEffect, useId, useRef, useState } from 'react';
import { shrinkImage } from '@/lib/shrink-image';
import { useModal } from './use-modal';

const today = (tz: string) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

/**
 * "Mark signed (paper or verbal)" (issue 246): the customer agreed outside Flake, and an owner records it so the lot
 * triggers and bills. A form read on submit, so nothing typed before the page is ready is lost. Nothing goes to the
 * customer.
 */
export function RecordAgreement({ contractId, tz, customer, lots, className }: { contractId: string; tz: string; customer?: string; lots?: number; className?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="sm" variant="outline" className={className} data-testid="record-agreement" onClick={() => setOpen(true)}>Mark signed (paper or verbal)</Button>
      {open ? <RecordDialog contractId={contractId} tz={tz} customer={customer} lots={lots} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function RecordDialog({ contractId, tz, customer, lots, onClose }: { contractId: string; tz: string; customer?: string; lots?: number; onClose: () => void }) {
  const router = useRouter();
  const titleId = useId();
  const box = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Focus lands on the first field, Who agreed.
  useModal(box);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [busy, onClose]);
  const submit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const file = form.get('file');
    form.delete('file');
    if (file instanceof File && file.size > 0) {
      // A phone photo is shrunk to a JPEG first; a PDF goes as it is.
      if (file.type === 'application/pdf') form.set('file', file, file.name);
      else form.set('file', await shrinkImage(file, 2000, 0.85), 'signed.jpg');
    }
    form.set('confirm', form.get('confirm') === 'on' ? 'true' : 'false');
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/contracts/${contractId}/record`, { method: 'POST', body: form });
      if (!res.ok) throw new Error(((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? 'That did not save. Try again.');
      onClose();
      router.refresh();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };
  return (
    <div className="fixed inset-0 z-[90] flex items-end justify-center overflow-y-auto bg-slate-950/50 p-4 sm:items-center" onClick={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div ref={box} role="dialog" aria-modal="true" aria-labelledby={titleId} className="max-h-full w-full max-w-md overflow-y-auto rounded-popup bg-surface p-5 shadow-popup" data-testid="record-dialog">
        <h2 id={titleId} className="font-display text-lg font-semibold">Mark this quote signed</h2>
        <p className="mt-1 text-sm text-ink-2">
          {customer ? `${customer} agreed` : 'The customer agreed'} outside Flake. The lot{lots && lots > 1 ? `s on this quote (${lots})` : ''} will get snow alerts and be billed at the quote&apos;s prices. Flake won&apos;t message the customer.
        </p>
        <form className="mt-3 space-y-3" onSubmit={(e) => void submit(e)}>
          <div><Label htmlFor={`${titleId}-name`}>Who agreed</Label><Input id={`${titleId}-name`} name="name" required maxLength={200} autoComplete="off" placeholder="Their name" data-testid="record-name" /></div>
          <div className="grid grid-cols-2 gap-3">
            <div><Label htmlFor={`${titleId}-date`}>Date agreed</Label><Input id={`${titleId}-date`} name="date" type="date" required defaultValue={today(tz)} max={today(tz)} data-testid="record-date" /></div>
            <div>
              <Label htmlFor={`${titleId}-method`}>How</Label>
              <Select id={`${titleId}-method`} name="method" defaultValue="paper" data-testid="record-method">
                <option value="paper">Signed on paper</option>
                <option value="phone">By phone</option>
                <option value="email">By email</option>
                <option value="in_person">In person</option>
              </Select>
            </div>
          </div>
          <div><Label htmlFor={`${titleId}-file`}>Signed page (optional)</Label><Input id={`${titleId}-file`} name="file" type="file" accept="image/jpeg,image/png,image/*,application/pdf" data-testid="record-file" /><p className="mt-1 text-xs text-muted">A photo or PDF. It goes in the proof packet.</p></div>
          <label className="flex items-start gap-2 text-sm"><input type="checkbox" name="confirm" required className="mt-1 size-4" data-testid="record-confirm" /><span>I have the customer&apos;s agreement to these terms.</span></label>
          {error ? <p className="text-sm text-danger" role="alert">{error}</p> : null}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
            <Button type="submit" variant="accent" disabled={busy} data-testid="record-save">{busy ? 'Saving...' : 'Mark signed'}</Button>
          </div>
        </form>
      </div>
    </div>
  );
}
