// Data helpers for the expenses table.
// One place so pages, dashboards and reports stay consistent.

import { supabase } from './supabase';
import type { Expense } from './types';

// -------------------------------------------------------------------------
// Error helper — Supabase returns plain objects ({message, code, hint,
// details}) that aren't real Error instances.  Wrap them so UI code can do
// `err instanceof Error` and read `err.message` — otherwise the app shows
// "[object Object]" on the red banner, which tells the user nothing.
// -------------------------------------------------------------------------
function toError(e: unknown, fallback = 'Something went wrong'): Error {
  if (e instanceof Error) return e;
  if (typeof e === 'object' && e !== null) {
    const obj = e as {
      message?: unknown; hint?: unknown; details?: unknown; code?: unknown;
    };
    const parts: string[] = [];
    if (typeof obj.message === 'string' && obj.message) parts.push(obj.message);
    if (typeof obj.details === 'string' && obj.details) parts.push(obj.details);
    if (typeof obj.hint    === 'string' && obj.hint)    parts.push(`hint: ${obj.hint}`);
    if (typeof obj.code    === 'string' && obj.code)    parts.push(`(${obj.code})`);
    const msg = parts.length ? parts.join(' — ') : fallback;
    return new Error(msg);
  }
  if (typeof e === 'string' && e) return new Error(e);
  return new Error(fallback);
}

// -------------------------------------------------------------------------
// EXPENSES
// -------------------------------------------------------------------------

export async function listExpensesForDate(businessDate: string): Promise<Expense[]> {
  const { data, error } = await supabase
    .from('expenses')
    .select('*')
    .eq('business_date', businessDate)
    .order('created_at', { ascending: true });
  if (error) throw toError(error, 'Failed to load expenses');
  return (data ?? []) as Expense[];
}

export async function insertExpense(row: Omit<Expense, 'id' | 'created_at'>) {
  const { data, error } = await supabase.from('expenses').insert(row).select('*').single();
  if (error) throw toError(error, 'Failed to save expense');
  return data as Expense;
}

// Fields an admin may correct on an existing entry.  The date and shift
// are not edited here: the expenses_drawer trigger keeps a pay out on the
// shift it came from, links a newly ticked one to the open shift (today
// only), and clears the shift when paid_from_drawer is unticked.
export type ExpenseEdit = Partial<Pick<Expense,
  'kind' | 'amount' | 'payment_method' | 'description' | 'supplier' | 'staff_name' |
  'hours' | 'normal_wage' | 'ot_amount' | 'other_amount' | 'note' | 'receipt_url' |
  'paid_from_drawer'>>;

export async function updateExpense(id: number, patch: ExpenseEdit) {
  // .select() so a row hidden by RLS (not an admin) comes back as an error
  // instead of a silent "saved" that changed nothing.
  const { data, error } = await supabase
    .from('expenses').update(patch).eq('id', id).select('*');
  if (error) throw toError(error, 'Failed to save changes');
  if (!data || data.length === 0) {
    throw new Error('Nothing was changed. Only an admin can edit expenses, or the entry was already deleted.');
  }
  return data[0] as Expense;
}

export async function deleteExpense(id: number) {
  // Supabase reports no error when RLS blocks a delete; it just deletes
  // nothing.  Ask for the deleted row back so that case shows a message.
  const { data, error } = await supabase.from('expenses').delete().eq('id', id).select('id');
  if (error) throw toError(error, 'Failed to delete expense');
  if (!data || data.length === 0) {
    throw new Error('Nothing was deleted. Only an admin can delete expenses, or the entry was already deleted.');
  }
}
