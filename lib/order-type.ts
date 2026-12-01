// Dine-in vs take away helpers shared by the POS, cashier, kitchen screens
// and reports, so every screen names an order the same way.
//
//   Dine-in   → "D-012 · Table 5"
//   Take away → "Take away T-005 · Ali"
//   Phone     → "Phone order P-002 · Ali"
//
// Order numbers (migrations/order_numbers.sql): a letter for the order type
// and a number that restarts every business day, counted per type.
//   D = dine-in, T = take away, P = phone order, R = restock.
// Padded to 3 digits; grows past 999 (D-1000).  Orders saved before the
// migration have no order_no and fall back to "#<id>".
//
// Orders saved before migrations/takeaway.sql have no order_type column and
// are always dine-in.

import { chargesPackagingFee, type Order, type OrderType, type ShopSettings } from './types';

type OrderLike = Pick<Order, 'id' | 'table_number'> &
  Partial<Pick<Order, 'order_type' | 'order_no' | 'takeaway_no' | 'customer_name' | 'customer_phone'>>;

type NumberedOrder = Pick<Order, 'id'> &
  Partial<Pick<Order, 'order_type' | 'table_number' | 'order_no' | 'takeaway_no'>>;

export const ORDER_PREFIX: Record<OrderType, string> = {
  dine_in: 'D',
  takeaway: 'T',
  phone: 'P',
};
export const RESTOCK_PREFIX = 'R';

// "D-012", "T-1000".
export function formatNumberCode(prefix: string, no: number): string {
  return `${prefix}-${String(no).padStart(3, '0')}`;
}

export function orderTypeOf(o: Partial<Pick<Order, 'order_type' | 'table_number'>>): OrderType {
  if (o.order_type === 'takeaway') return 'takeaway';
  if (o.order_type === 'phone') return 'phone';
  // A row without a table can only be a take away order.
  if (o.order_type == null && o.table_number == null) return 'takeaway';
  return 'dine_in';
}

// True for every order without a table that leaves packed: take away and
// phone orders (phone orders are handled exactly like take away).
export function isTakeaway(o: Partial<Pick<Order, 'order_type' | 'table_number'>>): boolean {
  return orderTypeOf(o) !== 'dine_in';
}

export const ORDER_TYPE_LABEL: Record<OrderType, string> = {
  dine_in: 'Dine-in',
  takeaway: 'Take away',
  phone: 'Phone order',
};

// The number staff call out: "D-012" / "T-005".  Falls back to "#<id>"
// for orders saved before order numbers existed.
export function orderCode(o: NumberedOrder): string {
  const type = orderTypeOf(o);
  const no = o.order_no ?? (type === 'takeaway' ? o.takeaway_no : null);
  return no != null ? formatNumberCode(ORDER_PREFIX[type], no) : `#${o.id}`;
}

// Kept for existing callers: a take away order's number, e.g. "T-005".
export const takeawayNumber = orderCode;

// "R-003" for a restock request; "#<id>" before the migration.
export function restockCode(r: { id: number; restock_no?: number | null }): string {
  return r.restock_no != null ? formatNumberCode(RESTOCK_PREFIX, r.restock_no) : `#${r.id}`;
}

// Full label: "D-012 · Table 5" / "Take away T-005 · Ali".
// Orders saved before order numbers: "#412 · Table 5".
export function orderLabel(o: OrderLike): string {
  if (isTakeaway(o)) {
    const name = (o.customer_name || '').trim();
    return `${ORDER_TYPE_LABEL[orderTypeOf(o)]} ${orderCode(o)}${name ? ` · ${name}` : ''}`;
  }
  return `${orderCode(o)} · Table ${o.table_number ?? '—'}`;
}

// Short label for chips: "D-012" / "T-005" (orders saved before order
// numbers: "#412").
export function orderShortLabel(o: OrderLike): string {
  return orderCode(o);
}

// Service charge is for dine-in table service only.  Take away orders are
// priced with the service charge switched off (SST and rounding still apply).
export function pricingSettingsFor<
  S extends Pick<ShopSettings, 'sst_pct' | 'service_charge_pct' | 'round_to_5_sen'>
>(settings: S, orderType: OrderType): S {
  return orderType !== 'dine_in' ? { ...settings, service_charge_pct: 0 } : settings;
}

export const TAKEAWAY_TAG = 'Take away 打包';

// Packaging charge for a packed drink (Admin > Settings > "Take away drink
// packaging"), in RM per drink.  Which categories pay it is ticked per
// category in Admin > Menu > Categories & printers (not tied to the printer:
// congee can print at the Bar without paying a drink fee).  0 when the line
// isn't packed, its category doesn't pay the fee or no fee is set.
export function takeawayFeeFor(
  category: string | null | undefined,
  packed: boolean,
  settings: Partial<Pick<ShopSettings, 'takeaway_drink_fee'>>
): number {
  if (!packed) return 0;
  const fee = Math.round((Number(settings.takeaway_drink_fee) || 0) * 100) / 100;
  if (fee <= 0) return 0;
  return chargesPackagingFee(category) ? fee : 0;
}
