'use client';

import { useEffect, useMemo, useState } from 'react';
import { supabase } from '@/lib/supabase';
import { AdminPageHeader } from '@/components/ui';
import { fetchShiftsForDate, fetchShiftSummary, type Shift, type ShiftSummary } from '@/lib/shifts';
import { DrawerBreakdown, CorrectFloatModal, timeOf } from '@/components/shift-drawer';
import { getCurrentUser } from '@/lib/roles';
import { businessDateStartISO, businessTodayISO, nextDateISO } from '@/lib/datetime';
import { ADMIN_MAIN } from '@/lib/admin-layout';
import { orderTypeOf } from '@/lib/order-type';
import type { OrderType } from '@/lib/types';

type OrderRow = {
  id: number;
  total: number;
  payment_method: string | null;
  paid_at: string | null;
  status: string;
  table_number: number | null;
  order_type?: OrderType;
  rounding?: number | null;
};
type PaymentRow = { order_id: number; method: string; amount: number; status: string };
type ItemRow = {
  order_id: number;
  name_snapshot: string;
  qty: number;
  price_at_time: number;
  voided_at: string | null;
};

export default function ZReportPage() {
  const [date, setDate] = useState<string>(todayISO());
  const [orders, setOrders] = useState<OrderRow[]>([]);
  const [items, setItems] = useState<ItemRow[]>([]);
  const [payments, setPayments] = useState<PaymentRow[]>([]);
  const [shifts, setShifts] = useState<{ shift: Shift; summary: ShiftSummary | null }[]>([]);
  const [admin, setAdmin] = useState(false);
  const [correcting, setCorrecting] = useState<Shift | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    getCurrentUser().then((u) => setAdmin(u.role === 'admin'));
  }, []);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    async function load() {
      setLoading(true);
      // Boundaries are the shop's own business-day midnight
      // (Asia/Kuala_Lumpur is UTC+8), not the viewer's browser timezone —
      // otherwise a device set to a different TZ shows the wrong day.
      const dayStartISO = businessDateStartISO(date);
      const dayEndISO = businessDateStartISO(nextDateISO(date));
      const [ordersRes, itemsRes, shiftRes] = await Promise.all([
        supabase
          .from('orders')
          // '*' so databases without the take away columns still load.
          .select('*')
          .not('paid_at', 'is', null)
          .gte('paid_at', dayStartISO)
          .lt('paid_at', dayEndISO),
        supabase
          .from('order_items')
          .select('order_id, name_snapshot, qty, price_at_time, voided_at')
          .gte('created_at', dayStartISO)
          .lt('created_at', dayEndISO),
        fetchShiftsForDate(date).catch(() => [] as Shift[]),
      ]);
      // Each shift's drawer, worked out by the database the same way the
      // Cashier close screen does.
      const summaries = await Promise.all(
        shiftRes.map((sh) => fetchShiftSummary(sh.id).catch(() => null)),
      );
      const liveOrders = ((ordersRes.data ?? []) as OrderRow[]).filter(
        (o) => o.status !== 'void' && o.status !== 'refunded'
      );
      // Payment methods come from the payments themselves, so a split bill
      // (part cash, part card) counts each part under its own method.
      const liveIds = liveOrders.map((o) => o.id);
      const paysRes = liveIds.length
        ? await supabase
            .from('payments')
            .select('order_id, method, amount, status')
            .in('order_id', liveIds)
            .in('status', ['succeeded', 'refunded']) // partial refunds net off
        : { data: [] };
      setOrders(liveOrders);
      setPayments((paysRes.data ?? []) as PaymentRow[]);
      setItems((itemsRes.data ?? []) as ItemRow[]);
      setShifts(shiftRes.map((sh, i) => ({ shift: sh, summary: summaries[i] })));
      setLoading(false);
    }
    load();
  }, [date, reloadTick]);

  const stats = useMemo(() => {
    const revenue = orders.reduce((s, o) => s + Number(o.total), 0);
    const orderCount = orders.length;
    const avg = orderCount > 0 ? revenue / orderCount : 0;

    const orderIds = new Set(orders.map((o) => o.id));
    const dayItems = items.filter((i) => orderIds.has(i.order_id));
    const voids = items.filter((i) => i.voided_at);
    const voidValue = voids.reduce((s, i) => s + Number(i.price_at_time) * i.qty, 0);

    const methodMap = new Map<string, number>();
    const paidByOrder = new Map<number, number>();
    for (const p of payments) {
      methodMap.set(p.method, (methodMap.get(p.method) ?? 0) + Number(p.amount));
      paidByOrder.set(p.order_id, (paidByOrder.get(p.order_id) ?? 0) + Number(p.amount));
    }
    // An order with no payment rows (none exist today) falls back to its
    // recorded method so nothing silently drops out of the report.
    for (const o of orders) {
      if (paidByOrder.has(o.id)) continue;
      const m = o.payment_method || 'unknown';
      methodMap.set(m, (methodMap.get(m) ?? 0) + Number(o.total));
    }
    const cashRounding = orders.reduce((s, o) => s + (Number(o.rounding) || 0), 0);
    const sellerMap = new Map<string, { qty: number; revenue: number }>();
    for (const i of dayItems) {
      if (i.voided_at) continue;
      const cur = sellerMap.get(i.name_snapshot) ?? { qty: 0, revenue: 0 };
      cur.qty += i.qty;
      cur.revenue += Number(i.price_at_time) * i.qty;
      sellerMap.set(i.name_snapshot, cur);
    }
    const topSellers = [...sellerMap.entries()].sort((a, b) => b[1].qty - a[1].qty).slice(0, 15);

    // Dine-in vs take away split.
    const byType: Record<OrderType, { count: number; revenue: number }> = {
      dine_in: { count: 0, revenue: 0 },
      takeaway: { count: 0, revenue: 0 },
      phone: { count: 0, revenue: 0 },
    };
    for (const o of orders) {
      const t = byType[orderTypeOf(o)];
      t.count += 1;
      t.revenue += Number(o.total);
    }

    return { revenue, orderCount, avg, voids: voids.length, voidValue, methodMap, topSellers, byType, cashRounding };
  }, [orders, items, payments]);

  return (
    <main className={ADMIN_MAIN}>
      <AdminPageHeader
        title="Z-Report"
        right={
          <div className="flex items-center gap-2 no-print">
            <label className="text-xs uppercase tracking-widest text-[var(--ink-500)] font-semibold">
              Date
            </label>
            <input
              type="date"
              value={date}
              onChange={(e) => setDate(e.target.value)}
              className="px-3 py-2 border border-[var(--ink-200)] rounded-xl focus:border-[var(--brand-500)] focus:outline-none focus:ring-4 focus:ring-[var(--brand-100)]"
            />
            <button
              onClick={() => window.print()}
              className="text-white font-bold px-4 py-2 rounded-xl text-sm"
              style={{
                background: 'linear-gradient(135deg, var(--brand-600), var(--brand-800))',
                boxShadow: 'var(--shadow-brand)',
              }}
            >
              🖨 Print
            </button>
          </div>
        }
      />

      {loading ? (
        <p className="text-[var(--ink-500)]">Loading…</p>
      ) : (
        <>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-6">
            <Tile label="Revenue" value={`RM ${stats.revenue.toFixed(2)}`} accent />
            <Tile label="Orders" value={String(stats.orderCount)} />
            <Tile label="Avg order" value={`RM ${stats.avg.toFixed(2)}`} />
            <Tile label="Voids" value={`${stats.voids} · RM ${stats.voidValue.toFixed(2)}`} />
          </div>

          <section className="bg-white rounded-3xl p-6 border border-[var(--ink-200)] mb-6" style={{ boxShadow: 'var(--shadow-sm)' }}>
            <h2 className="text-lg font-bold text-[var(--ink-900)] mb-4">Dine-in vs take away</h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              {([
                { k: 'dine_in' as const, label: '🍽️ Dine-in' },
                { k: 'takeaway' as const, label: '🥡 Take away' },
                { k: 'phone' as const, label: '📞 Phone' },
              ]).filter(({ k }) => k !== 'phone' || stats.byType.phone.count > 0).map(({ k, label }) => {
                const t = stats.byType[k];
                const pct = stats.revenue > 0 ? (t.revenue / stats.revenue) * 100 : 0;
                return (
                  <div key={k} className="rounded-2xl bg-[var(--cream-100)] p-4">
                    <div className="flex justify-between items-baseline">
                      <span className="font-semibold text-[var(--ink-800)]">{label}</span>
                      <span className="text-xs text-[var(--ink-500)]">
                        {t.count} order{t.count === 1 ? '' : 's'} · {pct.toFixed(0)}%
                      </span>
                    </div>
                    <p className="mt-1 text-2xl font-mono font-bold text-[var(--brand-700)]">RM {t.revenue.toFixed(2)}</p>
                  </div>
                );
              })}
            </div>
          </section>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <section className="bg-white rounded-3xl p-6 border border-[var(--ink-200)]" style={{ boxShadow: 'var(--shadow-sm)' }}>
              <h2 className="text-lg font-bold text-[var(--ink-900)] mb-5">Payment methods</h2>
              {stats.methodMap.size === 0 ? (
                <p className="text-[var(--ink-400)] text-sm text-center py-8">
                  No payments recorded for this date.
                </p>
              ) : (
                <ul className="space-y-4">
                  {[...stats.methodMap.entries()].map(([method, amount]) => {
                    const pct = stats.revenue > 0 ? (amount / stats.revenue) * 100 : 0;
                    return (
                      <li key={method}>
                        <div className="flex justify-between text-sm mb-1.5">
                          <span className="text-[var(--ink-700)] capitalize font-semibold">
                            {method.replace('_', ' ')}
                          </span>
                          <span className="font-mono text-[var(--ink-800)]">
                            RM {amount.toFixed(2)}
                            <span className="text-[var(--ink-400)] text-xs ml-2">{pct.toFixed(0)}%</span>
                          </span>
                        </div>
                        <div className="h-2.5 bg-[var(--ink-100)] rounded-full overflow-hidden">
                          <div
                            className="h-full rounded-full"
                            style={{
                              width: `${pct}%`,
                              background: 'linear-gradient(90deg, var(--brand-500), var(--brand-700))',
                            }}
                          />
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}

              {Math.abs(stats.cashRounding) >= 0.005 && (
                <p className="mt-4 flex justify-between text-sm text-[var(--ink-600)]">
                  <span>Cash 5 sen rounding (included above)</span>
                  <span className="font-mono">RM {stats.cashRounding.toFixed(2)}</span>
                </p>
              )}

              <ReconciliationBlock
                shifts={shifts}
                cashSales={stats.methodMap.get('cash') ?? 0}
                onCorrectFloat={admin ? setCorrecting : undefined}
              />
            </section>

            <section className="bg-white rounded-3xl p-6 border border-[var(--ink-200)]" style={{ boxShadow: 'var(--shadow-sm)' }}>
              <h2 className="text-lg font-bold text-[var(--ink-900)] mb-5">Top sellers</h2>
              {stats.topSellers.length === 0 ? (
                <p className="text-[var(--ink-400)] text-sm text-center py-8">
                  No items sold on this date.
                </p>
              ) : (
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-[var(--ink-500)] border-b border-[var(--ink-100)]">
                      <th className="pb-3 font-normal text-xs uppercase tracking-widest">Item</th>
                      <th className="pb-3 font-normal text-xs uppercase tracking-widest text-right">Qty</th>
                      <th className="pb-3 font-normal text-xs uppercase tracking-widest text-right">Revenue</th>
                    </tr>
                  </thead>
                  <tbody>
                    {stats.topSellers.map(([name, s], idx) => (
                      <tr key={name} className="border-b border-[var(--ink-100)]/60 last:border-0">
                        <td className="py-2.5 text-[var(--ink-800)]">
                          <span className="inline-flex items-center gap-2">
                            <span className={`w-5 h-5 rounded-full text-[9px] font-bold flex items-center justify-center ${
                              idx === 0
                                ? 'bg-[var(--gold-400)] text-black'
                                : idx < 3
                                ? 'bg-[var(--brand-100)] text-[var(--brand-700)]'
                                : 'bg-[var(--ink-100)] text-[var(--ink-500)]'
                            }`}>
                              {idx + 1}
                            </span>
                            <span>{name}</span>
                          </span>
                        </td>
                        <td className="py-2.5 text-right font-mono text-[var(--ink-700)]">{s.qty}</td>
                        <td className="py-2.5 text-right font-mono text-[var(--brand-700)] font-semibold">
                          RM {s.revenue.toFixed(2)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </section>
          </div>

          {correcting && (
            <CorrectFloatModal
              shift={correcting}
              onCancel={() => setCorrecting(null)}
              onDone={() => {
                setCorrecting(null);
                setReloadTick((t) => t + 1);
              }}
            />
          )}

          <p className="mt-8 text-xs text-[var(--ink-400)] text-center">
            Report generated {new Date().toLocaleString('en-MY')}
          </p>
        </>
      )}
    </main>
  );
}

function ReconciliationBlock({
  shifts,
  cashSales,
  onCorrectFloat,
}: {
  shifts: { shift: Shift; summary: ShiftSummary | null }[];
  cashSales: number;
  onCorrectFloat?: (shift: Shift) => void;
}) {
  if (shifts.length === 0) {
    return (
      <div
        className="mt-6 p-4 rounded-2xl"
        style={{
          background: 'linear-gradient(135deg, var(--cream-100), var(--cream-200))',
        }}
      >
        <p className="text-[10px] uppercase tracking-widest text-[var(--ink-500)] font-semibold mb-1">
          Cash reconciliation
        </p>
        <p className="text-xs text-[var(--ink-500)] mb-2">Cash sales this day</p>
        <p className="text-2xl font-mono font-bold text-[var(--ink-800)]">
          RM {cashSales.toFixed(2)}
        </p>
        <p className="text-[10px] text-[var(--ink-500)] mt-2 leading-relaxed">
          No shift was opened for this date. Open a shift in the Cashier page to
          track opening float and drawer variance.
        </p>
      </div>
    );
  }

  return (
    <div className="mt-6 space-y-3">
      {shifts.map(({ shift, summary }, idx) => (
        <ShiftRecon
          key={shift.id}
          shift={shift}
          summary={summary}
          title={shifts.length > 1 ? `Cash reconciliation · shift ${idx + 1} of ${shifts.length}` : 'Cash reconciliation'}
          onCorrectFloat={onCorrectFloat ? () => onCorrectFloat(shift) : undefined}
        />
      ))}
    </div>
  );
}

// One shift's drawer: counted from the moment it opened until it closed.
// For a closed shift, expected and difference are the ones saved at close.
function ShiftRecon({
  shift,
  summary,
  title,
  onCorrectFloat,
}: {
  shift: Shift;
  summary: ShiftSummary | null;
  title: string;
  onCorrectFloat?: () => void;
}) {
  const closed = shift.closed_at != null;
  const counted = shift.closing_count != null ? Number(shift.closing_count) : null;
  // Shifts closed since drawer pay outs keep their own numbers from the
  // moment of closing; older ones are worked out again over their hours.
  const breakdown = summary && {
    opening_float: Number(shift.opening_float),
    cash_sales: shift.cash_sales != null ? Number(shift.cash_sales) : summary.cash_sales,
    cash_refunds: shift.cash_refunds != null ? Number(shift.cash_refunds) : summary.cash_refunds,
    pay_outs: shift.pay_outs != null ? Number(shift.pay_outs) : summary.pay_outs,
    pay_out_list: summary.pay_out_list,
    expected: closed && shift.expected_close != null ? Number(shift.expected_close) : summary.expected,
  };
  const variance =
    closed && shift.variance != null
      ? Number(shift.variance)
      : counted != null && breakdown ? counted - breakdown.expected : null;
  const good = variance != null && Math.abs(variance) < 0.05;

  return (
    <div
      className="p-4 rounded-2xl space-y-1 text-sm"
      style={{
        background: 'linear-gradient(135deg, var(--cream-100), var(--cream-200))',
      }}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2 mb-2">
        <p className="text-[10px] uppercase tracking-widest text-[var(--ink-500)] font-semibold">
          {title}
        </p>
        <p className="text-[11px] text-[var(--ink-500)] font-mono">
          {timeOf(shift.opened_at)} – {shift.closed_at ? timeOf(shift.closed_at) : 'still open'}
        </p>
      </div>
      {breakdown ? (
        <DrawerBreakdown summary={breakdown} openedBy={shift.opened_by} onCorrectFloat={onCorrectFloat} />
      ) : (
        <p className="text-xs text-[var(--ink-500)]">Could not load this shift&rsquo;s cash.</p>
      )}
      {counted != null && (
        <>
          <ReconRow
            label={`Total cash counted (including float)${shift.closed_by ? ` · ${shift.closed_by}` : ''}`}
            value={counted}
          />
          <div
            className={`flex justify-between font-bold rounded-lg px-2 py-1 mt-1 ${
              good
                ? 'bg-[var(--jade-100)] text-[var(--jade-600)]'
                : 'bg-[var(--brand-50)] text-[var(--brand-700)]'
            }`}
          >
            <span>{good ? 'Exact' : (variance ?? 0) < 0 ? 'Short' : 'Over'}</span>
            <span className="font-mono">RM {Math.abs(variance ?? 0).toFixed(2)}</span>
          </div>
          {shift.notes && (
            <p className="text-[10px] text-[var(--ink-500)] mt-1">Note: {shift.notes}</p>
          )}
        </>
      )}
      {!closed && (
        <p className="text-[10px] text-[var(--ink-500)] mt-2 leading-relaxed">
          Shift not yet closed. Close the shift from the Cashier page at end of day.
        </p>
      )}
    </div>
  );
}

function ReconRow({ label, value }: { label: string; value: number }) {
  return (
    <div className="flex justify-between text-[var(--ink-600)]">
      <span>{label}</span>
      <span className="font-mono">RM {value.toFixed(2)}</span>
    </div>
  );
}

function todayISO() {
  return businessTodayISO();
}

function Tile({ label, value, accent }: { label: string; value: string; accent?: boolean }) {
  return (
    <div
      className={`rounded-3xl p-5 ${accent ? 'text-white' : 'bg-white text-[var(--ink-900)] border border-[var(--ink-200)]'}`}
      style={
        accent
          ? {
              background: 'linear-gradient(135deg, var(--brand-600), var(--brand-800))',
              boxShadow: 'var(--shadow-brand)',
            }
          : { boxShadow: 'var(--shadow-sm)' }
      }
    >
      <p className={`text-[10px] uppercase tracking-[0.2em] ${accent ? 'text-white/70' : 'text-[var(--ink-500)]'} font-semibold`}>
        {label}
      </p>
      <p className="text-2xl font-bold font-mono mt-2 leading-none">{value}</p>
    </div>
  );
}
