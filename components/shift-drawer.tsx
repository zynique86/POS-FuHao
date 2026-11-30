'use client';

// Pieces shared by the Cashier screen and the Z-Report for the cash drawer:
// the breakdown (float, cash sales, refunds, pay outs, expected) and the
// admin-only "Correct float" dialog.

import { useState } from 'react';
import { ModalShell, Field, PrimaryBtn, SecondaryBtn, ErrorBanner, inputBase } from '@/components/ui';
import { correctShiftFloat, type ShiftSummary, type Shift } from '@/lib/shifts';
import { EXPENSE_LABELS, type ExpenseKind } from '@/lib/types';

export function rm(n: number): string {
  return `RM ${(Number(n) || 0).toFixed(2)}`;
}

export function timeOf(iso: string): string {
  return new Date(iso).toLocaleTimeString('en-MY', { hour: '2-digit', minute: '2-digit' });
}

// The difference that needs a second look before closing.
export const BIG_DIFFERENCE = 20;

export function DrawerBreakdown({
  summary,
  openedBy,
  onCorrectFloat,
  expectedLabel = 'Expected in drawer',
}: {
  summary: Pick<ShiftSummary, 'opening_float' | 'cash_sales' | 'cash_refunds' | 'pay_outs' | 'pay_out_list' | 'expected'>;
  openedBy?: string | null;
  onCorrectFloat?: () => void;
  expectedLabel?: string;
}) {
  return (
    <div className="space-y-1 text-sm">
      <Row
        label={
          <>
            Opening float
            {openedBy && <span className="text-[var(--ink-400)]"> · {openedBy}</span>}
            {onCorrectFloat && (
              <button
                type="button"
                onClick={onCorrectFloat}
                className="ml-2 text-xs font-semibold text-[var(--brand-600)] hover:underline"
              >
                Correct
              </button>
            )}
          </>
        }
        value={`+ ${rm(summary.opening_float)}`}
      />
      <Row label="Cash sales" value={`+ ${rm(summary.cash_sales)}`} />
      {summary.cash_refunds > 0 && (
        <Row label="Cash refunds" value={`− ${rm(summary.cash_refunds)}`} />
      )}
      <Row
        label={`Paid out from drawer${summary.pay_out_list.length ? ` (${summary.pay_out_list.length})` : ''}`}
        value={`− ${rm(summary.pay_outs)}`}
      />
      {summary.pay_out_list.length > 0 && (
        <ul className="pl-3 border-l-2 border-[var(--cream-300)] ml-1 space-y-0.5">
          {summary.pay_out_list.map((p) => (
            <li key={p.id} className="flex justify-between gap-3 text-xs text-[var(--ink-500)]">
              <span className="min-w-0 truncate">
                {timeOf(p.created_at)} · {p.description || EXPENSE_LABELS[p.kind as ExpenseKind]?.label || p.kind}
                {p.created_by && <span className="text-[var(--ink-400)]"> · {p.created_by}</span>}
              </span>
              <span className="font-mono shrink-0">{rm(p.amount)}</span>
            </li>
          ))}
        </ul>
      )}
      <div className="flex justify-between font-bold text-[var(--ink-900)] border-t border-[var(--cream-300)] pt-1 mt-1">
        <span>{expectedLabel}</span>
        <span className="font-mono">{rm(summary.expected)}</span>
      </div>
    </div>
  );
}

function Row({ label, value }: { label: React.ReactNode; value: string }) {
  return (
    <div className="flex justify-between gap-3 text-[var(--ink-600)]">
      <span className="min-w-0">{label}</span>
      <span className="font-mono shrink-0">{value}</span>
    </div>
  );
}

// Admin only.  Saves through correct_shift_float(), which checks the admin
// list itself and writes a "Float corrected" entry in Order Logs.
export function CorrectFloatModal({
  shift,
  onCancel,
  onDone,
}: {
  shift: Shift;
  onCancel: () => void;
  onDone: () => void | Promise<void>;
}) {
  const [value, setValue] = useState(String(Number(shift.opening_float)));
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const closed = shift.closed_at != null;
  const newFloat = Number(value);
  const diff = Number.isFinite(newFloat) ? newFloat - Number(shift.opening_float) : 0;
  const newVariance =
    closed && shift.closing_count != null && shift.expected_close != null
      ? Number(shift.closing_count) - (Number(shift.expected_close) + diff)
      : null;

  async function save() {
    if (value.trim() === '' || !Number.isFinite(newFloat) || newFloat < 0) return setErr('Enter a valid float amount');
    if (Math.abs(diff) < 0.005) return setErr('That is the same as the current float');
    if (!reason.trim()) return setErr('Give a reason for the correction');
    setBusy(true);
    setErr(null);
    try {
      await correctShiftFloat(shift.id, newFloat, reason.trim());
      await onDone();
    } catch (e: unknown) {
      setErr(e instanceof Error ? e.message : 'Could not correct the float');
      setBusy(false);
    }
  }

  return (
    <ModalShell
      onClose={onCancel}
      title="Correct opening float"
      sub={`Shift opened ${new Date(shift.opened_at).toLocaleString('en-MY')} by ${shift.opened_by ?? '—'}`}
    >
      {err && <ErrorBanner>{err}</ErrorBanner>}
      <p className="text-sm text-[var(--ink-600)] mb-4">
        Currently <span className="font-mono font-semibold">{rm(Number(shift.opening_float))}</span>.
        The change and your reason are saved in Order Logs.
      </p>
      <Field label="Correct opening float (RM)">
        <input
          type="number"
          step="0.05"
          min={0}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          className={`${inputBase} font-mono text-2xl`}
          autoFocus
        />
      </Field>
      <Field label="Reason">
        <input
          type="text"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          className={inputBase}
          placeholder="e.g. Typed 900 instead of 90"
        />
      </Field>
      {newVariance != null && Math.abs(diff) >= 0.005 && (
        <p className="text-sm text-[var(--ink-600)] mb-4">
          Expected becomes <span className="font-mono font-semibold">{rm(Number(shift.expected_close) + diff)}</span>,
          difference becomes{' '}
          <span className="font-mono font-semibold">
            {newVariance > 0 ? '+' : ''}{rm(newVariance)}
          </span>.
        </p>
      )}
      <div className="grid grid-cols-2 gap-2">
        <SecondaryBtn onClick={onCancel} disabled={busy}>Cancel</SecondaryBtn>
        <PrimaryBtn onClick={save} disabled={busy}>{busy ? 'Saving…' : 'Save correction'}</PrimaryBtn>
      </div>
    </ModalShell>
  );
}
