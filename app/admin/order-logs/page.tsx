'use client';

// Order and shop log — who removed, discounted, refunded or reprinted an
// order, changed a table, opened or closed a shift, paid cash out of the
// drawer, corrected a float, added an expense,
// changed the menu, settings or staff logins, and who signed in or out.
// Written by database triggers and RPCs; it can be added to but never edited
// or deleted (migrations/data_foundations.sql, migrations/activity_log.sql).

import { useEffect, useMemo, useRef, useState } from 'react';
import { AdminPageHeader, EmptyState } from '@/components/ui';
import { listOrderLogs } from '@/lib/order-actions';
import { supabase } from '@/lib/supabase';
import type { Order, OrderLog, OrderLogAction } from '@/lib/types';
import { isTakeaway, orderCode, orderTypeOf, ORDER_TYPE_LABEL } from '@/lib/order-type';
import { ADMIN_MAIN } from '@/lib/admin-layout';

type FilterKey = 'all' | 'orders' | 'cash' | 'menu' | 'staff';

const FILTERS: { key: FilterKey; label: string; actions: OrderLogAction[] | null }[] = [
  { key: 'all', label: 'All', actions: null },
  {
    key: 'orders',
    label: 'Orders',
    actions: ['remove_order', 'remove_item', 'change_table', 'custom_item', 'add_no_kitchen', 'discount', 'refund', 'reprint'],
  },
  {
    key: 'cash',
    label: 'Cash & shifts',
    actions: ['shift_open', 'shift_close', 'shift_change', 'float_correction', 'pay_out', 'expense', 'refund', 'discount', 'reprint'],
  },
  { key: 'menu', label: 'Menu & settings', actions: ['menu_change', 'settings_change'] },
  { key: 'staff', label: 'Staff & sign-ins', actions: ['staff_change', 'login', 'logout'] },
];

// Rows with no actor were made outside the app, normally in the Supabase
// dashboard (for example adding a staff login).
const DASHBOARD = 'Supabase dashboard';

function actorOf(log: OrderLog): string {
  return log.actor_name || log.actor_email || DASHBOARD;
}

export default function OrderLogsPage() {
  const [filter, setFilter] = useState<FilterKey>('all');
  const [person, setPerson] = useState<string>('');
  const [logs, setLogs] = useState<OrderLog[]>([]);
  // The logged orders, so each row can show its number (D-012 / T-005).
  const [orders, setOrders] = useState<Map<number, Order>>(new Map());
  const [loading, setLoading] = useState(true);
  // The filter the latest load is for, so a slow older load can't win.
  const filterRef = useRef<FilterKey>('all');

  async function load(key: FilterKey) {
    const actions = FILTERS.find((f) => f.key === key)?.actions ?? undefined;
    const list = await listOrderLogs(300, actions ?? undefined);
    if (filterRef.current !== key) return; // a newer filter was picked meanwhile
    const ids = [...new Set(list.map((l) => l.order_id).filter((id): id is number => id != null))];
    const map = new Map<number, Order>();
    if (ids.length > 0) {
      const { data } = await supabase.from('orders').select('*').in('id', ids);
      for (const o of (data ?? []) as Order[]) map.set(o.id, o);
    }
    if (filterRef.current !== key) return;
    setOrders(map);
    setLogs(list);
    setLoading(false);
  }

  function pickFilter(key: FilterKey) {
    filterRef.current = key;
    setFilter(key);
    setLoading(true);
    load(key);
  }

  useEffect(() => {
    load('all');
    const channel = supabase
      .channel('order-logs')
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'order_logs' }, () => load(filterRef.current))
      .subscribe();
    return () => {
      supabase.removeChannel(channel);
    };
  }, []);

  const people = useMemo(
    () => [...new Set(logs.map(actorOf))].sort((a, b) => a.localeCompare(b)),
    [logs]
  );
  const shown = person ? logs.filter((l) => actorOf(l) === person) : logs;

  return (
    <main className={ADMIN_MAIN}>
      <AdminPageHeader
        title="Order Log"
        sub="Removals, discounts, refunds, reprints, shifts, expenses, menu, settings, staff and sign-ins, with who and when."
      />

      <div className="flex flex-wrap items-center gap-2 mb-3 md:mb-4">
        {FILTERS.map((f) => (
          <button
            key={f.key}
            onClick={() => pickFilter(f.key)}
            aria-pressed={filter === f.key}
            className={`px-3 py-1.5 rounded-full text-xs font-semibold ${
              filter === f.key
                ? 'bg-[var(--brand-600)] text-white'
                : 'bg-white border border-[var(--ink-200)] text-[var(--ink-700)]'
            }`}
          >
            {f.label}
          </button>
        ))}
        <select
          value={person}
          onChange={(e) => setPerson(e.target.value)}
          aria-label="Filter by person"
          className="ml-auto px-3 py-1.5 rounded-full text-xs font-semibold bg-white border border-[var(--ink-200)] text-[var(--ink-700)] max-w-[12rem]"
        >
          <option value="">Everyone</option>
          {people.map((p) => (
            <option key={p} value={p}>{p}</option>
          ))}
        </select>
      </div>

      {loading ? (
        <p className="text-[var(--ink-500)]">Loading…</p>
      ) : shown.length === 0 ? (
        <EmptyState
          emoji="📝"
          title="Nothing here yet"
          sub="Removals, discounts, refunds, reprints, shifts, expenses, menu, settings, staff changes and sign-ins show up here."
        />
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 2xl:grid-cols-3 gap-2 md:gap-3 items-start">
          {shown.map((l) => (
            <LogRow key={l.id} log={l} order={l.order_id != null ? orders.get(l.order_id) : undefined} />
          ))}
        </div>
      )}
    </main>
  );
}

