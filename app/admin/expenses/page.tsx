'use client';

// Daily Expenses — the single place the owner enters all
// non-sales costs for a given business day: staff wages, staff meals,
// daily purchases, other expenses, rent, utilities.
//
// The date at the top drives everything.  Switching the date reloads
// the expenses for that day and lets you enter more or edit existing.
// Rent and utility rows are entered on the day the bill was paid,
// per the owner's preference.
//
// One rule from the client's spec:
//   *** Purchases are NOT attributed to specific dishes. ***
//   You record "Today's Purchase = RM 1,250" and the categories
//   underneath are just for your own paper trail (supplier, meat,
//   flour, etc.) — the system never splits them by menu category.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { listExpensesForDate, deleteExpense } from '@/lib/expenses';
import { ExpenseForm, EXPENSE_KINDS, extractMessage } from '@/components/expense-form';
import { fetchOpenShift } from '@/lib/shifts';
import { getCurrentUser } from '@/lib/roles';
import {
  AdminPageHeader,
  ContentCard,
  ErrorBanner,
  EmptyState,
} from '@/components/ui';
import type {
  Expense,
  ExpenseKind,
  PayMethod,
} from '@/lib/types';
import {
  EXPENSE_LABELS,
  PAY_METHOD_LABELS,
} from '@/lib/types';
import { businessTodayISO } from '@/lib/datetime';
import { ADMIN_MAIN } from '@/lib/admin-layout';

// Which tab is currently active.  Every tab has its own quick-entry form
// but they all write to the same `expenses` table.
type Tab = ExpenseKind;

const TABS: Tab[] = EXPENSE_KINDS;

// -------------------------------------------------------------------------
// Helpers
// -------------------------------------------------------------------------

function todayISO(): string {
  return businessTodayISO();
}

function fmt(n: number): string {
  return `RM ${(Number(n) || 0).toFixed(2)}`;
}

// -------------------------------------------------------------------------
// Main page
// -------------------------------------------------------------------------

