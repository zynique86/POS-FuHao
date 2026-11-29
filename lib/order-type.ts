// Dine-in vs take away helpers shared by the POS, cashier, kitchen screens
// and reports, so every screen names an order the same way.
//
//   Dine-in   → "Table 5"
//   Take away → "Take away #3" (daily number) plus the customer's name
//
// Orders saved before migrations/takeaway.sql have no order_type column and
// are always dine-in.

import { stationForCategory, type Order, type OrderType, type ShopSettings } from './types';

type OrderLike = Pick<Order, 'id' | 'table_number'> &
  Partial<Pick<Order, 'order_type' | 'takeaway_no' | 'customer_name' | 'customer_phone'>>;

export function orderTypeOf(o: Partial<Pick<Order, 'order_type' | 'table_number'>>): OrderType {
  if (o.order_type === 'takeaway') return 'takeaway';
  // A row without a table can only be a take away order.
  if (o.order_type == null && o.table_number == null) return 'takeaway';
  return 'dine_in';
}

export function isTakeaway(o: Partial<Pick<Order, 'order_type' | 'table_number'>>): boolean {
  return orderTypeOf(o) === 'takeaway';
}

// "#3" — the number staff call out.  Falls back to the order id.
export function takeawayNumber(o: Pick<Order, 'id'> & Partial<Pick<Order, 'takeaway_no'>>): string {
  return o.takeaway_no != null ? `#${o.takeaway_no}` : `#${o.id}`;
}

// Full label: "Table 5" / "Take away #3 · Ali".
export function orderLabel(o: OrderLike): string {
  if (isTakeaway(o)) {
    const name = (o.customer_name || '').trim();
    return `Take away ${takeawayNumber(o)}${name ? ` · ${name}` : ''}`;
  }
  return `Table ${o.table_number ?? '—'}`;
}

// Short label for chips: "T5" / "TA #3".
export function orderShortLabel(o: OrderLike): string {
  return isTakeaway(o) ? `TA ${takeawayNumber(o)}` : `T${o.table_number ?? '—'}`;
}

// Service charge is for dine-in table service only.  Take away orders are
// priced with the service charge switched off (SST and rounding still apply).
export function pricingSettingsFor<
  S extends Pick<ShopSettings, 'sst_pct' | 'service_charge_pct' | 'round_to_5_sen'>
>(settings: S, orderType: OrderType): S {
  return orderType === 'takeaway' ? { ...settings, service_charge_pct: 0 } : settings;
}

export const TAKEAWAY_TAG = 'Take away 打包';

// Packaging charge for a packed drink (Admin > Settings > "Take away drink
// packaging"), in RM per drink.  Drinks = items whose category prints at the
// Bar.  0 when the line isn't packed, isn't a drink or no fee is set.
export function takeawayFeeFor(
  category: string | null | undefined,
  packed: boolean,
  settings: Partial<Pick<ShopSettings, 'takeaway_drink_fee'>>
): number {
  if (!packed) return 0;
  const fee = Math.round((Number(settings.takeaway_drink_fee) || 0) * 100) / 100;
  if (fee <= 0) return 0;
  return stationForCategory(category) === 'bar' ? fee : 0;
}
