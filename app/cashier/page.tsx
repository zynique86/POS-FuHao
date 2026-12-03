'use client';

// Cashier — redesigned. Voids, reprints, split bills, payment flows.

import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { supabase } from '@/lib/supabase';
import {
  fetchOpenShift,
  fetchShiftSummary,
  openShift,
  closeShift,
  type Shift,
  type ShiftSummary,
} from '@/lib/shifts';
import { getCurrentUser } from '@/lib/roles';
import { ExpenseForm } from '@/components/expense-form';
import {
  DrawerBreakdown,
  CorrectFloatModal,
  BIG_DIFFERENCE,
  rm,
  timeOf,
} from '@/components/shift-drawer';
import {
  PAY_METHOD_LABELS,
  type Order as BaseOrder,
  type OrderItem,
  type Payment,
  type PayMethod,
} from '@/lib/types';
import { removeOrder, changeTable, mergeOrders } from '@/lib/order-actions';
import { sizeFromOptions } from '@/lib/modifiers';
import { isTakeaway, orderCode, orderLabel, orderShortLabel, takeawayNumber } from '@/lib/order-type';
import { businessDayStartISO, businessTodayISO } from '@/lib/datetime';
import { useSettings } from '@/lib/use-settings';
import { cashDue } from '@/lib/pricing';
import { newRequestKey } from '@/lib/request-key';
import { PrinterTestButton } from '@/components/printer-test';
import {
  applyRowEvent,
  applyRowEventBuckets,
  type RealtimePayload,
} from '@/lib/realtime-reducers';
import { ADMIN_MAIN } from '@/lib/admin-layout';

type Order = BaseOrder & { items: OrderItem[]; payments: Payment[] };

// Keep this in sync with the paid-orders slice shown in the UI — the initial
// loadAll fetches the 20 most recent paid orders of the day; after Realtime
// updates we trim the same way so the list stays bounded.
const PAID_TODAY_LIMIT = 20;

// Net total for one payment method on an order, summing every row (so
// split bills count) and letting negative amounts (refunds) subtract.
// What a refund gives back, per method (each split payment is reversed on
// its own method by refund_order()).
function refundSplit(order: Order): [string, number][] {
  const m = new Map<string, number>();
  for (const p of order.payments ?? []) {
    // 'refunded' rows are the negative side of earlier partial refunds.
    if (p.status !== 'succeeded' && p.status !== 'refunded') continue;
    m.set(p.method, (m.get(p.method) ?? 0) + Number(p.amount));
  }
  return [...m.entries()].filter(([, a]) => Math.abs(a) >= 0.005);
}

type Screen =
  | { kind: 'closed' }
  | { kind: 'menu'; orderId: number }
  | { kind: 'pay'; orderId: number; amount: number; label?: string }
  | { kind: 'askReceipt'; orderId: number; title: string; sub: string; change: number }
  | { kind: 'split'; orderId: number }
  | { kind: 'void'; orderId: number; itemId: number }
  | { kind: 'refund'; orderId: number }
  | { kind: 'discount'; orderId: number }
  | { kind: 'changeTable'; orderId: number }
  | { kind: 'combine'; orderId: number; otherId: number }
  | { kind: 'removeOrder'; orderId: number }
  | { kind: 'openShift' }
  | { kind: 'closeShift' }
  | { kind: 'payOut' }
  | { kind: 'correctFloat' };