export default function ExpensesPage() {
  const [date, setDate] = useState<string>(todayISO());
  const [tab, setTab] = useState<Tab>('purchase');
  const [rows, setRows] = useState<Expense[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [me, setMe] = useState<{ email: string | null }>({ email: null });
  const [openShiftId, setOpenShiftId] = useState<number | null>(null);
  const shiftOpen = openShiftId != null;
  // The entry being corrected, shown in the left card instead of the Add form.
  const [editing, setEditing] = useState<Expense | null>(null);
  const formRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setErr(null);
    try {
      const [list, u, shift] = await Promise.all([
        listExpensesForDate(date),
        getCurrentUser(),
        fetchOpenShift(),
      ]);
      setRows(list);
      setMe({ email: u.email });
      setOpenShiftId(shift ? Number(shift.id) : null);
    } catch (e: unknown) {
      setErr(extractMessage(e));
    } finally {
      setLoading(false);
    }
  }, [date]);

  useEffect(() => {
    load();
  }, [load]);

  // Leave edit mode when the day or tab changes.
  useEffect(() => {
    setEditing(null);
  }, [date, tab]);

  // A drawer pay out from a shift that has since closed: its cash count and
  // Z report are final, so its amount can't change and it can't be deleted.
  function isClosedPayOut(r: Expense): boolean {
    return !!r.paid_from_drawer && r.shift_id != null && Number(r.shift_id) !== openShiftId;
  }

  function onEdit(r: Expense) {
    setErr(null);
    setEditing(r);
    // On a phone the form is above the list, so bring it into view.
    requestAnimationFrame(() => formRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
  }

  // Totals for the top summary bar — one number per expense kind.
  const totals = useMemo(() => {
    const out: Record<ExpenseKind, number> = {
      wages: 0, meal: 0, purchase: 0, other: 0, rent: 0, utility: 0,
    };
    for (const r of rows) {
      out[r.kind] = (out[r.kind] || 0) + Number(r.amount);
    }
    return out;
  }, [rows]);

  const grand = useMemo(
    () => (Object.values(totals) as number[]).reduce((s, v) => s + v, 0),
    [totals]
  );

  const rowsThisTab = rows.filter((r) => r.kind === tab);

  async function onDelete(r: Expense) {
    if (isClosedPayOut(r)) {
      setErr("This pay out's shift is already closed, so it can't be deleted. Use Edit to fix the details.");
      return;
    }
    const what = `${fmt(r.amount)} · ${r.kind === 'wages' ? r.staff_name || 'Staff' : r.description || r.supplier || EXPENSE_LABELS[r.kind].label}`;
    const msg = r.paid_from_drawer
      ? `Delete this pay out (${what})?\n\nIt will no longer come off the expected cash in the drawer.`
      : `Delete this entry (${what})?`;
    if (!confirm(msg)) return;
    setErr(null);
    try {
      await deleteExpense(r.id);
      if (editing?.id === r.id) setEditing(null);
      await load();
    } catch (e: unknown) {
      setErr(extractMessage(e));
    }
  }

  async function onSaved() {
    setEditing(null);
    await load();
  }

  return (
    <main className={ADMIN_MAIN}>
      <AdminPageHeader
        title="Daily Expenses"
        sub="Enter today's wages, meals, purchases, and other operating costs"
        right={
          <div className="flex items-center gap-2">
            <label className="text-xs uppercase tracking-widest text-[var(--ink-500)] font-semibold">
              Date
            </label>
            <input
              type="date"
              value={date}
              onChange={(e) => setDate(e.target.value)}
              className="px-3 py-2 rounded-xl border border-[var(--ink-200)] bg-white font-mono text-sm"
            />
          </div>
        }
      />

      {err && <ErrorBanner>{err}</ErrorBanner>}

      {/* Summary strip — one card per expense kind, plus a grand total. */}
      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-7 gap-3 mb-6">
        {TABS.map((k) => (
          <SummaryTile
            key={k}
            kind={k}
            amount={totals[k]}
            active={tab === k}
            onClick={() => setTab(k)}
          />
        ))}
        <div className="col-span-2 md:col-span-3 lg:col-span-1 rounded-2xl p-4 text-white flex flex-col justify-center"
             style={{ background: 'linear-gradient(135deg, var(--brand-600), var(--brand-800))', boxShadow: 'var(--shadow-brand)' }}>
          <p className="text-[10px] uppercase tracking-widest opacity-80">Total</p>
          <p className="text-2xl font-bold mt-1">{fmt(grand)}</p>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-5 gap-6">
        {/* Left side: entry form */}
        <div className="lg:col-span-2 scroll-mt-4" ref={formRef}>
          <ContentCard>
            {editing ? (
              <>
                <h2 className="text-lg font-bold text-[var(--ink-900)] mb-1 flex items-center gap-2">
                  <span>✏️</span>
                  Edit entry
                </h2>
                <p className="text-xs text-[var(--ink-500)] mb-4">
                  Changes are saved to the Activity Log with the old and new values.
                </p>
                <ExpenseForm
                  key={`edit-${editing.id}`}
                  kind={editing.kind}
                  date={editing.business_date}
                  actorEmail={me.email}
                  onSaved={onSaved}
                  onCancel={() => setEditing(null)}
                  drawer="optional"
                  shiftOpen={shiftOpen}
                  isToday={editing.business_date === todayISO()}
                  editing={editing}
                  shiftClosed={isClosedPayOut(editing)}
                />
              </>
            ) : (
            <>
            <h2 className="text-lg font-bold text-[var(--ink-900)] mb-4 flex items-center gap-2">
              <span>{EXPENSE_LABELS[tab].emoji}</span>
              Add {EXPENSE_LABELS[tab].label}
            </h2>
            <ExpenseForm
              key={tab}
              kind={tab}
              date={date}
              actorEmail={me.email}
              onSaved={onSaved}
              drawer="optional"
              shiftOpen={shiftOpen}
              isToday={date === todayISO()}
            />
            </>
            )}
          </ContentCard>
        </div>

        {/* Right side: list of entries for this tab, on this day */}
        <div className="lg:col-span-3">
          <ContentCard>
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-lg font-bold text-[var(--ink-900)] flex items-center gap-2">
                <span>{EXPENSE_LABELS[tab].emoji}</span>
                {EXPENSE_LABELS[tab].label} entries
              </h2>
              <span className="text-sm text-[var(--ink-500)]">
                {rowsThisTab.length} entries · {fmt(totals[tab])}
              </span>
            </div>

            {loading ? (
              <p className="text-sm text-[var(--ink-500)]">Loading…</p>
            ) : rowsThisTab.length === 0 ? (
              <EmptyState
                emoji={EXPENSE_LABELS[tab].emoji}
                title={`No ${EXPENSE_LABELS[tab].label.toLowerCase()} entries yet`}
                sub={`Use the form to add ${EXPENSE_LABELS[tab].label.toLowerCase()}.`}
              />
            ) : (
              <ul className="divide-y divide-[var(--ink-100)]">
                {rowsThisTab.map((r) => (
                  <ExpenseRow
                    key={r.id}
                    row={r}
                    selected={editing?.id === r.id}
                    canDelete={!isClosedPayOut(r)}
                    onEdit={() => onEdit(r)}
                    onDelete={() => onDelete(r)}
                  />
                ))}
              </ul>
            )}
          </ContentCard>
        </div>
      </div>
    </main>
  );
}

