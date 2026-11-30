'use client';

// Order and shop log — who removed, discounted or refunded an order, changed a
// table, or changed menu prices or tax settings, and why.  It can be added to
// but never edited or deleted (migrations/data_foundations.sql).
// Read-only accountability trail; any signed-in user can view it.

import { useEffect, useState } from 'react';
import { AdminPageHeader, EmptyState } from '@/components/ui';
import { listOrderLogs } from '@/lib/order-actions';
import { supabase } from '@/lib/supabase';
import type { Order, OrderLog } from '@/lib/types';
import { isTakeaway, orderCode, orderTypeOf, ORDER_TYPE_LABEL } from '@/lib/order-type';
import { ADMIN_MAIN } from '@/lib/admin-layout';

export default function OrderLogsPage() {
  const [logs, setLogs] = useState<OrderLog[]>([]);
  // The logged orders, so each row can show its number (D-012 / T-005).
  const [orders, setOrders] = useState<Map<number, Order>>(new Map());
  const [loading, setLoading] = useState(true);

  async function load() {
    const list = await listOrderLogs(300);
    const ids = [...new Set(list.map((l) => l.order_id).filter((id): id is number => id != null))];
    const map = new Map<number, Order>();
    if (ids.length > 0) {
      const { data } = await supabase.from('orders').select('*').in('id', ids);
      for (const o of (data ?? []) as Order[]) map.set(o.id, o);
    }
    setOrders(map);
    setLogs(list);
    setLoading(false);
  }

  useEffect(() => {
    load();
    const channel = supabase
      .channel('order-logs')
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'order_logs' }, () => load())
      .subscribe();
    return () => {
      supabase.removeChannel(channel);
    };
  }, []);

  return (
    <main className={ADMIN_MAIN}>
      <AdminPageHeader
        title="Order Log"
        sub="Every order removal and table change, with who did it and why."
      />

      {loading ? (
        <p className="text-[var(--ink-500)]">Loading…</p>
      ) : logs.length === 0 ? (
        <EmptyState emoji="📝" title="No actions yet" sub="Removals, discounts, refunds, table changes, custom items and menu or tax changes show up here." />
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 2xl:grid-cols-3 gap-2 md:gap-3 items-start">
          {logs.map((l) => (
            <LogRow key={l.id} log={l} order={l.order_id != null ? orders.get(l.order_id) : undefined} />
          ))}
        </div>
      )}
    </main>
  );
}

function LogRow({ log, order }: { log: OrderLog; order?: Order }) {
  const when = new Date(log.created_at).toLocaleString('en-MY');
  const from = (log.details?.from_table as number | string | undefined) ?? '?';
  const to = (log.details?.to_table as number | string | undefined) ?? '?';
  const itemName = log.details?.item_name as string | undefined;
  const itemQty = log.details?.qty as number | undefined;
  const itemPrice = log.details?.price as number | undefined;

  const badge =
    log.action === 'remove_order'
      ? { label: '🗑 Order removed', bg: 'var(--brand-50)', fg: 'var(--brand-700)' }
      : log.action === 'remove_item'
      ? { label: '✕ Item removed', bg: 'var(--brand-50)', fg: 'var(--brand-700)' }
      : log.action === 'custom_item'
      ? { label: '✎ Custom item', bg: 'var(--jade-100)', fg: 'var(--jade-600)' }
      : log.action === 'discount'
      ? { label: '％ Discount', bg: 'var(--jade-100)', fg: 'var(--jade-600)' }
      : log.action === 'refund'
      ? { label: '↩ Refund', bg: 'var(--brand-50)', fg: 'var(--brand-700)' }
      : log.action === 'menu_change'
      ? { label: '🍽 Menu change', bg: 'var(--cream-200)', fg: 'var(--ink-700)' }
      : log.action === 'settings_change'
      ? { label: '⚙ Settings change', bg: 'var(--cream-200)', fg: 'var(--ink-700)' }
      : { label: '🔀 Table change', bg: 'var(--gold-400)/15', fg: 'var(--gold-600)' };
  // Menu and settings changes aren't about one order.
  const shopWide = log.action === 'menu_change' || log.action === 'settings_change';
  const amount = log.details?.amount as number | undefined;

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
            {log.actor_name || log.actor_email || 'unknown'}
          </p>
          <p className="text-[11px] text-[var(--ink-400)] font-mono">{when}</p>
        </div>
      </div>

      {/* Body */}
      {shopWide ? (
        <p className="text-sm text-[var(--ink-900)] font-semibold break-words">{log.reason}</p>
      ) : (
      <>
      <p className="text-sm text-[var(--ink-900)] font-semibold">
        {order ? `Order ${orderCode(order)}` : `Order #${log.order_id ?? '—'}`}
        {log.action === 'change_table' ? (
          <span className="text-[var(--ink-500)] font-normal"> · Table {from} → {to}</span>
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
      {(log.action === 'discount' || log.action === 'refund') && typeof amount === 'number' && (
        <p className="text-sm text-[var(--ink-700)] font-mono">RM {amount.toFixed(2)}</p>
      )}
      <p className="text-sm text-[var(--ink-600)] break-words">“{log.reason}”</p>
      </>
      )}
    </div>
  );
}