type Badge = { label: string; bg: string; fg: string };

const RED: Pick<Badge, 'bg' | 'fg'> = { bg: 'var(--brand-50)', fg: 'var(--brand-700)' };
const GREEN: Pick<Badge, 'bg' | 'fg'> = { bg: 'var(--jade-100)', fg: 'var(--jade-600)' };
const GREY: Pick<Badge, 'bg' | 'fg'> = { bg: 'var(--cream-200)', fg: 'var(--ink-700)' };
const GOLD: Pick<Badge, 'bg' | 'fg'> = { bg: 'var(--gold-400)/15', fg: 'var(--gold-600)' };

const BADGES: Record<OrderLogAction, Badge> = {
  remove_order: { label: '🗑 Order removed', ...RED },
  remove_item: { label: '✕ Item removed', ...RED },
  change_table: { label: '🔀 Table change', ...GOLD },
  custom_item: { label: '✎ Custom item', ...GREEN },
  add_no_kitchen: { label: '＋ Add to Order (not printed)', ...GOLD },
  discount: { label: '％ Discount', ...GREEN },
  refund: { label: '↩ Refund', ...RED },
  reprint: { label: '🖨 Reprint', ...GOLD },
  menu_change: { label: '🍽 Menu change', ...GREY },
  settings_change: { label: '⚙ Settings change', ...GREY },
  shift_open: { label: '🔓 Shift opened', ...GREEN },
  shift_close: { label: '🔒 Shift closed', ...GREEN },
  shift_change: { label: '✎ Shift edited', ...RED },
  float_correction: { label: '✎ Float corrected', ...RED },
  expense: { label: '💸 Expense', ...GOLD },
  pay_out: { label: '💵 Pay out', ...GOLD },
  staff_change: { label: '👤 Staff login', ...RED },
  login: { label: '→ Signed in', ...GREY },
  logout: { label: '← Signed out', ...GREY },
};

// "Mozilla/5.0 (iPad; CPU OS 17_0 …) … Safari" → "iPad · Safari"
function deviceOf(ua: string | undefined): string | null {
  if (!ua) return null;
  const device =
    /iPad/.test(ua) ? 'iPad'
    : /iPhone/.test(ua) ? 'iPhone'
    : /Android/.test(ua) ? (/Mobile/.test(ua) ? 'Android phone' : 'Android tablet')
    : /Windows/.test(ua) ? 'Windows PC'
    : /Macintosh|Mac OS X/.test(ua) ? 'Mac'
    : /Linux/.test(ua) ? 'Linux'
    : null;
  const browser =
    /Edg\//.test(ua) ? 'Edge'
    : /SamsungBrowser/.test(ua) ? 'Samsung Internet'
    : /Chrome\/|CriOS/.test(ua) ? 'Chrome'
    : /Firefox\/|FxiOS/.test(ua) ? 'Firefox'
    : /Safari\//.test(ua) ? 'Safari'
    : null;
  const parts = [device, browser].filter(Boolean);
  return parts.length ? parts.join(' · ') : ua.slice(0, 40);
}