// -------------------------------------------------------------------------
// Summary tile
// -------------------------------------------------------------------------

function SummaryTile({
  kind, amount, active, onClick,
}: {
  kind: ExpenseKind;
  amount: number;
  active: boolean;
  onClick: () => void;
}) {
  const meta = EXPENSE_LABELS[kind];
  return (
    <button
      onClick={onClick}
      className={`rounded-2xl p-4 border text-left transition ${
        active
          ? 'bg-[var(--brand-50)] border-[var(--brand-500)] shadow-md'
          : 'bg-white border-[var(--ink-200)] hover:border-[var(--brand-200)]'
      }`}
    >
      <div className="flex items-center gap-2 mb-1">
        <span className="text-lg">{meta.emoji}</span>
        <p className="text-[10px] uppercase tracking-widest text-[var(--ink-500)] font-semibold">
          {meta.label}
        </p>
      </div>
      <p className="text-lg font-bold text-[var(--ink-900)]">{fmt(amount)}</p>
    </button>
  );
}

// -------------------------------------------------------------------------
// Row list item
// -------------------------------------------------------------------------

function ExpenseRow({
  row, selected, canDelete, onEdit, onDelete,
}: {
  row: Expense;
  selected: boolean;
  canDelete: boolean;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const pm = row.payment_method
    ? PAY_METHOD_LABELS[row.payment_method as PayMethod]
    : null;

  return (
    <li className={`py-3 flex items-start justify-between gap-4 ${selected ? 'bg-[var(--brand-50)] -mx-3 px-3 rounded-xl' : ''}`}>
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2 flex-wrap">
          <p className="font-semibold text-[var(--ink-900)]">
            {row.kind === 'wages'
              ? row.staff_name || 'Staff'
              : row.description || row.supplier || EXPENSE_LABELS[row.kind].label}
          </p>
          {row.supplier && row.kind === 'purchase' && (
            <span className="text-xs text-[var(--ink-500)]">· {row.supplier}</span>
          )}
        </div>
        {row.kind === 'wages' && (
          <p className="text-xs text-[var(--ink-500)] mt-0.5">
            {row.hours != null && `${row.hours}h · `}
            {row.normal_wage != null && `Base ${fmt(row.normal_wage)}`}
            {row.ot_amount != null && row.ot_amount > 0 && ` · OT ${fmt(row.ot_amount)}`}
            {row.other_amount != null && row.other_amount > 0 && ` · Other ${fmt(row.other_amount)}`}
          </p>
        )}
        {row.note && (
          <p className="text-xs text-[var(--ink-500)] mt-0.5 italic">&ldquo;{row.note}&rdquo;</p>
        )}
        {row.paid_from_drawer ? (
          <p className="text-xs mt-1">
            <span className="inline-block px-2 py-0.5 rounded-md bg-[var(--gold-400)]/15 text-[var(--gold-600)] font-semibold">
              💵 Paid from drawer
            </span>
            {row.created_by && <span className="text-[var(--ink-400)]"> · {row.created_by}</span>}
          </p>
        ) : pm && (
          <p className="text-xs text-[var(--ink-400)] mt-0.5">
            {pm.emoji} {pm.label}
          </p>
        )}
        {row.receipt_url && (
          <a
            href={row.receipt_url}
            target="_blank"
            rel="noreferrer"
            className="text-xs text-[var(--brand-600)] hover:underline mt-0.5 inline-block"
          >
            📎 Receipt
          </a>
        )}
      </div>
      <div className="flex flex-col items-end gap-1">
        <p className="text-lg font-bold text-[var(--ink-900)]">{fmt(row.amount)}</p>
        <div className="flex items-center gap-1">
          <button
            onClick={onEdit}
            className="text-sm px-3 py-1.5 rounded-lg border border-[var(--ink-200)] text-[var(--ink-700)] hover:border-[var(--brand-300)] font-medium"
          >
            Edit
          </button>
          {canDelete ? (
            <button
              onClick={onDelete}
              className="text-sm px-3 py-1.5 rounded-lg text-[var(--brand-600)] hover:bg-[var(--brand-50)] font-medium"
            >
              Delete
            </button>
          ) : (
            <span className="text-[11px] text-[var(--ink-400)] px-1" title="This pay out's shift is closed">
              Shift closed
            </span>
          )}
        </div>
      </div>
    </li>
  );
}

