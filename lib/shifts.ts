// Helpers for the shift_opens table.

import { supabase } from './supabase';
import { businessTodayISO } from './datetime';

export type Shift = {
  id: number;
  business_date: string;
  opened_at: string;
  opened_by: string | null;
  // Null for staff: they can't see the drawer money.
  opening_float: number | null;
  closed_at: string | null;
  closed_by: string | null;
  closing_count: number | null;
  expected_close: number | null;
  variance: number | null;
  notes: string | null;
  // Filled in by the database when the shift closes (null on shifts closed
  // before drawer pay outs existed).
  cash_sales?: number | null;
  cash_refunds?: number | null;
  pay_outs?: number | null;
};

// Fetch the shift that is still open, whatever day it was opened.  A late
// shift opened at 6 PM stays the open shift after midnight until someone
// closes it (it used to vanish at 12 AM because it was looked up by date).
//
// Goes through current_shift() (migrations/hide_drawer_from_staff.sql):
// admins get the whole row, staff get no money (opening_float is null).
export async function fetchOpenShift(): Promise<Shift | null> {
  const { data, error } = await supabase.rpc('current_shift');
  if (!error) return (data as Shift | null) ?? null;
  if (!rpcMissing(error)) throw toError(error, 'Could not load the shift');
  // Database not updated yet: the old direct read.
  const { data: rows } = await supabase
    .from('shift_opens')
    .select('*')
    .is('closed_at', null)
    .order('opened_at', { ascending: false })
    .limit(1);
  return (rows?.[0] as Shift) ?? null;
}

export async function openShift(openingFloat: number, openedBy: string): Promise<void> {
  const { error } = await supabase.rpc('open_shift', { p_float: openingFloat });
  if (!error) return;
  if (!rpcMissing(error)) throw error;
  const { error: e2 } = await supabase
    .from('shift_opens')
    .insert({
      business_date: businessTodayISO(),
      opening_float: openingFloat,
      opened_by: openedBy,
    });
  if (e2) throw e2;
}

function rpcMissing(e: { code?: string; message?: string }): boolean {
  return e.code === 'PGRST202' || e.code === '42883' || /could not find the function/i.test(e.message ?? '');
}

// Every shift opened on a business date, oldest first (Z-Report).
export async function fetchShiftsForDate(dateISO: string): Promise<Shift[]> {
  const { data, error } = await supabase
    .from('shift_opens')
    .select('*')
    .eq('business_date', dateISO)
    .order('opened_at', { ascending: true });
  if (error) throw error;
  return (data ?? []) as Shift[];
}

export type PayOut = {
  id: number;
  amount: number;
  kind: string;
  description: string | null;
  note: string | null;
  created_by: string | null;
  created_at: string;
};

// The drawer for one shift, worked out by the database
// (migrations/drawer_pay_outs.sql, shift_cash_summary):
//   expected = opening float + cash sales − cash refunds − drawer pay outs
// Cash sales include 5 sen rounding.  A closed shift counts up to its close.
export type ShiftSummary = {
  shift_id: number;
  opening_float: number;
  cash_sales: number;
  cash_refunds: number;
  pay_outs: number;
  pay_out_list: PayOut[];
  expected: number;
  closed: boolean;
};

export async function fetchShiftSummary(shiftId: number): Promise<ShiftSummary> {
  const { data, error } = await supabase.rpc('shift_cash_summary', { p_shift_id: shiftId });
  if (error) throw toError(error, 'Could not load the drawer total');
  const d = data as Record<string, unknown>;
  const n = (k: string) => Number(d[k] ?? 0);
  return {
    shift_id: n('shift_id'),
    opening_float: n('opening_float'),
    cash_sales: n('cash_sales'),
    cash_refunds: n('cash_refunds'),
    pay_outs: n('pay_outs'),
    pay_out_list: ((d.pay_out_list as PayOut[]) ?? []).map((p) => ({ ...p, amount: Number(p.amount) })),
    expected: n('expected'),
    closed: Boolean(d.closed),
  };
}

// Close the shift with the counted cash.  The database fills in cash sales,
// refunds, pay outs, expected and variance itself at the moment of closing,
// so the numbers can't drift from what the screen showed a few seconds
// earlier.  Staff never get the numbers back (blind count).
export async function closeShift(
  shiftId: number,
  closingCount: number,
  closedBy: string,
  notes?: string
): Promise<void> {
  const { error } = await supabase.rpc('close_shift', {
    p_shift_id: shiftId,
    p_count: closingCount,
    p_notes: notes ?? null,
  });
  if (!error) return;
  if (!rpcMissing(error)) throw toError(error, 'Failed to close shift');
  const { data, error: e2 } = await supabase
    .from('shift_opens')
    .update({
      closed_at: new Date().toISOString(),
      closed_by: closedBy,
      closing_count: closingCount,
      notes: notes ?? null,
    })
    .eq('id', shiftId)
    .is('closed_at', null)
    .select('id')
    .maybeSingle();
  if (e2) throw toError(e2, 'Failed to close shift');
  if (!data) throw new Error('This shift was already closed on another device.');
}

// Admin only: fix a wrong opening float.  Needs a reason; logged in Order
// Logs as "Float corrected".  On a closed shift, expected and the
// difference move by the same amount.
export async function correctShiftFloat(shiftId: number, newFloat: number, reason: string) {
  const { error } = await supabase.rpc('correct_shift_float', {
    p_shift_id: shiftId,
    p_float: newFloat,
    p_reason: reason,
  });
  if (error) throw toError(error, 'Could not correct the float');
}

export function toError(e: unknown, fallback = 'Something went wrong'): Error {
  if (e instanceof Error) return e;
  if (typeof e === 'object' && e !== null && 'message' in e) {
    const m = (e as { message?: unknown }).message;
    if (typeof m === 'string' && m) return new Error(m);
  }
  return new Error(fallback);
}
