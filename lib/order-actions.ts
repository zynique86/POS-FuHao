// Order-level actions that ANY signed-in staff member can take — removing a
// whole order, or moving it to a different table.  Each action is written to
// `order_logs` with who did it and the reason, so there's an accountable trail.

import { supabase } from './supabase';
import { getCurrentUser } from './roles';
import type { OrderLog } from './types';

/**
 * Remove (void) a whole order.  Sets the order's status to 'void' so it drops
 * off the cashier's unpaid list AND off the kitchen / bar / counter screens
 * (those only show status = 'open').  Logs who removed it and why.
 */
export async function removeOrder(
  orderId: number,
  tableNumber: number | null,
  reason: string
): Promise<void> {
  const trimmed = reason.trim();
  if (!trimmed) throw new Error('A reason is required to remove an order.');

  // An order with partial payments already recorded (a split bill in
  // progress) voiding here would just drop that cash from the books — the
  // UI already hides this action in that case, but guard it here too since
  // removeOrder() has no other server-side enforcement.
  const { data: existingPayments, error: payErr } = await supabase
    .from('payments')
    .select('id')
    .eq('order_id', orderId)
    .limit(1);
  if (payErr) throw payErr;
  if (existingPayments && existingPayments.length > 0) {
    throw new Error(
      'This order already has a payment recorded. Refund it instead of removing it.'
    );
  }

  const me = await getCurrentUser();
  const now = new Date().toISOString();

  const { error } = await supabase
    .from('orders')
    .update({
      status: 'void',
      voided_at: now,
      void_reason: trimmed,
      voided_by: me.email,
    })
    .eq('id', orderId);
  if (error) throw error;

  // Best-effort log.  Don't block the action if the log table isn't migrated
  // yet — but surface the error to the console for the operator.
  const { error: logErr } = await supabase.from('order_logs').insert({
    order_id: orderId,
    table_number: tableNumber,
    action: 'remove_order',
    reason: trimmed,
    actor_email: me.email,
    actor_name: me.name,
  });
  if (logErr) console.error('order_logs insert (remove_order) failed:', logErr.message);
}

export type MoveResult = {
  /** true when the order was combined into a bill already open on the new table */
  merged: boolean;
  /** the order that now holds the items */
  order_id: number;
  into_code?: string;
  from_code?: string;
};

function rpcMissing(err: { code?: string; message?: string }): boolean {
  return err.code === 'PGRST202' || /could not find the function/i.test(err.message ?? '');
}

const NEEDS_UPDATE =
  'needs the database update (migrations/merge_orders.sql). Ask the admin to run it.';

/**
 * Move an order to a different table number.  If that table already has an
 * open bill, the order is combined into it (one bill, items kept, nothing
 * reprinted).  One database step: move_order_to_table() in
 * migrations/merge_orders.sql, which also writes the order log.
 */
export async function changeTable(
  orderId: number,
  fromTable: number | null,
  toTable: number,
  reason: string
): Promise<MoveResult> {
  const trimmed = reason.trim();
  if (!trimmed) throw new Error('A reason is required to change the table.');
  if (!Number.isFinite(toTable) || toTable < 1) {
    throw new Error('Enter a valid table number.');
  }

  const { data, error } = await supabase.rpc('move_order_to_table', {
    p_order_id: orderId,
    p_to_table: toTable,
    p_reason: trimmed,
  });
  if (!error) return data as MoveResult;
  if (!rpcMissing(error)) throw new Error(error.message);

  // Database not updated yet: only a move to a free table is allowed, so a
  // second bill can never be created on a table.
  const { data: taken, error: takenErr } = await supabase
    .from('orders')
    .select('id')
    .eq('table_number', toTable)
    .eq('order_type', 'dine_in')
    .is('paid_at', null)
    .in('status', ['open', 'closed'])
    .neq('id', orderId)
    .limit(1);
  if (takenErr) throw takenErr;
  if (taken && taken.length > 0) {
    throw new Error(`Table ${toTable} already has an open bill. Combining bills ${NEEDS_UPDATE}`);
  }

  const me = await getCurrentUser();
  const { error: upErr } = await supabase
    .from('orders')
    .update({ table_number: toTable })
    .eq('id', orderId);
  if (upErr) throw upErr;

  const { error: logErr } = await supabase.from('order_logs').insert({
    order_id: orderId,
    table_number: toTable,
    action: 'change_table',
    reason: trimmed,
    actor_email: me.email,
    actor_name: me.name,
    details: { from_table: fromTable, to_table: toTable },
  });
  if (logErr) console.error('order_logs insert (change_table) failed:', logErr.message);
  return { merged: false, order_id: orderId };
}

/**
 * Combine two open bills on the same table into one: every line of `fromId`
 * moves to `intoId`, `fromId` is closed as "Combined into …".  Nothing is
 * reprinted.  See merge_orders() in migrations/merge_orders.sql.
 */
export async function mergeOrders(fromId: number, intoId: number, reason: string): Promise<MoveResult> {
  const { data, error } = await supabase.rpc('merge_orders', {
    p_from: fromId,
    p_into: intoId,
    p_reason: reason.trim() || null,
  });
  if (error) {
    throw new Error(rpcMissing(error) ? `Combining bills ${NEEDS_UPDATE}` : error.message);
  }
  return data as MoveResult;
}

// Removing a single item is one database step now: void_order_item() in
// migrations/data_foundations.sql writes the order log itself.

export async function listOrderLogs(limit = 200, actions?: readonly string[]): Promise<OrderLog[]> {
  let q = supabase
    .from('order_logs')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(limit);
  if (actions && actions.length > 0) q = q.in('action', actions as string[]);
  const { data } = await q;
  return (data ?? []) as OrderLog[];
}