export default function CashierPage() {
  // Raw per-table state. The combined { ...order, items, payments } shape the
  // rest of the component renders is derived in a useMemo below so Realtime
  // payloads can be applied by table without rebuilding the merged list by
  // refetching everything.
  const [openOrders, setOpenOrders] = useState<BaseOrder[]>([]);
  const [paidOrders, setPaidOrders] = useState<BaseOrder[]>([]);
  const [items, setItems] = useState<OrderItem[]>([]);
  const [payments, setPayments] = useState<Payment[]>([]);
  const [loading, setLoading] = useState(true);
  const [screen, setScreen] = useState<Screen>({ kind: 'closed' });
  const [shift, setShift] = useState<Shift | null>(null);
  const [me, setMe] = useState<{ email: string | null; admin: boolean }>({ email: null, admin: false });

  // The Realtime handlers below are registered once on mount, so they must
  // not read openOrders/paidOrders from their closure — that would be the
  // empty mount-time snapshot, and a payment flipping an order to paid
  // would wipe the whole unpaid list until a manual refresh. Keep the latest
  // buckets in a ref and always go through setOrderBuckets().
  const bucketsRef = useRef<{ open: BaseOrder[]; paid: BaseOrder[] }>({ open: [], paid: [] });
  function setOrderBuckets(open: BaseOrder[], paid: BaseOrder[]) {
    bucketsRef.current = { open, paid };
    setOpenOrders(open);
    setPaidOrders(paid);
  }

  async function refreshShift() {
    setShift(await fetchOpenShift());
  }

  async function loadAll() {
    const [openRes, paidRes] = await Promise.all([
      supabase
        .from('orders')
        .select('*')
        .is('paid_at', null)
        .neq('status', 'void')       // removed orders drop off the unpaid list
        .order('created_at', { ascending: true }),
      supabase
        .from('orders')
        .select('*')
        .not('paid_at', 'is', null)
        .gte('paid_at', businessDayStartISO())
        .order('paid_at', { ascending: false })
        .limit(PAID_TODAY_LIMIT),
    ]);

    const openRows = (openRes.data ?? []) as BaseOrder[];
    const paidRows = (paidRes.data ?? []) as BaseOrder[];
    const ids = [...openRows, ...paidRows].map((o) => o.id);

    const [itemRes, payRes] = await Promise.all([
      ids.length
        ? supabase.from('order_items').select('*').in('order_id', ids)
        : Promise.resolve({ data: [] as OrderItem[] }),
      ids.length
        ? supabase.from('payments').select('*').in('order_id', ids)
        : Promise.resolve({ data: [] as Payment[] }),
    ]);

    setOrderBuckets(openRows, paidRows);
    setItems((itemRes.data ?? []) as OrderItem[]);
    setPayments((payRes.data ?? []) as Payment[]);
    setLoading(false);
  }

  // Predicates match the SELECT filters in loadAll so a Realtime payload lands
  // in the right bucket. `paidToday` is a server-side `.limit(20)` on initial
  // fetch; after Realtime pushes we trim in the useMemo below.
  function isUnpaid(o: BaseOrder): boolean {
    return o.paid_at == null && o.status !== 'void';
  }
  function isPaidToday(o: BaseOrder): boolean {
    if (o.paid_at == null) return false;
    return new Date(o.paid_at).getTime() >= new Date(businessDayStartISO()).getTime();
  }

  function handleOrderEvent(payload: RealtimePayload<BaseOrder>) {
    const res = applyRowEventBuckets(
      bucketsRef.current,
      payload,
      { open: isUnpaid, paid: isPaidToday },
    );
    if (!res.ok) {
      console.warn('[cashier] orders reducer fell back to refetch:', res.reason);
      loadAll();
      return;
    }
    setOrderBuckets(res.state.open, res.state.paid);
  }

  function handleItemEvent(payload: RealtimePayload<OrderItem>) {
    setItems((prev) => {
      const res = applyRowEvent(prev, payload);
      if (!res.ok) {
        console.warn('[cashier] order_items reducer fell back to refetch:', res.reason);
        loadAll();
        return prev;
      }
      return res.rows;
    });
  }

  function handlePaymentEvent(payload: RealtimePayload<Payment>) {
    setPayments((prev) => {
      const res = applyRowEvent(prev, payload);
      if (!res.ok) {
        console.warn('[cashier] payments reducer fell back to refetch:', res.reason);
        loadAll();
        return prev;
      }
      return res.rows;
    });
  }

  useEffect(() => {
    loadAll();
    refreshShift();
    getCurrentUser().then((u) => setMe({ email: u.email, admin: u.role === 'admin' }));
    const channel = supabase
      .channel('cashier')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'orders' },
        (p) => handleOrderEvent(p as unknown as RealtimePayload<BaseOrder>))
      .on('postgres_changes', { event: '*', schema: 'public', table: 'order_items' },
        (p) => handleItemEvent(p as unknown as RealtimePayload<OrderItem>))
      .on('postgres_changes', { event: '*', schema: 'public', table: 'payments' },
        (p) => handlePaymentEvent(p as unknown as RealtimePayload<Payment>))
      .on('postgres_changes', { event: '*', schema: 'public', table: 'shift_opens' },
        () => refreshShift())
      .subscribe((status) => {
        // Full refetch on (re)connect so we don't miss events that fired
        // between the socket dropping and resubscribing.
        if (status === 'SUBSCRIBED') loadAll();
      });
    return () => {
      supabase.removeChannel(channel);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Merged render shape — order rows plus their items & payments. Sort order
  // mirrors the server queries: unpaid oldest-first, paid newest-first.
  const orders = useMemo<Order[]>(() => {
    const sorted = [...openOrders].sort(
      (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime(),
    );
    return sorted.map((o) => ({
      ...o,
      items: items.filter((i) => i.order_id === o.id),
      payments: payments.filter((p) => p.order_id === o.id),
    }));
  }, [openOrders, items, payments]);

  const paidToday = useMemo<Order[]>(() => {
    const sorted = [...paidOrders].sort(
      (a, b) =>
        new Date(b.paid_at ?? 0).getTime() - new Date(a.paid_at ?? 0).getTime(),
    );
    return sorted.slice(0, PAID_TODAY_LIMIT).map((o) => ({
      ...o,
      items: items.filter((i) => i.order_id === o.id),
      payments: payments.filter((p) => p.order_id === o.id),
    }));
  }, [paidOrders, items, payments]);

  // The drawer for the open shift, worked out by the database:
  //   float + cash sales − cash refunds − drawer pay outs
  // counted from the shift's own start time, so a shift that runs past
  // midnight keeps adding up.  Refreshed when a payment or the shift
  // changes, after a pay out here, and every 30 s so a pay out made on
  // another device shows up too (staff can't receive expense changes live).
  const [summaryRaw, setSummary] = useState<ShiftSummary | null>(null);
  // Only the open shift's summary counts (a just-closed one is dropped).
  const summary = shift && summaryRaw?.shift_id === shift.id ? summaryRaw : null;
  const [summaryTick, setSummaryTick] = useState(0);
  const refreshSummary = () => setSummaryTick((t) => t + 1);
  // Admins only: staff can't see the drawer money (the database refuses
  // shift_cash_summary for them too, migrations/hide_drawer_from_staff.sql).
  useEffect(() => {
    if (!shift || !me.admin) return;
    let cancelled = false;
    fetchShiftSummary(shift.id)
      .then((v) => { if (!cancelled) setSummary(v); })
      .catch((e) => console.error('shift summary failed:', e));
    return () => { cancelled = true; };
  }, [shift, payments, summaryTick, me.admin]);
  useEffect(() => {
    if (!shift || !me.admin) return;
    const t = setInterval(refreshSummary, 30_000);
    return () => clearInterval(t);
  }, [shift, me.admin]);
  // Staff don't get live shift changes (the shift table is admin-only), so
  // check every 30 s whether a shift was opened or closed on another device.
  useEffect(() => {
    if (me.admin) return;
    const t = setInterval(refreshShift, 30_000);
    return () => clearInterval(t);
  }, [me.admin]);

  const activeOrder =
    screen.kind === 'closed'
      ? null
      : orders.find((o) => o.id === (screen as { orderId: number }).orderId) ??
        paidToday.find((o) => o.id === (screen as { orderId: number }).orderId) ??
        null;

  // Other unpaid bills on the same table (should be none; two bills on one
  // table happen when an order was sent to the wrong table and moved).
  function sameTableAs(o: Order): Order[] {
    if (isTakeaway(o) || o.table_number == null) return [];
    return orders.filter(
      (x) => x.id !== o.id && !isTakeaway(x) && x.table_number === o.table_number
    );
  }

  return (
    <main className={ADMIN_MAIN}>
      <header className="flex flex-wrap items-end justify-between gap-3 mb-6">
        <div>
          <p className="text-xs uppercase tracking-[0.2em] text-[var(--ink-500)]">
            Cashier
          </p>
          <h1 className="text-3xl md:text-4xl font-bold text-[var(--ink-900)] mt-1">
            Take Payment
          </h1>
        </div>
        <div className="flex items-center gap-4 text-sm">
          <PrinterTestButton />
          <StatChip label="Unpaid" value={orders.length} accent />
          <StatChip label="Paid today" value={paidToday.length} />
        </div>
      </header>

      <ShiftBanner
        shift={shift}
        summary={summary}
        admin={me.admin}
        onOpen={() => setScreen({ kind: 'openShift' })}
        onClose={() => setScreen({ kind: 'closeShift' })}
        onPayOut={() => setScreen({ kind: 'payOut' })}
      />

      {loading ? (
        <p className="text-[var(--ink-500)]">Loading…</p>
      ) : (
        <>
          {orders.length === 0 && paidToday.length === 0 && (
            <EmptyState />
          )}

          {orders.length > 0 && (
            <section className="mb-10">
              <SectionHead label="Unpaid orders" count={orders.length} />
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
                {orders.map((o) => (
                  <UnpaidCard
                    key={o.id}
                    order={o}
                    sharedTable={sameTableAs(o).length}
                    onOpen={() => setScreen({ kind: 'menu', orderId: o.id })}
                  />
                ))}
              </div>
            </section>
          )}

          {paidToday.length > 0 && (
            <section>
              <SectionHead label="Paid today" count={paidToday.length} />
              <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6 gap-3">
                {paidToday.map((o) => (
                  <PaidChip
                    key={o.id}
                    order={o}
                    onOpen={() => setScreen({ kind: 'menu', orderId: o.id })}
                  />
                ))}
              </div>
            </section>
          )}
        </>
      )}

      {activeOrder && screen.kind === 'menu' && (
        <OrderMenuModal
          order={activeOrder}
          onClose={() => setScreen({ kind: 'closed' })}
          onPayFull={(amount) =>
            setScreen({ kind: 'pay', orderId: activeOrder.id, amount })
          }
          onSplit={() => setScreen({ kind: 'split', orderId: activeOrder.id })}
          onVoidItem={(itemId) =>
            setScreen({ kind: 'void', orderId: activeOrder.id, itemId })
          }
          onReprint={async () => {
            // If the cashier said No at "Print receipt?", no receipt has
            // printed for this order yet: print it as a normal receipt (no
            // REPRINT banner, not logged as a reprint).  Bills printed before
            // payment (payload.bill) don't count as a receipt.
            const { data: prev } = await supabase
              .from('print_jobs')
              .select('payload')
              .eq('order_id', activeOrder.id)
              .eq('kind', 'receipt');
            const printedBefore =
              prev == null ||
              prev.some((j) => !(j.payload as { bill?: boolean } | null)?.bill);
            await supabase.from('print_jobs').insert({
              order_id: activeOrder.id,
              kind: 'receipt',
              station: 'cashier',
              payload: { reprint: printedBefore },
            });
            setScreen({ kind: 'closed' });
          }}
          onPrintBill={async () => {
            // Bill for the customer to check before paying.  Only queues a
            // print job: the order, its payments and the kitchen are not
            // touched.  The printer service prints any receipt job for an
            // unpaid order as "BILL - NOT PAID", and the database logs it in
            // Order Logs as "Reprinted bill (not paid yet)" (reprint: true).
            const { error } = await supabase.from('print_jobs').insert({
              order_id: activeOrder.id,
              kind: 'receipt',
              station: 'cashier',
              payload: { reprint: true, bill: true },
            });
            return error ? error.message : null;
          }}
          onRefund={() => setScreen({ kind: 'refund', orderId: activeOrder.id })}
          onDiscount={() => setScreen({ kind: 'discount', orderId: activeOrder.id })}
          onChangeTable={() => setScreen({ kind: 'changeTable', orderId: activeOrder.id })}
          onRemoveOrder={() => setScreen({ kind: 'removeOrder', orderId: activeOrder.id })}
          sameTable={activeOrder.paid_at ? [] : sameTableAs(activeOrder)}
          onCombine={(otherId) => setScreen({ kind: 'combine', orderId: activeOrder.id, otherId })}
        />
      )}

      {activeOrder && screen.kind === 'combine' && (() => {
        const other = orders.find((o) => o.id === screen.otherId);
        if (!other) return null;
        // The newer bill folds into the older one, so the first order
        // number (the one the table was given first) stays.
        const [from, into] =
          new Date(activeOrder.created_at).getTime() >= new Date(other.created_at).getTime()
            ? [activeOrder, other]
            : [other, activeOrder];
        return (
          <CombineModal
            from={from}
            into={into}
            onCancel={() => setScreen({ kind: 'menu', orderId: activeOrder.id })}
            onDone={(keptId) => setScreen({ kind: 'menu', orderId: keptId })}
          />
        );
      })()}

      {activeOrder && screen.kind === 'changeTable' && (
        <ChangeTableModal
          order={activeOrder}
          openOrders={orders}
          onCancel={() => setScreen({ kind: 'menu', orderId: activeOrder.id })}
          onDone={() => setScreen({ kind: 'closed' })}
        />
      )}

      {activeOrder && screen.kind === 'removeOrder' && (
        <RemoveOrderModal
          order={activeOrder}
          onCancel={() => setScreen({ kind: 'menu', orderId: activeOrder.id })}
          onDone={() => setScreen({ kind: 'closed' })}
        />
      )}

      {activeOrder && screen.kind === 'discount' && (
        <DiscountModal
          order={activeOrder}
          onCancel={() => setScreen({ kind: 'menu', orderId: activeOrder.id })}
          onDone={() => setScreen({ kind: 'menu', orderId: activeOrder.id })}
        />
      )}

      {activeOrder && screen.kind === 'pay' && (
        <PayModal
          order={activeOrder}
          amount={screen.amount}
          label={screen.label}
          onCancel={() => setScreen({ kind: 'menu', orderId: activeOrder.id })}
          onDone={async (ask) => {
            // Back to the order list with fresh data straight away, rather
            // than waiting on Realtime, so the remaining unpaid orders (and a
            // split bill's outstanding balance) show without a manual refresh.
            // When the payment closed the bill and no receipt was queued yet,
            // ask "Print receipt?" first (the payment is already saved).
            setScreen(ask ? { kind: 'askReceipt', ...ask } : { kind: 'closed' });
            await loadAll();
          }}
        />
      )}

      {screen.kind === 'askReceipt' && (
        <ReceiptPromptModal
          orderId={screen.orderId}
          title={screen.title}
          sub={screen.sub}
          change={screen.change}
          onDone={() => setScreen({ kind: 'closed' })}
        />
      )}

      {activeOrder && screen.kind === 'split' && (
        <SplitModal
          order={activeOrder}
          onCancel={() => setScreen({ kind: 'menu', orderId: activeOrder.id })}
          onPayPart={(amount, label) =>
            setScreen({ kind: 'pay', orderId: activeOrder.id, amount, label })
          }
        />
      )}

      {activeOrder && screen.kind === 'void' && (
        <VoidModal
          order={activeOrder}
          itemId={screen.itemId}
          onCancel={() => setScreen({ kind: 'menu', orderId: activeOrder.id })}
          onDone={() => setScreen({ kind: 'menu', orderId: activeOrder.id })}
        />
      )}

      {activeOrder && screen.kind === 'refund' && (
        <RefundModal
          order={activeOrder}
          onCancel={() => setScreen({ kind: 'menu', orderId: activeOrder.id })}
          onDone={() => setScreen({ kind: 'closed' })}
        />
      )}

      {screen.kind === 'openShift' && (
        <OpenShiftModal
          onCancel={() => setScreen({ kind: 'closed' })}
          onDone={async () => {
            await refreshShift();
            setScreen({ kind: 'closed' });
          }}
        />
      )}

      {screen.kind === 'closeShift' && shift && me.admin && (
        <CloseShiftModal
          shift={shift}
          summary={summary}
          admin={me.admin}
          onCorrectFloat={() => setScreen({ kind: 'correctFloat' })}
          onCancel={() => setScreen({ kind: 'closed' })}
          onDone={async () => {
            await refreshShift();
            setScreen({ kind: 'closed' });
          }}
        />
      )}

      {screen.kind === 'correctFloat' && shift && (
        <CorrectFloatModal
          shift={shift}
          onCancel={() => setScreen({ kind: 'closeShift' })}
          onDone={async () => {
            await refreshShift();
            setScreen({ kind: 'closeShift' });
          }}
        />
      )}

      {screen.kind === 'payOut' && shift && me.admin && (
        <ModalShell
          onClose={() => setScreen({ kind: 'closed' })}
          title="Pay out from drawer"
          sub="Cash taken out of the till, e.g. to buy ingredients"
        >
          <ExpenseForm
            kind="purchase"
            date={businessTodayISO()}
            actorEmail={me.email}
            drawer="locked"
            shiftOpen
            isToday
            onCancel={() => setScreen({ kind: 'closed' })}
            onSaved={() => {
              refreshSummary();
              setScreen({ kind: 'closed' });
            }}
          />
        </ModalShell>
      )}
    </main>
  );
}

// ─── shift banner ─────────────────────────────────────────────────────────

function ShiftBanner({
  shift,
  summary,
  admin,
  onOpen,
  onClose,
  onPayOut,
}: {
  shift: Shift | null;
  summary: ShiftSummary | null;
  admin: boolean;
  onOpen: () => void;
  onClose: () => void;
  onPayOut: () => void;
}) {
  if (!shift) {
    return (
      <div
        className="mb-6 rounded-2xl p-4 md:p-5 flex flex-wrap items-center justify-between gap-3"
        style={{
          background: 'linear-gradient(135deg, var(--cream-100), var(--cream-200))',
          border: '1px solid var(--cream-300)',
        }}
      >
        <div>
          <p className="text-[10px] uppercase tracking-[0.25em] text-[var(--ink-500)] font-semibold">
            No shift open
          </p>
          <p className="text-sm text-[var(--ink-700)] mt-0.5">
            Enter your opening cash float to start tracking the drawer.
          </p>
        </div>
        <button
          onClick={onOpen}
          className="text-white font-bold px-5 py-3 rounded-xl"
          style={{
            background: 'linear-gradient(135deg, var(--brand-600), var(--brand-800))',
            boxShadow: 'var(--shadow-brand)',
          }}
        >
          Open shift
        </button>
      </div>
    );
  }

  const buttons = (
    <>
      <button
        onClick={onPayOut}
        className="bg-white hover:bg-[var(--cream-100)] border border-[var(--ink-200)] text-[var(--ink-800)] font-bold px-4 py-2.5 rounded-xl text-sm"
      >
        💵 Pay out
      </button>
      <button
        onClick={onClose}
        className="bg-[var(--ink-800)] hover:bg-[var(--ink-900)] text-white font-bold px-4 py-2.5 rounded-xl text-sm"
      >
        Close shift
      </button>
    </>
  );

  // Staff: no money on screen and no Pay out / Close shift (admins only;
  // the database refuses both for staff, migrations/admin_only_close_payout.sql).
  if (!admin) {
    return (
      <div
        className="mb-6 rounded-2xl p-4 md:p-5 flex flex-wrap items-center justify-between gap-3"
        style={{
          background: 'linear-gradient(135deg, var(--brand-50), var(--cream-100))',
          border: '1px solid var(--brand-100)',
        }}
      >
        <BannerStat label="Shift opened" value={timeOf(shift.opened_at)} sub={shift.opened_by ? `by ${shift.opened_by}` : undefined} />
        <p className="text-sm text-[var(--ink-500)]">Pay outs and closing the shift are done by an admin.</p>
      </div>
    );
  }

  const cashIn = summary ? summary.cash_sales - summary.cash_refunds : null;

  return (
    <div
      className="mb-6 rounded-2xl p-4 md:p-5 grid grid-cols-2 md:grid-cols-5 gap-4 items-center"
      style={{
        background: 'linear-gradient(135deg, var(--brand-50), var(--cream-100))',
        border: '1px solid var(--brand-100)',
      }}
    >
      <BannerStat label="Shift opened" value={timeOf(shift.opened_at)} sub={shift.opened_by ? `by ${shift.opened_by}` : undefined} />
      <BannerStat label="Opening float" value={rm(Number(shift.opening_float))} mono />
      <BannerStat
        label="Cash sales"
        value={cashIn == null ? '…' : rm(cashIn)}
        sub={summary && summary.cash_refunds > 0 ? `after ${rm(summary.cash_refunds)} refunded` : undefined}
        mono
        accent
      />
      <BannerStat
        label="Paid out"
        value={summary ? `− ${rm(summary.pay_outs)}` : '…'}
        sub={summary && summary.pay_out_list.length > 0 ? `${summary.pay_out_list.length} pay out${summary.pay_out_list.length > 1 ? 's' : ''}` : undefined}
        mono
      />
      <BannerStat label="Expected in drawer" value={summary ? rm(summary.expected) : '…'} mono strong />
      <div className="col-span-2 md:col-span-5 flex flex-wrap justify-end gap-2">{buttons}</div>
    </div>
  );
}

function BannerStat({
  label, value, sub, mono, accent, strong,
}: {
  label: string; value: string; sub?: string; mono?: boolean; accent?: boolean; strong?: boolean;
}) {
  return (
    <div className="min-w-0">
      <p className="text-[10px] uppercase tracking-widest text-[var(--ink-500)] font-semibold">{label}</p>
      <p
        className={`${mono ? 'font-mono' : ''} font-bold mt-0.5 ${strong ? 'text-lg' : ''} ${
          accent ? 'text-[var(--brand-700)]' : 'text-[var(--ink-900)]'
        }`}
      >
        {value}
      </p>
      {sub && <p className="text-xs text-[var(--ink-500)] truncate">{sub}</p>}
    </div>
  );
}

// ─── open shift modal ─────────────────────────────────────────────────────

function OpenShiftModal({ onCancel, onDone }: { onCancel: () => void; onDone: () => void }) {
  const [float, setFloat] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function submit() {
    const n = Number(float);
    if (!Number.isFinite(n) || n < 0) return setErr('Enter a valid float amount');
    setBusy(true);
    try {
      const { data: userRes } = await supabase.auth.getUser();
      const by = userRes?.user?.email ?? 'staff';
      await openShift(n, by);
      onDone();
    } catch (e: unknown) {
      // Another cashier may have just opened a shift at the same moment.
      // Postgres code 23505 (unique_violation) comes back from the new
      // `shift_opens_business_date_open_uniq` index — treat it as a quiet
      // refresh instead of a scary error.
      const code = (typeof e === 'object' && e !== null && 'code' in e)
        ? String((e as { code: unknown }).code)
        : '';
      if (code === '23505') {
        onDone();
        return;
      }
      const msg = e instanceof Error ? e.message : 'Failed to open shift';
      setErr(msg);
      setBusy(false);
    }
  }

  return (
    <ModalShell onClose={onCancel} title="Open shift" sub="Enter the opening cash float">
      <F label="Opening cash float (RM)">
        <input
          type="number"
          step="0.05"
          value={float}
          onChange={(e) => setFloat(e.target.value)}
          placeholder="200.00"
          className="w-full px-4 py-4 border border-[var(--ink-200)] rounded-2xl font-mono text-3xl focus:border-[var(--brand-500)] focus:outline-none focus:ring-4 focus:ring-[var(--brand-100)]"
          autoFocus
        />
      </F>
      {err && (
        <div className="bg-[var(--brand-50)] border border-[var(--brand-100)] text-[var(--brand-700)] p-2 rounded-xl mb-4 text-sm">
          {err}
        </div>
      )}
      <div className="grid grid-cols-2 gap-2">
        <SecondaryBtn onClick={onCancel} disabled={busy}>Cancel</SecondaryBtn>
        <PrimaryBtn onClick={submit} disabled={busy}>
          {busy ? 'Opening…' : 'Open shift'}
        </PrimaryBtn>
      </div>
    </ModalShell>
  );
}

// ─── close shift modal ────────────────────────────────────────────────────

function CloseShiftModal({
  shift,
  summary,
  admin,
  onCorrectFloat,
  onCancel,
  onDone,
}: {
  shift: Shift;
  summary: ShiftSummary | null;
  // Staff count blind: no breakdown, no expected, no short/over.
  admin: boolean;
  onCorrectFloat: () => void;
  onCancel: () => void;
  onDone: () => void;
}) {
  const [count, setCount] = useState('');
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // Set when the difference is over RM 20 and Close was pressed once:
  // the second press closes anyway.
  const [confirmBig, setConfirmBig] = useState(false);

  const expected = admin ? summary?.expected ?? null : null;
  const counted = Number(count) || 0;
  const variance = count && expected != null ? Math.round((counted - expected) * 100) / 100 : 0;
  const big = Math.abs(variance) > BIG_DIFFERENCE;

  async function submit() {
    if (!count) return setErr('Enter the total cash in the drawer');
    if (!Number.isFinite(Number(count)) || Number(count) < 0) return setErr('Enter a valid amount');
    if (admin && expected == null) return setErr('Still loading the expected total, try again in a moment');
    if (big && !confirmBig) {
      setErr(null);
      setConfirmBig(true);
      return;
    }
    setBusy(true);
    try {
      const { data: userRes } = await supabase.auth.getUser();
      const by = userRes?.user?.email ?? 'staff';
      await closeShift(shift.id, counted, by, notes.trim() || undefined);
      onDone();
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : 'Failed to close shift';
      setErr(msg);
      setBusy(false);
    }
  }

  return (
    <ModalShell
      onClose={onCancel}
      title="Close shift"
      sub={`Opened ${timeOf(shift.opened_at)}${shift.opened_by ? ` by ${shift.opened_by}` : ''}`}
    >
      {admin ? (
        <div className="bg-[var(--cream-100)] rounded-2xl p-4 mb-4">
          {summary ? (
            <DrawerBreakdown summary={summary} onCorrectFloat={onCorrectFloat} />
          ) : (
            <p className="text-sm text-[var(--ink-500)]">Loading the drawer total…</p>
          )}
        </div>
      ) : (
        <div className="bg-[var(--cream-100)] rounded-2xl p-4 mb-4 text-sm text-[var(--ink-600)]">
          Count the cash and enter the total. An admin checks it against the day&apos;s sales.
        </div>
      )}

      <F label="Total cash in drawer (including float)">
        <input
          type="number"
          step="0.05"
          min={0}
          inputMode="decimal"
          value={count}
          onChange={(e) => { setCount(e.target.value); setConfirmBig(false); }}
          className="w-full px-4 py-4 border border-[var(--ink-200)] rounded-2xl font-mono text-3xl focus:border-[var(--brand-500)] focus:outline-none focus:ring-4 focus:ring-[var(--brand-100)]"
          autoFocus
        />
      </F>
      <p className="text-xs text-[var(--ink-500)] -mt-1 mb-4">
        Count every note and coin in the drawer, the float you started with included.
      </p>

      {count && expected != null && (
        <div
          className={`rounded-2xl p-3 mb-4 text-center ${
            Math.abs(variance) < 0.05
              ? 'bg-[var(--jade-100)] text-[var(--jade-600)]'
              : 'bg-[var(--brand-50)] text-[var(--brand-700)]'
          }`}
        >
          <p className="text-xs uppercase tracking-widest font-semibold">
            {Math.abs(variance) < 0.05 ? 'Exact' : variance < 0 ? 'Short' : 'Over'}
          </p>
          <p className="text-2xl font-bold font-mono">
            RM {Math.abs(variance).toFixed(2)}
          </p>
        </div>
      )}

      {confirmBig && (
        <div className="rounded-2xl border-2 border-[var(--brand-500)] bg-[var(--brand-50)] p-3 mb-4 text-sm text-[var(--brand-800)]">
          <p className="font-bold">
            The drawer is {variance < 0 ? 'short' : 'over'} by RM {Math.abs(variance).toFixed(2)}.
          </p>
          <p className="mt-1">
            Please count again, and check that every pay out was entered with the 💵 Pay out button
            {' '}and that the opening float is right.
            Add a note below to explain it, then press Close anyway.
          </p>
        </div>
      )}

      <F label={confirmBig ? 'Note (what happened?)' : 'Notes (optional)'}>
        <textarea
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          rows={2}
          placeholder="e.g. RM10 coin bag not counted"
          className="w-full px-3 py-2 border border-[var(--ink-200)] rounded-xl focus:border-[var(--brand-500)] focus:outline-none focus:ring-4 focus:ring-[var(--brand-100)]"
        />
      </F>

      {err && (
        <div className="bg-[var(--brand-50)] border border-[var(--brand-100)] text-[var(--brand-700)] p-2 rounded-xl mb-4 text-sm">
          {err}
        </div>
      )}

      <div className="grid grid-cols-2 gap-2">
        <SecondaryBtn onClick={confirmBig ? () => setConfirmBig(false) : onCancel} disabled={busy}>
          {confirmBig ? 'Recount' : 'Cancel'}
        </SecondaryBtn>
        <PrimaryBtn onClick={submit} disabled={busy || (admin && !summary)}>
          {busy ? 'Closing…' : confirmBig ? 'Close anyway' : 'Close shift'}
        </PrimaryBtn>
      </div>
    </ModalShell>
  );
}

// ─── refund modal ─────────────────────────────────────────────────────────

function RefundModal({
  order,
  onCancel,
  onDone,
}: {
  order: Order;
  onCancel: () => void;
  onDone: () => void;
}) {
  type RefundMode = 'items' | 'amount' | 'all';
  const [mode, setMode] = useState<RefundMode>('items');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // item id -> how many of that line to give back
  const [pick, setPick] = useState<Record<number, number>>({});
  const [amountText, setAmountText] = useState('');
  const methods = refundSplit(order).filter(([, a]) => a > 0);
  const [method, setMethod] = useState<string>(
    methods.find(([m]) => m === order.payment_method)?.[0] ?? methods[0]?.[0] ?? 'cash'
  );
  const lines = order.items.filter((i) => !i.voided_at);
  const left = methods.reduce((s, [, a]) => s + a, 0);
  const onMethod = methods.find(([m]) => m === method)?.[1] ?? 0;

  const itemsValue = lines.reduce((s, i) => s + (pick[i.id] ?? 0) * Number(i.price_at_time), 0);
  const typed = Number(amountText);
  const preview =
    mode === 'all' ? left : mode === 'items' ? itemsValue : Number.isFinite(typed) ? typed : 0;
  const rm2 = (n: number) => `RM ${n.toFixed(2)}`;

  function bump(id: number, max: number, d: number) {
    setPick((p) => {
      const next = Math.max(0, Math.min(max, (p[id] ?? 0) + d));
      const out = { ...p };
      if (next === 0) delete out[id];
      else out[id] = next;
      return out;
    });
  }

  async function confirm() {
    if (!reason.trim()) return setErr('Reason is required');
    if (mode !== 'all') {
      if (preview <= 0) {
        return setErr(mode === 'items' ? 'Pick at least one item' : 'Type the amount to give back');
      }
      if (preview > onMethod + 0.001) {
        return setErr(`Only ${rm2(onMethod)} was paid by ${PAY_METHOD_LABELS[method as PayMethod]?.label ?? method}`);
      }
    }
    setBusy(true);
    setErr(null);
    try {
      if (mode === 'all') {
        const { data: userRes } = await supabase.auth.getUser();
        const by = userRes?.user?.email ?? 'staff';
        // One atomic RPC: the order flips to 'refunded' only if it isn't
        // already, so a double click can't double-insert the negative
        // payment.
        const { error } = await supabase.rpc('refund_order', {
          p_order_id: order.id,
          p_reason: reason.trim(),
          p_by: by,
        });
        if (error) throw error;
      } else {
        // Partial refund (migrations/partial_refund.sql): voids the picked
        // items or lowers the bill by the typed amount, recomputes the total
        // and writes one negative payment on the chosen method.
        const { error } = await supabase.rpc('refund_partial', {
          p_order_id: order.id,
          p_items: mode === 'items'
            ? Object.entries(pick).map(([id, qty]) => ({ item_id: Number(id), qty }))
            : [],
          p_amount: mode === 'amount' ? Math.round(typed * 100) / 100 : 0,
          p_method: method,
          p_reason: reason.trim(),
        });
        if (error) {
          if (/refund_partial/.test(error.message) && /function|schema cache/i.test(error.message)) {
            throw new Error('Partial refund needs a one-time database update (migrations/partial_refund.sql). Ask the admin to run it.');
          }
          throw error;
        }
      }
      onDone();
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message
                : (typeof e === 'object' && e !== null && 'message' in e)
                  ? String((e as { message: unknown }).message)
                  : 'Refund failed';
      setErr(msg);
      setBusy(false);
    }
  }

  const tabs: { k: RefundMode; label: string }[] = [
    { k: 'items', label: 'Some items' },
    { k: 'amount', label: 'Type amount' },
    { k: 'all', label: 'Whole order' },
  ];

  return (
    <ModalShell onClose={onCancel} title="Refund" sub={orderLabel(order)}>
      <div role="tablist" className="grid grid-cols-3 gap-1 p-1 mb-4 rounded-2xl bg-[var(--cream-100)]">
        {tabs.map((t) => (
          <button
            key={t.k}
            role="tab"
            aria-selected={mode === t.k}
            onClick={() => { setMode(t.k); setErr(null); }}
            className={`py-2.5 rounded-xl text-sm font-bold transition ${
              mode === t.k ? 'bg-white text-[var(--brand-700)] shadow' : 'text-[var(--ink-500)]'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {mode === 'items' && (
        <ul className="space-y-2 mb-4 max-h-[38vh] overflow-y-auto">
          {lines.map((i) => {
            const n = pick[i.id] ?? 0;
            return (
              <li
                key={i.id}
                className={`flex items-center gap-3 p-3 rounded-2xl border ${
                  n > 0 ? 'border-[var(--brand-300,var(--brand-200))] bg-[var(--brand-50)]' : 'border-[var(--ink-200)]'
                }`}
              >
                <div className="min-w-0 flex-1">
                  <p className="font-semibold truncate">{i.name_snapshot}</p>
                  <p className="text-xs text-[var(--ink-500)] truncate">
                    {rm2(Number(i.price_at_time))} × {i.qty}
                    {i.options ? ` · ${i.options}` : ''}
                  </p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    onClick={() => bump(i.id, i.qty, -1)}
                    disabled={n === 0}
                    className="w-9 h-9 rounded-xl border border-[var(--ink-200)] font-bold disabled:opacity-30"
                    aria-label={`Less ${i.name_snapshot}`}
                  >
                    −
                  </button>
                  <span className="w-10 text-center font-mono font-bold">{n}/{i.qty}</span>
                  <button
                    onClick={() => bump(i.id, i.qty, 1)}
                    disabled={n >= i.qty}
                    className="w-9 h-9 rounded-xl border border-[var(--ink-200)] font-bold disabled:opacity-30"
                    aria-label={`More ${i.name_snapshot}`}
                  >
                    +
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {mode === 'amount' && (
        <F label="Amount to give back (RM)">
          <input
            value={amountText}
            onChange={(e) => setAmountText(e.target.value.replace(/[^0-9.]/g, ''))}
            inputMode="decimal"
            placeholder="e.g. 1.00"
            className="w-full px-4 py-3 text-2xl font-mono border border-[var(--ink-200)] rounded-xl focus:border-[var(--brand-500)] focus:outline-none focus:ring-4 focus:ring-[var(--brand-100)]"
            autoFocus
          />
        </F>
      )}

      <div className="bg-[var(--brand-50)] border border-[var(--brand-100)] rounded-2xl p-4 mb-4 text-center">
        <p className="text-xs uppercase tracking-widest text-[var(--ink-500)] font-semibold">
          Give back
        </p>
        <p className="text-4xl font-bold font-mono text-[var(--brand-700)] mt-1">
          {rm2(Math.max(0, preview))}
        </p>
        <p className="text-xs text-[var(--ink-500)] mt-1">
          {mode === 'all'
            ? <>Goes back the way it was paid:{' '}
                {methods.map(([m, a]) => `${PAY_METHOD_LABELS[m as PayMethod]?.label ?? m} ${rm2(a)}`).join(' · ') ||
                  (order.payment_method ?? 'cash')}</>
            : <>Bill {rm2(left)} → {rm2(Math.max(0, left - Math.max(0, preview)))}</>}
        </p>
      </div>

      {mode !== 'all' && methods.length > 1 && (
        <F label="Give back by">
          <div className="grid grid-cols-2 gap-2">
            {methods.map(([m, a]) => (
              <button
                key={m}
                onClick={() => setMethod(m)}
                className={`py-2.5 rounded-xl border text-sm font-bold ${
                  method === m ? 'border-[var(--brand-500)] bg-[var(--brand-50)] text-[var(--brand-700)]' : 'border-[var(--ink-200)]'
                }`}
              >
                {PAY_METHOD_LABELS[m as PayMethod]?.label ?? m} · {rm2(a)}
              </button>
            ))}
          </div>
        </F>
      )}

      <F label="Reason">
        <input
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder={mode === 'all' ? 'e.g. wrong order' : 'e.g. charged take away by mistake'}
          className="w-full px-4 py-3 border border-[var(--ink-200)] rounded-xl focus:border-[var(--brand-500)] focus:outline-none focus:ring-4 focus:ring-[var(--brand-100)]"
          autoFocus={mode === 'all'}
        />
      </F>

      {err && (
        <div className="bg-[var(--brand-50)] border border-[var(--brand-100)] text-[var(--brand-700)] p-2 rounded-xl mb-4 text-sm">
          {err}
        </div>
      )}

      <div className="grid grid-cols-2 gap-2">
        <SecondaryBtn onClick={onCancel} disabled={busy}>Cancel</SecondaryBtn>
        <PrimaryBtn onClick={confirm} disabled={busy}>
          {busy ? 'Refunding…' : `Refund ${rm2(Math.max(0, preview))}`}
        </PrimaryBtn>
      </div>
    </ModalShell>
  );
}

// ─── change table modal ───────────────────────────────────────────────────

function ChangeTableModal({
  order,
  openOrders,
  onCancel,
  onDone,
}: {
  order: Order;
  openOrders: Order[];
  onCancel: () => void;
  onDone: () => void;
}) {
  const [newTable, setNewTable] = useState<string>('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  // The bill already open on the typed table: moving there combines into it
  // (the database picks the oldest one if there are several).
  const typed = Number(newTable);
  const occupant =
    Number.isFinite(typed) && typed >= 1 && typed !== order.table_number
      ? openOrders.find((o) => o.id !== order.id && !isTakeaway(o) && o.table_number === typed) ?? null
      : null;

  async function confirm() {
    const to = Number(newTable);
    if (!Number.isFinite(to) || to < 1) return setErr('Enter a valid new table number');
    if (to === order.table_number) return setErr('That is already this order’s table');
    if (!reason.trim()) return setErr('Reason is required');
    setBusy(true);
    try {
      await changeTable(order.id, order.table_number, to, reason.trim());
      onDone();
    } catch (e: unknown) {
      setErr(e instanceof Error ? e.message : 'Could not change table');
      setBusy(false);
    }
  }

  return (
    <ModalShell onClose={onCancel} title="Change table" sub={orderCode(order)}>
      <div className="flex items-center justify-center gap-4 mb-5">
        <div className="text-center">
          <p className="text-[10px] uppercase tracking-widest text-[var(--ink-500)] font-semibold">From</p>
          <p className="text-4xl font-bold font-mono text-[var(--ink-900)]">{order.table_number}</p>
        </div>
        <span className="text-2xl text-[var(--ink-400)]">→</span>
        <div className="text-center">
          <p className="text-[10px] uppercase tracking-widest text-[var(--ink-500)] font-semibold">To</p>
          <input
            type="number"
            min={1}
            value={newTable}
            onChange={(e) => setNewTable(e.target.value)}
            placeholder="?"
            className="w-24 text-center font-mono text-4xl font-bold text-[var(--brand-700)] border-2 border-[var(--ink-200)] rounded-2xl py-1 focus:border-[var(--brand-500)] focus:outline-none focus:ring-4 focus:ring-[var(--brand-100)]"
            autoFocus
          />
        </div>
      </div>

      <F label="Reason">
        <input
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="e.g. customer moved to a bigger table"
          className="w-full px-4 py-3 border border-[var(--ink-200)] rounded-xl focus:border-[var(--brand-500)] focus:outline-none focus:ring-4 focus:ring-[var(--brand-100)]"
        />
      </F>

      {occupant && (
        <div className="bg-[var(--gold-400)]/15 border border-[var(--gold-400)]/40 text-[var(--ink-800)] p-3 rounded-xl mb-4 text-sm">
          <p className="font-bold">
            Table {typed} already has {orderCode(occupant)} open · RM {Number(occupant.total).toFixed(2)}
          </p>
          <p className="mt-1">
            {orderCode(order)} will be combined into {orderCode(occupant)}: one bill for the table.
            Items already sent to the kitchen are not printed again.
          </p>
        </div>
      )}

      {err && (
        <div className="bg-[var(--brand-50)] border border-[var(--brand-100)] text-[var(--brand-700)] p-2 rounded-xl mb-4 text-sm">
          {err}
        </div>
      )}

      <div className="grid grid-cols-2 gap-2">
        <SecondaryBtn onClick={onCancel} disabled={busy}>Cancel</SecondaryBtn>
        <PrimaryBtn onClick={confirm} disabled={busy}>
          {busy ? 'Moving…' : occupant ? 'Move & combine' : 'Move order'}
        </PrimaryBtn>
      </div>
    </ModalShell>
  );
}

// ─── combine bills modal ──────────────────────────────────────────────────

function CombineModal({
  from,
  into,
  onCancel,
  onDone,
}: {
  from: Order;
  into: Order;
  onCancel: () => void;
  onDone: (keptId: number) => void;
}) {
  const [reason, setReason] = useState('Two bills on the same table');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const fromCount = from.items.filter((i) => !i.voided_at).length;

  async function confirm() {
    setBusy(true);
    try {
      const res = await mergeOrders(from.id, into.id, reason);
      onDone(res.order_id);
    } catch (e: unknown) {
      setErr(e instanceof Error ? e.message : 'Could not combine the bills');
      setBusy(false);
    }
  }

  return (
    <ModalShell onClose={onCancel} title="Combine bills" sub={`Table ${into.table_number}`}>
      <div className="flex items-center justify-center gap-4 mb-4">
        <div className="text-center">
          <p className="text-[10px] uppercase tracking-widest text-[var(--ink-500)] font-semibold">Move</p>
          <p className="text-2xl font-bold font-mono text-[var(--ink-900)]">{orderCode(from)}</p>
          <p className="text-xs text-[var(--ink-500)]">
            {fromCount} item{fromCount === 1 ? '' : 's'} · RM {Number(from.total).toFixed(2)}
          </p>
        </div>
        <span className="text-2xl text-[var(--ink-400)]">→</span>
        <div className="text-center">
          <p className="text-[10px] uppercase tracking-widest text-[var(--ink-500)] font-semibold">Into</p>
          <p className="text-2xl font-bold font-mono text-[var(--brand-700)]">{orderCode(into)}</p>
          <p className="text-xs text-[var(--ink-500)]">RM {Number(into.total).toFixed(2)}</p>
        </div>
      </div>
      <p className="text-sm text-[var(--ink-600)] mb-4">
        All items move to {orderCode(into)} and the table gets one bill. {orderCode(from)} is
        closed. Items already sent to the kitchen are not printed again.
      </p>

      <F label="Reason">
        <input
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          className="w-full px-4 py-3 border border-[var(--ink-200)] rounded-xl focus:border-[var(--brand-500)] focus:outline-none focus:ring-4 focus:ring-[var(--brand-100)]"
        />
      </F>

      {err && (
        <div className="bg-[var(--brand-50)] border border-[var(--brand-100)] text-[var(--brand-700)] p-2 rounded-xl mb-4 text-sm">
          {err}
        </div>
      )}

      <div className="grid grid-cols-2 gap-2">
        <SecondaryBtn onClick={onCancel} disabled={busy}>Cancel</SecondaryBtn>
        <PrimaryBtn onClick={confirm} disabled={busy}>
          {busy ? 'Combining…' : 'Combine bills'}
        </PrimaryBtn>
      </div>
    </ModalShell>
  );
}

// ─── remove order modal ───────────────────────────────────────────────────

function RemoveOrderModal({
  order,
  onCancel,
  onDone,
}: {
  order: Order;
  onCancel: () => void;
  onDone: () => void;
}) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const activeCount = order.items.filter((i) => !i.voided_at).length;

  async function confirm() {
    if (!reason.trim()) return setErr('Reason is required');
    setBusy(true);
    try {
      await removeOrder(order.id, order.table_number, reason.trim());
      onDone();
    } catch (e: unknown) {
      setErr(e instanceof Error ? e.message : 'Could not remove order');
      setBusy(false);
    }
  }

  return (
    <ModalShell onClose={onCancel} title="Remove order" sub={orderLabel(order)}>
      <div className="bg-[var(--brand-50)] border border-[var(--brand-100)] rounded-2xl p-4 mb-4 text-center">
        <p className="text-sm text-[var(--ink-700)]">
          This removes the whole order ({activeCount} item{activeCount === 1 ? '' : 's'}) from the
          cashier and the kitchen / bar screens. It cannot be undone.
        </p>
      </div>

      <F label="Reason">
        <input
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="e.g. duplicate order, customer left"
          className="w-full px-4 py-3 border border-[var(--ink-200)] rounded-xl focus:border-[var(--brand-500)] focus:outline-none focus:ring-4 focus:ring-[var(--brand-100)]"
          autoFocus
        />
      </F>

      {err && (
        <div className="bg-[var(--brand-50)] border border-[var(--brand-100)] text-[var(--brand-700)] p-2 rounded-xl mb-4 text-sm">
          {err}
        </div>
      )}

      <div className="grid grid-cols-2 gap-2">
        <SecondaryBtn onClick={onCancel} disabled={busy}>Cancel</SecondaryBtn>
        <button
          onClick={confirm}
          disabled={busy}
          className="w-full text-white font-bold py-3 rounded-2xl transition disabled:opacity-60"
          style={{ background: 'linear-gradient(135deg, var(--brand-600), var(--brand-800))', boxShadow: 'var(--shadow-brand)' }}
        >
          {busy ? 'Removing…' : 'Remove order'}
        </button>
      </div>
    </ModalShell>
  );
}

function F({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block mb-3">
      <span className="block text-xs uppercase tracking-widest text-[var(--ink-500)] mb-1.5 font-semibold">
        {label}
      </span>
      {children}
    </label>
  );
}

// ─── small pieces ─────────────────────────────────────────────────────────

function StatChip({ label, value, accent }: { label: string; value: number; accent?: boolean }) {
  return (
    <div
      className={`px-3 py-2 rounded-2xl ${accent ? 'text-white' : 'bg-white text-[var(--ink-800)] border border-[var(--ink-200)]'}`}
      style={accent ? { background: 'linear-gradient(135deg, var(--brand-600), var(--brand-800))', boxShadow: 'var(--shadow-brand)' } : undefined}
    >
      <p className={`text-[10px] uppercase tracking-widest ${accent ? 'text-white/70' : 'text-[var(--ink-500)]'}`}>{label}</p>
      <p className="text-lg font-bold font-mono leading-tight">{value}</p>
    </div>
  );
}

function SectionHead({ label, count }: { label: string; count: number }) {
  return (
    <div className="flex items-baseline justify-between mb-3">
      <h2 className="text-xs uppercase tracking-widest text-[var(--ink-500)] font-semibold">
        {label}
      </h2>
      <span className="text-xs text-[var(--ink-400)]">{count}</span>
    </div>
  );
}

function EmptyState() {
  return (
    <div className="text-center py-20">
      <div className="text-6xl mb-3 opacity-40">🫖</div>
      <p className="text-lg text-[var(--ink-700)] font-semibold">All caught up</p>
      <p className="text-sm text-[var(--ink-500)] mt-1">
        New unpaid orders will appear here automatically.
      </p>
    </div>
  );
}

// ─── unpaid card ──────────────────────────────────────────────────────────

function UnpaidCard({
  order,
  onOpen,
  sharedTable = 0,
}: {
  order: Order;
  onOpen: () => void;
  sharedTable?: number;
}) {
  const active = order.items.filter((i) => !i.voided_at);
  const paidSoFar = order.payments.reduce((s, p) => s + Number(p.amount), 0);
  const remaining = Math.max(0, Number(order.total) - paidSoFar);
  const partial = paidSoFar > 0 && remaining > 0;
  return (
    <button
      onClick={onOpen}
      className="card-hover text-left bg-white rounded-2xl p-5 border border-[var(--ink-200)] w-full"
      style={{ boxShadow: 'var(--shadow-sm)' }}
    >
      <div className="flex items-baseline justify-between mb-3">
        {isTakeaway(order) ? (
          <div className="min-w-0">
            <p className="text-[10px] uppercase tracking-widest text-[var(--gold-600)] font-bold">🥡 Take away</p>
            <p className="text-2xl font-bold text-[var(--ink-900)]">{takeawayNumber(order)}</p>
            {order.customer_name && (
              <p className="text-xs text-[var(--ink-700)] font-semibold truncate">{order.customer_name}</p>
            )}
          </div>
        ) : (
          <div>
            <p className="text-[10px] uppercase tracking-widest text-[var(--ink-500)]">Table</p>
            <p className="text-2xl font-bold text-[var(--ink-900)]">{order.table_number}</p>
          </div>
        )}
        {!isTakeaway(order) && (
          <span className="text-sm font-bold text-[var(--ink-700)] font-mono">{orderCode(order)}</span>
        )}
      </div>
      <p className="text-xs text-[var(--ink-500)] mb-1">
        {active.length} item{active.length === 1 ? '' : 's'}
      </p>
      {order.taken_by_name && (
        <p className="text-[11px] text-[var(--ink-500)] mb-3">
          Taken by <b className="text-[var(--ink-800)]">{order.taken_by_name}</b>
        </p>
      )}
      <div className="flex items-baseline gap-3 border-t border-[var(--ink-100)] pt-3">
        <span className="text-sm text-[var(--ink-500)] flex-1">
          {partial ? 'Remaining' : 'Total'}
        </span>
        <span className="text-xl font-mono font-bold text-[var(--brand-700)] whitespace-nowrap">
          RM {(partial ? remaining : Number(order.total)).toFixed(2)}
        </span>
      </div>
      {sharedTable > 0 && (
        <p className="mt-2 text-[10px] text-[var(--gold-600)] font-semibold uppercase tracking-wider">
          ⚠ {sharedTable + 1} bills on this table · tap to combine
        </p>
      )}
      {partial && (
        <p className="mt-2 text-[10px] text-[var(--gold-600)] font-semibold uppercase tracking-wider">
          Split in progress · RM {paidSoFar.toFixed(2)} paid
        </p>
      )}
    </button>
  );
}

function PaidChip({ order, onOpen }: { order: Order; onOpen: () => void }) {
  return (
    <button
      onClick={onOpen}
      className="card-hover text-left bg-white rounded-xl px-3 py-2.5 border border-[var(--ink-200)]"
      style={{ boxShadow: 'var(--shadow-sm)' }}
    >
      <div className="flex items-baseline justify-between">
        <span className="font-bold text-[var(--ink-800)] text-sm font-mono">{orderShortLabel(order)}</span>
        <span className="text-[10px] text-[var(--ink-500)] truncate ml-2">
          {isTakeaway(order) ? order.customer_name || 'Take away' : `Table ${order.table_number ?? '—'}`}
        </span>
      </div>
      <div className="font-mono text-xs text-[var(--brand-700)] font-bold mt-1">
        RM {Number(order.total).toFixed(2)}
      </div>
    </button>
  );
}

// ─── order menu modal ─────────────────────────────────────────────────────

function OrderMenuModal({
  order,
  onClose,
  onPayFull,
  onSplit,
  onVoidItem,
  onReprint,
  onPrintBill,
  onRefund,
  onDiscount,
  onChangeTable,
  onRemoveOrder,
  sameTable = [],
  onCombine,
}: {
  order: Order;
  sameTable?: Order[];
  onCombine?: (otherId: number) => void;
  onClose: () => void;
  onPayFull: (amount: number) => void;
  onSplit: () => void;
  onVoidItem: (itemId: number) => void;
  onReprint: () => void;
  onPrintBill: () => Promise<string | null>;
  onRefund: () => void;
  onDiscount: () => void;
  onChangeTable: () => void;
  onRemoveOrder: () => void;
}) {
  const isPaid = !!order.paid_at;
  const [billState, setBillState] = useState<
    { kind: 'idle' } | { kind: 'busy' } | { kind: 'sent' } | { kind: 'error'; message: string }
  >({ kind: 'idle' });
  async function printBill() {
    if (billState.kind === 'busy') return;
    setBillState({ kind: 'busy' });
    try {
      const err = await onPrintBill();
      setBillState(err ? { kind: 'error', message: err } : { kind: 'sent' });
    } catch (e) {
      setBillState({ kind: 'error', message: e instanceof Error ? e.message : String(e) });
    }
  }
  const paidSoFar = order.payments.reduce((s, p) => s + Number(p.amount), 0);
  const remaining = Math.max(0, Number(order.total) - paidSoFar);

  return (
    <ModalShell
      onClose={onClose}
      title={orderLabel(order)}
      sub={isTakeaway(order) && order.customer_phone ? `📞 ${order.customer_phone}` : undefined}
    >
      {sameTable.map((o) => (
        <div
          key={o.id}
          className="flex items-center gap-3 bg-[var(--gold-400)]/15 border border-[var(--gold-400)]/40 rounded-xl p-3 mb-4 text-sm"
        >
          <span className="flex-1 text-[var(--ink-800)]">
            <b>Table {order.table_number}</b> also has {orderCode(o)} open · RM {Number(o.total).toFixed(2)}
          </span>
          {onCombine && (
            <button
              onClick={() => onCombine(o.id)}
              className="shrink-0 px-3 py-2 rounded-xl bg-[var(--brand-600)] text-white font-bold text-xs hover:bg-[var(--brand-700)]"
            >
              Combine bills
            </button>
          )}
        </div>
      ))}
      <ul className="space-y-1 mb-4 text-sm max-h-64 overflow-y-auto -mx-1 px-1">
        {order.items.map((i) => {
          const voided = !!i.voided_at;
          return (
            <li
              key={i.id}
              className={`flex items-center justify-between gap-2 py-1.5 ${
                voided ? 'text-[var(--ink-400)] line-through' : 'text-[var(--ink-800)]'
              }`}
            >
              <span className="flex-1 min-w-0 truncate">
                <span className="font-mono text-[var(--ink-400)]">{i.qty}×</span>{' '}
                {i.name_snapshot}
                {i.name_zh_snapshot && (
                  <span className="text-[var(--ink-400)]"> · {i.name_zh_snapshot}</span>
                )}
                {i.options && (
                  <span className="block text-[11px] text-[var(--gold-600)] font-semibold truncate">
                    {i.options}
                  </span>
                )}
              </span>
              <span className="font-mono w-20 text-right">
                RM {(Number(i.price_at_time) * i.qty).toFixed(2)}
              </span>
              {!isPaid && !voided && (
                <button
                  onClick={() => onVoidItem(i.id)}
                  className="text-[10px] px-2 py-1 rounded-lg bg-[var(--brand-50)] text-[var(--brand-700)] hover:bg-[var(--brand-100)] font-bold uppercase tracking-wider shrink-0"
                >
                  Remove
                </button>
              )}
            </li>
          );
        })}
      </ul>

      <div className="text-sm space-y-1 border-t border-[var(--ink-100)] pt-4 mb-4">
        <BRow label="Subtotal" value={Number(order.subtotal ?? order.total)} />
        {Number(order.service_charge) > 0 && (
          <BRow label="Service" value={Number(order.service_charge)} />
        )}
        {Number(order.tax) > 0 && <BRow label="SST" value={Number(order.tax)} />}
        {Number(order.rounding) !== 0 && <BRow label="Rounding" value={Number(order.rounding)} />}
        {Number(order.discount) > 0 && (
          <div className="flex justify-between text-[var(--jade-600)]">
            <span>Discount{order.discount_reason ? ` · ${order.discount_reason}` : ''}</span>
            <span className="font-mono">− RM {Number(order.discount).toFixed(2)}</span>
          </div>
        )}
        <div className="flex justify-between text-lg font-bold text-[var(--ink-900)] pt-2 border-t border-[var(--ink-100)]">
          <span>Total</span>
          <span className="font-mono text-[var(--brand-700)]">
            RM {Number(order.total).toFixed(2)}
          </span>
        </div>
        {paidSoFar > 0 && !isPaid && (
          <>
            <BRow label="Paid so far" value={paidSoFar} />
            <div className="flex justify-between text-[var(--gold-600)] font-bold">
              <span>Remaining</span>
              <span className="font-mono">RM {remaining.toFixed(2)}</span>
            </div>
          </>
        )}
      </div>

      {!isPaid ? (
        <div className="space-y-2">
          <PrimaryBtn onClick={() => onPayFull(remaining)}>
            Pay RM {remaining.toFixed(2)}
          </PrimaryBtn>
          <SecondaryBtn onClick={printBill} disabled={billState.kind === 'busy'}>
            {billState.kind === 'busy'
              ? 'Sending bill…'
              : billState.kind === 'sent'
                ? '✓ Bill sent to printer · print again'
                : '🧾 Print bill'}
          </SecondaryBtn>
          {billState.kind === 'error' && (
            <p className="text-center text-xs font-semibold text-[var(--brand-700)] bg-[var(--brand-50)] py-2 px-3 rounded-xl">
              Bill not sent: {billState.message}
            </p>
          )}
          <div className="grid grid-cols-3 gap-2">
            <SecondaryBtn onClick={onDiscount}>
              {Number(order.discount) > 0 ? 'Edit discount' : 'Discount'}
            </SecondaryBtn>
            <SecondaryBtn onClick={onSplit}>Split bill</SecondaryBtn>
            {isTakeaway(order) ? (
              <span className="w-full flex items-center justify-center text-center text-xs font-semibold text-[var(--gold-600)] bg-[var(--gold-400)]/15 rounded-2xl px-2">
                🥡 Take away
              </span>
            ) : (
              <SecondaryBtn onClick={onChangeTable}>🔀 Change table</SecondaryBtn>
            )}
          </div>
          <div className="grid grid-cols-2 gap-2">
            {paidSoFar > 0 ? (
              <span
                className="w-full flex items-center justify-center text-center text-xs font-semibold text-[var(--ink-400)] bg-[var(--ink-100)] rounded-2xl px-2"
                title="This order already has a partial payment recorded — removing it would make that cash vanish from today's reconciliation. Collect/refund the paid amount first."
              >
                Can&apos;t remove · RM {paidSoFar.toFixed(2)} already paid
              </span>
            ) : (
              <button
                onClick={onRemoveOrder}
                className="w-full font-bold py-3 rounded-2xl transition text-[var(--brand-700)] bg-[var(--brand-50)] hover:bg-[var(--brand-100)] border border-[var(--brand-200)]"
              >
                🗑 Remove order
              </button>
            )}
            <SecondaryBtn onClick={onClose}>Close</SecondaryBtn>
          </div>
        </div>
      ) : (
        <div className="space-y-2">
          <PrimaryBtn onClick={onReprint}>🖨️ Reprint receipt</PrimaryBtn>
          {order.status !== 'refunded' && (
            <button
              onClick={onRefund}
              className="w-full font-bold py-3 rounded-2xl transition text-[var(--brand-700)] bg-[var(--brand-50)] hover:bg-[var(--brand-100)] border border-[var(--brand-200)]"
            >
              ↩ Refund
            </button>
          )}
          {order.status === 'refunded' && (
            <p className="text-center text-sm text-[var(--brand-700)] bg-[var(--brand-50)] py-2 rounded-xl font-semibold">
              This order has been refunded.
            </p>
          )}
          <SecondaryBtn onClick={onClose}>Close</SecondaryBtn>
        </div>
      )}
    </ModalShell>
  );
}

// ─── pay modal ────────────────────────────────────────────────────────────

function PayModal({
  order,
  amount,
  label,
  onCancel,
  onDone,
}: {
  order: Order;
  amount: number;
  label?: string;
  onCancel: () => void;
  // ask: set when this payment closed the bill and the receipt still needs
  // the cashier's Yes / No.
  onDone: (ask?: { orderId: number; title: string; sub: string; change: number }) => void;
}) {
  const [method, setMethod] = useState<PayMethod | null>(null);
  const [received, setReceived] = useState('');
  const [busy, setBusy] = useState(false);
  const settings = useSettings();
  // 5 sen rounding is for cash only; card / QR are charged the exact amount.
  const cash = cashDue(amount, settings);
  // One request key per payment attempt: a double tap or a retry after a
  // dropped connection returns the first result instead of paying twice.
  const requestKey = useRef<string>(newRequestKey());

  async function confirm() {
    if (!method || busy) return;
    setBusy(true);
    const receivedNum = method === 'cash' ? Number(received) : amount;

    // One atomic RPC: insert the payment, sum it against the order total,
    // and — if that covers the bill — mark the order paid and give it the
    // next receipt number, all under a row lock on the order. Cash is
    // rounded to 5 sen inside the database.  p_print_receipt: false leaves
    // the receipt out; the cashier is asked "Print receipt?" next.
    const args = {
      p_order_id: order.id,
      p_method: method,
      p_amount: amount,
      p_received: receivedNum,
      p_change_given: null,
      p_client_ref: requestKey.current,
    };
    let res = await supabase.rpc('record_payment', { ...args, p_print_receipt: false });
    if (res.error && isMissingPrintArg(res.error)) {
      // Database not updated yet (ask_print_receipt.sql): the old
      // record_payment has no p_print_receipt and nothing was saved.  Pay the
      // old way, which queues the receipt automatically, and skip the question.
      res = await supabase.rpc('record_payment', args);
    }
    if (res.error) {
      alert('Payment failed: ' + res.error.message);
      setBusy(false);
      return;
    }

    setBusy(false);
    const result = (res.data ?? {}) as { paid?: boolean; receipt_queued?: boolean; change?: number };
    if (result.paid && result.receipt_queued === false) {
      onDone({
        orderId: order.id,
        title: orderLabel(order),
        sub: orderCode(order),
        change: method === 'cash' ? Number(result.change ?? 0) : 0,
      });
    } else {
      onDone();
    }
  }

  return (
    <ModalShell onClose={onCancel} title={orderLabel(order)} sub={label ? label : orderCode(order)}>
      <div className="text-center mb-6 py-5 rounded-2xl"
           style={{ background: 'linear-gradient(135deg, var(--brand-50), var(--cream-100))' }}>
        <p className="text-xs uppercase tracking-widest text-[var(--ink-500)]">Amount due</p>
        <p className="text-5xl font-bold font-mono text-[var(--brand-700)] mt-1">
          RM {amount.toFixed(2)}
        </p>
      </div>

      {!method && (
        <div className="grid grid-cols-3 gap-2">
          <MethodBtn onClick={() => setMethod('cash')} emoji="💵" label="Cash" />
          <MethodBtn onClick={() => setMethod('duitnow_qr')} emoji="📱" label="DuitNow" />
          <MethodBtn onClick={() => setMethod('card')} emoji="💳" label="Card" />
        </div>
      )}

      {method === 'cash' && (
        <div>
          {cash.rounding !== 0 && (
            <div className="mb-3 p-3 rounded-2xl bg-[var(--cream-100)] text-sm">
              <div className="flex justify-between text-[var(--ink-600)]">
                <span>Cash rounding (5 sen)</span>
                <span className="font-mono">{cash.rounding > 0 ? '+' : '−'}RM {Math.abs(cash.rounding).toFixed(2)}</span>
              </div>
              <div className="flex justify-between font-bold text-[var(--ink-900)] mt-1">
                <span>Collect in cash</span>
                <span className="font-mono">RM {cash.due.toFixed(2)}</span>
              </div>
            </div>
          )}
          <label className="block text-xs uppercase tracking-widest text-[var(--ink-500)] mb-2 font-semibold">
            Cash received
          </label>
          <input
            type="number"
            step="0.05"
            value={received}
            onChange={(e) => setReceived(e.target.value)}
            placeholder={cash.due.toFixed(2)}
            className="w-full px-4 py-4 text-3xl font-mono border-2 border-[var(--ink-200)] rounded-2xl mb-3 focus:border-[var(--brand-500)] focus:outline-none focus:ring-4 focus:ring-[var(--brand-100)]"
            autoFocus
          />
          {received && Number(received) + 0.001 >= cash.due && (
            <div className="text-center mb-3 p-4 rounded-2xl bg-[var(--jade-100)]">
              <p className="text-xs uppercase tracking-widest text-[var(--jade-600)] font-semibold">
                Change to return
              </p>
              <p className="text-3xl font-bold font-mono text-[var(--jade-600)] mt-1">
                RM {Math.max(0, Number(received) - cash.due).toFixed(2)}
              </p>
            </div>
          )}
          <ConfirmBtn onClick={confirm} disabled={busy || !received || Number(received) + 0.001 < cash.due} busy={busy}>
            Confirm Cash Payment
          </ConfirmBtn>
        </div>
      )}

      {method === 'duitnow_qr' && (
        <DuitNowPanel amount={amount} code={orderCode(order)} busy={busy} onConfirm={confirm} />
      )}

      {method === 'card' && (
        <div className="text-center">
          <div className="bg-[var(--cream-100)] rounded-2xl p-6 mb-4">
            <p className="text-xs uppercase tracking-widest text-[var(--ink-500)] font-semibold">
              On your card terminal
            </p>
            <p className="text-sm text-[var(--ink-700)] font-semibold mt-2">Charge</p>
            <p className="text-3xl font-mono font-bold text-[var(--brand-700)] mt-1">
              RM {amount.toFixed(2)}
            </p>
          </div>
          <p className="text-xs text-[var(--ink-400)] mb-4">
            Once the card is approved on the EDC, press below
          </p>
          <ConfirmBtn onClick={confirm} disabled={busy} busy={busy}>
            Card Approved — Confirm
          </ConfirmBtn>
        </div>
      )}

      {method && (
        <button
          onClick={() => setMethod(null)}
          className="w-full mt-3 text-sm text-[var(--ink-500)] hover:text-[var(--brand-600)] font-semibold"
        >
          ← Change payment method
        </button>
      )}
    </ModalShell>
  );
}

// PostgREST answers PGRST202 when no record_payment takes p_print_receipt,
// i.e. ask_print_receipt.sql has not been run on the database yet.
function isMissingPrintArg(error: { code?: string; message?: string }): boolean {
  return error.code === 'PGRST202' || /p_print_receipt/.test(error.message ?? '');
}

// ─── print receipt? ─────────────────────────────────────────────────────
// Shown after a payment closes the bill.  The payment, receipt number and
// paid status are already saved; this only decides whether the customer
// receipt prints.  Yes queues the same print job record_payment used to
// (reprint: false, so it is not logged as a reprint).  No, ✕ or a tap
// outside prints nothing; "Reprint receipt" on the paid order still works.
function ReceiptPromptModal({
  orderId,
  title,
  sub,
  change,
  onDone,
}: {
  orderId: number;
  title: string;
  sub: string;
  change: number;
  onDone: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function printIt() {
    if (busy) return;
    setBusy(true);
    setErr(null);
    const { error } = await supabase.from('print_jobs').insert({
      order_id: orderId,
      kind: 'receipt',
      station: 'cashier',
      payload: { reprint: false },
    });
    setBusy(false);
    if (error) {
      setErr('Could not send the receipt to the printer: ' + error.message);
      return;
    }
    onDone();
  }

  return (
    <ModalShell onClose={() => { if (!busy) onDone(); }} title={title} sub={sub}>
      <div className="text-center mb-5 py-4 rounded-2xl bg-[var(--jade-100)]">
        <p className="text-lg font-bold text-[var(--jade-600)]">✓ Payment recorded</p>
        {change > 0.004 && (
          <>
            <p className="text-xs uppercase tracking-widest text-[var(--jade-600)] font-semibold mt-2">
              Change to return
            </p>
            <p className="text-3xl font-bold font-mono text-[var(--jade-600)]">
              RM {change.toFixed(2)}
            </p>
          </>
        )}
      </div>

      <p className="text-center text-2xl font-bold text-[var(--ink-900)] mb-4">Print receipt?</p>

      {err && (
        <p className="mb-3 p-3 rounded-xl text-sm font-semibold text-[var(--brand-700)] bg-[var(--brand-50)]">
          {err}
        </p>
      )}

      <div className="grid grid-cols-2 gap-3">
        <button
          onClick={printIt}
          disabled={busy}
          autoFocus
          className="text-white font-bold text-2xl py-7 rounded-2xl transition disabled:opacity-60 focus:outline-none focus:ring-4 focus:ring-[var(--brand-200)]"
          style={{
            background: 'linear-gradient(135deg, var(--brand-600), var(--brand-800))',
            boxShadow: 'var(--shadow-brand)',
          }}
        >
          {busy ? 'Sending…' : err ? '🖨️ Try again' : '🖨️ Yes'}
        </button>
        <button
          onClick={onDone}
          disabled={busy}
          className="font-bold text-2xl py-7 rounded-2xl transition disabled:opacity-60 bg-[var(--cream-100)] hover:bg-[var(--cream-200)] text-[var(--ink-800)] border-2 border-[var(--ink-200)]"
        >
          No
        </button>
      </div>
      <p className="text-center text-xs text-[var(--ink-400)] mt-3">
        Pressed No by mistake? Open the order under Paid today and tap Reprint receipt.
      </p>
    </ModalShell>
  );
}

// ─── DuitNow QR ──────────────────────────────────────────────────────────
// Shows the shop's static TNG / DuitNow QR (uploaded in Admin > Settings >
// QR payment). Until one is uploaded the panel shows a decorative
// placeholder and points the cashier to the upload screen.
function DuitNowPanel({
  amount,
  code,
  busy,
  onConfirm,
}: {
  amount: number;
  code: string;
  busy: boolean;
  onConfirm: () => void;
}) {
  const settings = useSettings();
  const shopQrUrl = (settings.payment_qr_url || '').trim();
  const [fullScreen, setFullScreen] = useState(false);
  // A static QR has no amount inside it, so the customer types the amount in
  // their app — show it big, and make the cashier check the money arrived.
  if (shopQrUrl) {
    return (
      <div className="text-center">
        <p className="text-sm text-[var(--ink-500)] mb-1">Customer scans and enters</p>
        <p className="text-3xl font-bold font-mono text-[var(--brand-700)] mb-3">RM {amount.toFixed(2)}</p>
        <button
          type="button"
          onClick={() => setFullScreen(true)}
          className="block w-full mb-2 rounded-2xl border border-[var(--ink-200)] bg-white p-2"
          aria-label="Show QR full screen"
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={shopQrUrl} alt="Shop payment QR" className="mx-auto max-h-[52vh] w-auto rounded-xl" />
        </button>
        <button
          type="button"
          onClick={() => setFullScreen(true)}
          className="w-full mb-3 py-3 rounded-2xl text-sm font-bold border-2 border-[var(--brand-500)] text-[var(--brand-700)] bg-[var(--brand-50)]"
        >
          ⛶ Show full screen to customer
        </button>
        <p className="text-xs text-[var(--ink-500)] mb-4">
          Check that RM {amount.toFixed(2)} has arrived in the shop&apos;s eWallet before confirming.
        </p>
        <ConfirmBtn onClick={onConfirm} disabled={busy} busy={busy}>
          Payment Received — Confirm
        </ConfirmBtn>
        {fullScreen && (
          <QrFullScreen url={shopQrUrl} amount={amount} code={code} onClose={() => setFullScreen(false)} />
        )}
      </div>
    );
  }

  return (
    <div className="text-center">
      <p className="text-sm text-[var(--ink-500)] mb-3">Show this QR to the customer</p>
      <div
        className="inline-block p-5 rounded-2xl mb-3"
        style={{ background: 'linear-gradient(135deg, var(--brand-600), var(--brand-800))' }}
      >
        <div className="w-48 h-48 bg-white rounded-xl p-3 flex items-center justify-center">
          <div className="w-full h-full bg-[url('data:image/svg+xml;utf8,<svg%20xmlns=%22http://www.w3.org/2000/svg%22%20viewBox=%220%200%2032%2032%22><rect%20fill=%22white%22%20width=%2232%22%20height=%2232%22/><g%20fill=%22black%22><rect%20x=%220%22%20y=%220%22%20width=%227%22%20height=%227%22/><rect%20x=%222%22%20y=%222%22%20width=%223%22%20height=%223%22%20fill=%22white%22/><rect%20x=%2225%22%20y=%220%22%20width=%227%22%20height=%227%22/><rect%20x=%2227%22%20y=%222%22%20width=%223%22%20height=%223%22%20fill=%22white%22/><rect%20x=%220%22%20y=%2225%22%20width=%227%22%20height=%227%22/><rect%20x=%222%22%20y=%2227%22%20width=%223%22%20height=%223%22%20fill=%22white%22/><rect%20x=%229%22%20y=%222%22%20width=%222%22%20height=%222%22/><rect%20x=%2213%22%20y=%222%22%20width=%222%22%20height=%222%22/><rect%20x=%2217%22%20y=%222%22%20width=%222%22%20height=%222%22/><rect%20x=%2221%22%20y=%222%22%20width=%222%22%20height=%222%22/><rect%20x=%229%22%20y=%229%22%20width=%2214%22%20height=%2214%22/><rect%20x=%2211%22%20y=%2211%22%20width=%2210%22%20height=%2210%22%20fill=%22white%22/><rect%20x=%2213%22%20y=%2213%22%20width=%206%22%20height=%206%22/></g></svg>')] bg-contain bg-no-repeat bg-center" />
        </div>
      </div>
      <p className="text-xs text-[var(--ink-400)] mb-4">
        No shop QR yet. Upload it in Admin &gt; Settings &gt; QR payment.
      </p>
      <ConfirmBtn onClick={onConfirm} disabled={busy} busy={busy}>
        Customer Paid — Confirm
      </ConfirmBtn>
    </div>
  );
}

// Customer-facing view: turn the iPad / laptop screen to the customer.
// White background and the largest QR the screen allows, with the amount
// beside it (landscape) or above it (portrait). Tap anywhere to close.
function QrFullScreen({
  url,
  amount,
  code,
  onClose,
}: {
  url: string;
  amount: number;
  code: string;
  onClose: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // Portal to <body>: the payment modal keeps a CSS transform from its
  // entrance animation, which would trap a `fixed` child inside the modal.
  return createPortal(
    <div
      className="fixed inset-0 z-[60] bg-white flex flex-col landscape:flex-row items-center justify-center gap-4 landscape:gap-10 p-4"
      onClick={(e) => {
        e.stopPropagation();
        onClose();
      }}
      role="dialog"
      aria-label="Payment QR"
    >
      <div className="text-center shrink-0">
        <p className="text-base md:text-xl uppercase tracking-widest text-[var(--ink-500)] font-semibold">Please pay</p>
        <p className="text-5xl md:text-7xl font-bold font-mono text-[var(--brand-700)] mt-1">RM {amount.toFixed(2)}</p>
        <p className="text-sm md:text-base text-[var(--ink-500)] mt-3">Scan with Touch &apos;n Go or any banking app</p>
        <p className="text-xs text-[var(--ink-400)] font-mono mt-1">Order {code}</p>
      </div>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={url}
        alt="Shop payment QR"
        className="min-h-0 flex-1 max-h-[70vh] landscape:max-h-[94vh] w-auto max-w-full object-contain"
      />
      <p className="absolute bottom-3 left-0 right-0 text-center text-xs text-[var(--ink-400)]">Tap anywhere to close</p>
    </div>,
    document.body
  );
}

// ─── split ────────────────────────────────────────────────────────────────

function SplitModal({
  order,
  onCancel,
  onPayPart,
}: {
  order: Order;
  onCancel: () => void;
  onPayPart: (amount: number, label: string) => void;
}) {
  const [n, setN] = useState(2);
  const paidSoFar = order.payments.reduce((s, p) => s + Number(p.amount), 0);
  const remaining = Math.max(0, Number(order.total) - paidSoFar);
  const perHead = useMemo(() => Math.round((remaining / n) * 100) / 100, [remaining, n]);

  return (
    <ModalShell onClose={onCancel} title="Split bill" sub={orderLabel(order)}>
      <div className="text-center mb-6 py-4 rounded-2xl"
           style={{ background: 'linear-gradient(135deg, var(--brand-50), var(--cream-100))' }}>
        <p className="text-xs uppercase tracking-widest text-[var(--ink-500)]">Remaining to split</p>
        <p className="text-4xl font-bold font-mono text-[var(--brand-700)] mt-1">
          RM {remaining.toFixed(2)}
        </p>
      </div>

      <label className="block text-xs uppercase tracking-widest text-[var(--ink-500)] mb-2 font-semibold">
        Split into
      </label>
      <div className="flex items-center gap-3 mb-5 bg-[var(--cream-100)] rounded-2xl p-2">
        <button
          onClick={() => setN(Math.max(2, n - 1))}
          className="w-12 h-12 rounded-xl bg-white border border-[var(--ink-200)] text-xl font-bold hover:border-[var(--brand-400)]"
        >
          −
        </button>
        <div className="flex-1 text-center">
          <span className="text-3xl font-bold font-mono">{n}</span>
          <span className="text-sm text-[var(--ink-500)] ml-2">ways</span>
        </div>
        <button
          onClick={() => setN(Math.min(20, n + 1))}
          className="w-12 h-12 rounded-xl bg-white border border-[var(--ink-200)] text-xl font-bold hover:border-[var(--brand-400)]"
        >
          +
        </button>
      </div>

      <div className="bg-[var(--gold-400)]/15 border border-[var(--gold-400)]/40 rounded-2xl p-4 text-center mb-5">
        <p className="text-xs uppercase tracking-widest text-[var(--ink-500)]">Each person pays</p>
        <p className="text-3xl font-bold font-mono text-[var(--brand-700)] mt-1">
          RM {perHead.toFixed(2)}
        </p>
      </div>

      <p className="text-xs text-[var(--ink-500)] mb-4">
        Take payment one at a time. Order closes automatically when the full amount is paid.
      </p>

      <PrimaryBtn
        onClick={() =>
          onPayPart(perHead, `Split ${n} ways · RM ${perHead.toFixed(2)} each`)
        }
      >
        Take one share · RM {perHead.toFixed(2)}
      </PrimaryBtn>
      <SecondaryBtn onClick={onCancel}>Back</SecondaryBtn>
    </ModalShell>
  );
}

// ─── void ─────────────────────────────────────────────────────────────────

function VoidModal({
  order,
  itemId,
  onCancel,
  onDone,
}: {
  order: Order;
  itemId: number;
  onCancel: () => void;
  onDone: () => void;
}) {
  const item = order.items.find((i) => i.id === itemId);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  if (!item) return null;

  async function confirm() {
    if (!reason.trim()) return setErr('Reason is required');
    if (!item) return;
    setBusy(true);
    setErr(null);
    // One atomic database step (void_order_item): marks the line removed
    // with who + why, recomputes the bill at the rates this order was
    // charged at, sends the void slip to the station that cooked it and
    // writes the order log.  A sized dish is logged as "Fried Rice (2 people 2人份)".
    const removedSize = sizeFromOptions(item.options);
    const { error: voidErr } = await supabase.rpc('void_order_item', {
      p_item_id: itemId,
      p_reason: reason.trim(),
      p_item_label: removedSize ? `${item.name_snapshot} (${removedSize})` : item.name_snapshot,
    });
    if (voidErr) {
      alert('Remove failed: ' + voidErr.message);
      setBusy(false);
      return;
    }

    setBusy(false);
    onDone();
  }

  return (
    <ModalShell onClose={onCancel} title="Remove item" sub={orderLabel(order)}>
      <div className="bg-[var(--brand-50)] border border-[var(--brand-100)] rounded-2xl p-4 mb-4">
        <p className="text-[var(--ink-800)]">
          <span className="font-mono text-[var(--ink-500)]">{item.qty}×</span>{' '}
          <span className="font-semibold">{item.name_snapshot}</span>
          {item.name_zh_snapshot && <span className="text-[var(--ink-500)]"> · {item.name_zh_snapshot}</span>}
        </p>
        <p className="text-xs text-[var(--ink-500)] mt-1">
          Removes just this item and updates the bill. The station is notified.
        </p>
      </div>

      <label className="block text-xs uppercase tracking-widest text-[var(--ink-500)] mb-2 font-semibold">
        Reason (required — kitchen / bar will see)
      </label>
      <input
        value={reason}
        onChange={(e) => setReason(e.target.value)}
        placeholder="e.g. wrong order, customer changed mind"
        className="w-full px-4 py-3 border border-[var(--ink-200)] rounded-xl mb-4 focus:border-[var(--brand-500)] focus:outline-none focus:ring-4 focus:ring-[var(--brand-100)]"
        autoFocus
      />

      {err && (
        <div className="bg-[var(--brand-50)] border border-[var(--brand-100)] text-[var(--brand-700)] p-2 rounded-xl mb-4 text-sm">
          {err}
        </div>
      )}

      <div className="grid grid-cols-2 gap-2">
        <SecondaryBtn onClick={onCancel} disabled={busy}>Cancel</SecondaryBtn>
        <PrimaryBtn onClick={confirm} disabled={busy}>
          {busy ? 'Removing…' : 'Remove item'}
        </PrimaryBtn>
      </div>
    </ModalShell>
  );
}

// ─── discount modal ───────────────────────────────────────────────────────

function DiscountModal({
  order,
  onCancel,
  onDone,
}: {
  order: Order;
  onCancel: () => void;
  onDone: () => void;
}) {
  const [mode, setMode] = useState<'pct' | 'amount'>('amount');
  const [value, setValue] = useState<string>(
    Number(order.discount) > 0 ? String(order.discount) : ''
  );
  const [reason, setReason] = useState<string>(order.discount_reason ?? '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const subtotal = Number(order.subtotal ?? order.total) || 0;
  const svc = Number(order.service_charge) || 0;
  const tax = Number(order.tax) || 0;
  const grossBeforeDiscount = subtotal + svc + tax;

  const discount = useMemo(() => {
    const n = Number(value) || 0;
    if (n <= 0) return 0;
    if (mode === 'pct') return Math.min(grossBeforeDiscount, (grossBeforeDiscount * n) / 100);
    return Math.min(grossBeforeDiscount, n);
  }, [value, mode, grossBeforeDiscount]);

  const round2 = (n: number) => Math.round(n * 100) / 100;
  const newGross = Math.max(0, grossBeforeDiscount - discount);
  // No rounding here: 5 sen rounding is applied only when paying cash.
  const newTotal = round2(newGross);

  async function apply(clear: boolean = false) {
    if (!clear && discount > 0 && !reason.trim()) {
      setErr('A reason is required for a discount (it is saved in Order logs).');
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      // Recomputes against the order's CURRENT subtotal/service_charge/tax
      // inside the RPC, not the snapshot this modal opened with — if a
      // waiter adds an item while this modal is open, the discount is still
      // applied against the up-to-date bill instead of silently dropping
      // the new item's value.
      const { error } = await supabase.rpc('apply_discount', {
        p_order_id: order.id,
        p_mode: clear ? 'amount' : mode,
        p_value: clear ? 0 : Number(value) || 0,
        p_reason: clear ? null : (reason.trim() || null),
      });
      if (error) throw error;

      onDone();
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message
                : (typeof e === 'object' && e !== null && 'message' in e)
                  ? String((e as { message: unknown }).message)
                  : 'Failed to apply';
      setErr(msg);
      setBusy(false);
    }
  }

  return (
    <ModalShell onClose={onCancel} title="Discount" sub={orderLabel(order)}>
      <div className="grid grid-cols-2 gap-2 mb-4">
        <button
          onClick={() => setMode('amount')}
          className={`py-3 rounded-xl font-bold text-sm transition ${
            mode === 'amount'
              ? 'text-white'
              : 'bg-[var(--cream-100)] text-[var(--ink-700)] hover:bg-[var(--cream-200)]'
          }`}
          style={mode === 'amount' ? { background: 'linear-gradient(135deg, var(--brand-600), var(--brand-800))' } : undefined}
        >
          RM amount
        </button>
        <button
          onClick={() => setMode('pct')}
          className={`py-3 rounded-xl font-bold text-sm transition ${
            mode === 'pct'
              ? 'text-white'
              : 'bg-[var(--cream-100)] text-[var(--ink-700)] hover:bg-[var(--cream-200)]'
          }`}
          style={mode === 'pct' ? { background: 'linear-gradient(135deg, var(--brand-600), var(--brand-800))' } : undefined}
        >
          Percentage %
        </button>
      </div>

      <label className="block text-xs uppercase tracking-widest text-[var(--ink-500)] mb-1.5 font-semibold">
        {mode === 'pct' ? 'Percentage off (%)' : 'Amount off (RM)'}
      </label>
      <input
        type="number"
        inputMode="decimal"
        step={mode === 'pct' ? '1' : '0.05'}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        placeholder={mode === 'pct' ? '10' : '5.00'}
        className="w-full px-4 py-4 text-3xl font-mono border-2 border-[var(--ink-200)] rounded-2xl mb-4 focus:border-[var(--brand-500)] focus:outline-none focus:ring-4 focus:ring-[var(--brand-100)]"
        autoFocus
      />

      <label className="block text-xs uppercase tracking-widest text-[var(--ink-500)] mb-1.5 font-semibold">
        Reason (optional)
      </label>
      <input
        value={reason}
        onChange={(e) => setReason(e.target.value)}
        placeholder="e.g. regular customer, senior citizen"
        className="w-full px-4 py-3 border border-[var(--ink-200)] rounded-xl mb-4 focus:border-[var(--brand-500)] focus:outline-none focus:ring-4 focus:ring-[var(--brand-100)]"
      />

      {/* Preview */}
      <div className="bg-[var(--cream-100)] rounded-2xl p-4 mb-4 space-y-1 text-sm">
        <div className="flex justify-between text-[var(--ink-600)]">
          <span>Subtotal + service + SST</span>
          <span className="font-mono">RM {grossBeforeDiscount.toFixed(2)}</span>
        </div>
        {discount > 0 && (
          <div className="flex justify-between text-[var(--jade-600)] font-semibold">
            <span>Discount</span>
            <span className="font-mono">− RM {discount.toFixed(2)}</span>
          </div>
        )}
        <div className="flex justify-between text-lg font-bold text-[var(--ink-900)] pt-1 border-t border-[var(--cream-300)]">
          <span>New total</span>
          <span className="font-mono text-[var(--brand-700)]">RM {newTotal.toFixed(2)}</span>
        </div>
      </div>

      {err && (
        <div className="bg-[var(--brand-50)] border border-[var(--brand-100)] text-[var(--brand-700)] p-2 rounded-xl mb-3 text-sm">
          {err}
        </div>
      )}

      <div className="grid grid-cols-2 gap-2">
        {Number(order.discount) > 0 ? (
          <SecondaryBtn onClick={() => apply(true)} disabled={busy}>Clear discount</SecondaryBtn>
        ) : (
          <SecondaryBtn onClick={onCancel} disabled={busy}>Cancel</SecondaryBtn>
        )}
        <PrimaryBtn onClick={() => apply(false)} disabled={busy || discount === 0}>
          {busy ? 'Applying…' : `Apply · RM ${discount.toFixed(2)}`}
        </PrimaryBtn>
      </div>
    </ModalShell>
  );
}

// ─── shared ────────────────────────────────────────────────────────────────

function ModalShell({
  title,
  sub,
  onClose,
  children,
}: {
  title: string;
  sub?: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  return (
    <div
      className="fixed inset-0 bg-[var(--ink-900)]/50 backdrop-blur-sm flex items-center justify-center p-4 z-50"
      onClick={onClose}
    >
      <div
        className="bg-white rounded-3xl max-w-md w-full p-6 max-h-[95vh] overflow-y-auto animate-rise"
        onClick={(e) => e.stopPropagation()}
        style={{ boxShadow: 'var(--shadow-lg)' }}
      >
        <div className="flex justify-between items-baseline mb-5">
          <div>
            <h2 className="text-2xl font-bold text-[var(--ink-900)]">{title}</h2>
            {sub && <p className="text-xs text-[var(--ink-400)] font-mono mt-0.5">{sub}</p>}
          </div>
          <button
            onClick={onClose}
            className="w-9 h-9 rounded-full bg-[var(--ink-100)] hover:bg-[var(--ink-200)] text-[var(--ink-500)] text-base"
            aria-label="Close"
          >
            ✕
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

function BRow({ label, value }: { label: string; value: number }) {
  return (
    <div className="flex justify-between text-[var(--ink-500)]">
      <span>{label}</span>
      <span className="font-mono">RM {value.toFixed(2)}</span>
    </div>
  );
}

function MethodBtn({ onClick, emoji, label }: { onClick: () => void; emoji: string; label: string }) {
  return (
    <button
      onClick={onClick}
      className="bg-[var(--cream-100)] hover:bg-[var(--cream-200)] text-[var(--ink-800)] font-semibold py-5 rounded-2xl transition"
    >
      <div className="text-2xl mb-1">{emoji}</div>
      <div className="text-xs">{label}</div>
    </button>
  );
}

function PrimaryBtn({
  children,
  onClick,
  disabled,
}: {
  children: React.ReactNode;
  onClick?: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className="w-full text-white font-bold py-3.5 rounded-2xl transition disabled:opacity-60"
      style={{
        background: 'linear-gradient(135deg, var(--brand-600), var(--brand-800))',
        boxShadow: 'var(--shadow-brand)',
      }}
    >
      {children}
    </button>
  );
}

function SecondaryBtn({
  children,
  onClick,
  disabled,
}: {
  children: React.ReactNode;
  onClick?: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className="w-full bg-[var(--cream-100)] hover:bg-[var(--cream-200)] text-[var(--ink-800)] font-bold py-3 rounded-2xl transition disabled:opacity-60"
    >
      {children}
    </button>
  );
}

function ConfirmBtn({
  children,
  onClick,
  disabled,
  busy,
}: {
  children: React.ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  busy?: boolean;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className="w-full text-white font-bold py-3.5 rounded-2xl text-base transition disabled:opacity-60"
      style={{
        background: 'linear-gradient(135deg, var(--jade-500), var(--jade-600))',
        boxShadow: '0 10px 24px -8px rgb(5 150 105 / 0.35)',
      }}
    >
      {busy ? 'Recording…' : children}
    </button>
  );
}
