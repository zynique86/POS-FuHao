// Restock queue helpers.
// A restock request = "the front counter ran out of X, kitchen please make more".
// Independent of customer orders — its own live queue.

import { supabase } from './supabase';
import { stationForCategory, type MenuItem, type RestockItem, type RestockRequest } from './types';

// What the Restock page shows as one tappable card.  Comes from the
// editable restock list (restock_items), or — before
// migrations/restock_items.sql has run — from the menu (Front Kitchen
// items), so the page keeps working either way.
export type RestockEntry = {
  key: string;                    // stable React key
  restock_item_id: number | null; // null in the menu fallback
  menu_item_id: number | null;
  name_en: string;
  name_zh: string | null;
  unit: string | null;
  image_url: string | null;
};

export const DEFAULT_RESTOCK_UNIT = 'baskets';

export function unitLabel(unit: string | null | undefined): string {
  return (unit ?? '').trim() || DEFAULT_RESTOCK_UNIT;
}

// True when the database error means the restock_items table (or its
// columns) isn't there yet.
export function isMissingRestockTable(err: { code?: string; message?: string } | null): boolean {
  if (!err) return false;
  if (err.code === '42P01' || err.code === 'PGRST205' || err.code === '42703' || err.code === 'PGRST204') return true;
  return /restock_items|restock_item_id|unit_snapshot/.test(err.message ?? '');
}

// Every restock list entry (archived ones too), top to bottom.
// Returns null when the table doesn't exist yet.
export async function fetchRestockItems(): Promise<RestockItem[] | null> {
  const { data, error } = await supabase
    .from('restock_items')
    .select('*')
    .order('position')
    .order('id');
  if (error) {
    if (isMissingRestockTable(error)) return null;
    throw error;
  }
  return (data ?? []) as RestockItem[];
}

// The cards the Restock page shows: active list entries in order, with the
// linked menu item's photo.  Falls back to the old fixed list (available
// Front Kitchen menu items) when the restock list isn't set up yet.
export function buildRestockEntries(
  list: RestockItem[] | null,
  menu: MenuItem[]
): RestockEntry[] {
  const byId = new Map(menu.map((m) => [m.id, m]));
  if (list) {
    return list
      .filter((r) => !r.archived_at)
      .map((r) => {
        const m = r.menu_item_id != null ? byId.get(r.menu_item_id) : undefined;
        return {
          key: `r${r.id}`,
          restock_item_id: r.id,
          menu_item_id: r.menu_item_id,
          name_en: r.name_en,
          name_zh: r.name_zh,
          unit: r.unit,
          image_url: m?.image_url ?? null,
        };
      });
  }
  return menu
    .filter((i) => !i.archived_at && i.is_available !== false && stationForCategory(i.category) === 'cashier')
    .map((i) => ({
      key: `m${i.id}`,
      restock_item_id: null,
      menu_item_id: i.id,
      name_en: i.name_en,
      name_zh: i.name_zh,
      unit: null,
      image_url: i.image_url ?? null,
    }));
}

// Which list entry a pending request belongs to (same key as RestockEntry).
export function requestEntryKey(r: RestockRequest, usingList: boolean): string {
  if (usingList && r.restock_item_id != null) return `r${r.restock_item_id}`;
  return `m${r.menu_item_id}`;
}

export async function requestRestock(
  entry: RestockEntry,
  qtyWanted: number | null,
  note: string,
  by: string
): Promise<RestockRequest> {
  const row: Record<string, unknown> = {
    menu_item_id: entry.menu_item_id,
    item_name_snapshot: entry.name_en,
    item_name_zh_snapshot: entry.name_zh,
    qty_wanted: qtyWanted,
    note: note.trim() || null,
    requested_by: by,
  };
  // Only send the new columns when the entry came from the restock list,
  // so requests still work before migrations/restock_items.sql runs.
  if (entry.restock_item_id != null) {
    row.restock_item_id = entry.restock_item_id;
    row.unit_snapshot = unitLabel(entry.unit);
  }
  const { data, error } = await supabase
    .from('restock_requests')
    .insert(row)
    .select()
    .single();
  if (error) throw error;

  // Restock slips ALWAYS print at the kitchen printer, regardless of
  // the item's category.  Per the shop workflow: the back kitchen handles
  // all restocking (noodles, fried food, and dim sum made in batches),
  // so one printer owns the restock queue.  Drinks are stocked
  // continuously by the bar staff and don't go through this flow.
  await supabase.from('print_jobs').insert({
    kind: 'restock',
    station: 'kitchen',
    payload: {
      restock_id: data.id,
      // Daily number set by the database (migrations/order_numbers.sql);
      // printed as R-003.  Missing before that migration runs.
      restock_no: data.restock_no ?? null,
      item_name: entry.name_en,
      item_name_zh: entry.name_zh,
      qty_wanted: qtyWanted,
      unit: entry.restock_item_id != null ? unitLabel(entry.unit) : null,
      note: note.trim() || null,
      by,
    },
  });

  return data as RestockRequest;
}

export async function fulfillRestock(id: number, by: string): Promise<void> {
  await supabase
    .from('restock_requests')
    .update({
      fulfilled_at: new Date().toISOString(),
      fulfilled_by: by,
    })
    .eq('id', id);
}

export async function cancelRestock(id: number): Promise<void> {
  // Same as fulfill, but marks who cancelled with a note prefix.
  await supabase
    .from('restock_requests')
    .update({
      fulfilled_at: new Date().toISOString(),
      fulfilled_by: 'cancelled',
    })
    .eq('id', id);
}

export async function listPendingRestock(): Promise<RestockRequest[]> {
  const { data } = await supabase
    .from('restock_requests')
    .select('*')
    .is('fulfilled_at', null)
    .order('requested_at', { ascending: true });
  return (data ?? []) as RestockRequest[];
}