function LogRow({ log, order }: { log: OrderLog; order?: Order }) {
  const when = new Date(log.created_at).toLocaleString('en-MY');
  const from = (log.details?.from_table as number | string | undefined) ?? '?';
  const to = (log.details?.to_table as number | string | undefined) ?? '?';
  const itemName = log.details?.item_name as string | undefined;
  const itemQty = log.details?.qty as number | undefined;
  const itemPrice = log.details?.price as number | undefined;
  const amount = log.details?.amount as number | undefined;

  const badge = BADGES[log.action] ?? { label: log.action, ...GREY };
  // Anything not about one order (menu, settings, shifts, expenses, staff,
  // sign-ins) shows its summary line instead of an order number.
  const shopWide = log.order_id == null;
  const short = log.action === 'shift_close' && Number(log.details?.variance ?? 0) < 0;
  const device =
    log.action === 'login' || log.action === 'logout'
      ? deviceOf(log.details?.user_agent as string | undefined)
      : null;
  const shiftNote = log.action === 'shift_close' ? (log.details?.notes as string | null | undefined) : null;

  return (
    <div
      className="bg-white rounded-2xl border border-[var(--ink-200)] p-3.5 md:p-4"
      style={{ boxShadow: 'var(--shadow-sm)' }}
    >
      {/* Top line: badge + who/when (who/when wraps under on phone) */}
      <div className="flex items-start justify-between gap-2 mb-1.5">
        <span
          className="text-[10px] px-2 py-1 rounded-lg font-bold uppercase tracking-widest shrink-0"
          style={{ background: badge.bg, color: badge.fg }}
        >
          {badge.label}
        </span>
        <div className="text-right min-w-0">
          <p className="text-xs md:text-sm font-semibold text-[var(--ink-800)] truncate">
            {actorOf(log)}
          </p>
          <p className="text-[11px] text-[var(--ink-400)] font-mono">{when}</p>
        </div>
      </div>

      {/* Body */}
      {shopWide ? (
        <>
          <p
            className="text-sm font-semibold break-words"
            style={{ color: short ? 'var(--brand-700)' : 'var(--ink-900)' }}
          >
            {log.reason}
          </p>
          {device && <p className="text-xs text-[var(--ink-500)]">{device}</p>}
          {shiftNote && <p className="text-sm text-[var(--ink-600)] break-words">“{shiftNote}”</p>}
        </>
      ) : (
      <>
      <p className="text-sm text-[var(--ink-900)] font-semibold">
        {order ? `Order ${orderCode(order)}` : `Order #${log.order_id ?? '—'}`}
        {log.action === 'change_table' ? (
          <span className="text-[var(--ink-500)] font-normal">
            {' '}· Table {from} → {to}
            {log.details?.merged === true && typeof log.details?.into_code === 'string' && (
              <> · combined into {String(log.details.into_code)}</>
            )}
          </span>
        ) : (
          <span className="text-[var(--ink-500)] font-normal">
            {log.table_number != null
              ? ` · Table ${log.table_number}`
              : (order && isTakeaway(order)) || log.details?.order_type === 'takeaway' || log.details?.order_type === 'phone'
              ? ` · ${order ? ORDER_TYPE_LABEL[orderTypeOf(order)] : log.details?.order_type === 'phone' ? 'Phone order' : 'Take away'}`
              : ' · Table —'}
          </span>
        )}
      </p>
      {(log.action === 'remove_item' || log.action === 'custom_item') && itemName && (
        <p className="text-sm text-[var(--ink-700)]">
          {itemQty ? `${itemQty}× ` : ''}{itemName}
          {log.action === 'custom_item' && typeof itemPrice === 'number' && (
            <span className="font-mono text-[var(--ink-500)]"> · RM {itemPrice.toFixed(2)} each</span>
          )}
        </p>
      )}
      {(log.action === 'discount' || log.action === 'refund' || log.action === 'reprint') && typeof amount === 'number' && (
        <p className="text-sm text-[var(--ink-700)] font-mono">RM {Number(amount).toFixed(2)}</p>
      )}
      {log.action === 'reprint' || log.action === 'add_no_kitchen' ? (
        <p className="text-sm text-[var(--ink-600)] break-words">{log.reason}</p>
      ) : (
        <p className="text-sm text-[var(--ink-600)] break-words">“{log.reason}”</p>
      )}
      </>
      )}
    </div>
  );
}
