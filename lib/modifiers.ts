// Modifier helpers shared by the POS terminal, the admin menu editor and the
// kitchen / bar screens.
//
// A modifier can carry an add-on price (e.g. "Add prawn +RM1.00").  When the
// waiter picks it, the add-on is folded into the line's unit price
// (order_items.price_at_time), so subtotal, tax, discounts, bill split,
// payment, receipts and reports all include it without any extra maths.
//
// The chosen modifier is saved in order_items.options as text.  A priced one
// is written as "Prawn 虾 (+RM1.00)" so the customer receipt shows what the
// extra was for.  Kitchen and bar screens strip the "(+RM…)" part because the
// cooks don't need money on their tickets.

import type { ItemModifier } from './types';

// Add-on price in RM for one modifier.  Missing, blank, negative or
// non-numeric values count as free (0) so old menu rows keep working.
export function addonPrice(m: Pick<ItemModifier, 'price'>): number {
  const n = Number(m.price);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 0;
}

// The on-screen name of a modifier: "Prawn 虾" (or just "Prawn").
export function modifierName(m: ItemModifier): string {
  return m.label_zh ? `${m.label} ${m.label_zh}` : m.label;
}

// "+RM1.00" for a priced modifier, '' for a free one.
export function addonTag(m: Pick<ItemModifier, 'price'>): string {
  const p = addonPrice(m);
  return p > 0 ? `+RM${p.toFixed(2)}` : '';
}

// Text saved in order_items.options for one chosen modifier.
export function modifierOptionText(m: ItemModifier): string {
  const tag = addonTag(m);
  return tag ? `${modifierName(m)} (${tag})` : modifierName(m);
}

// Remove the "(+RM1.00)" price tag from a saved options string, for kitchen
// and bar displays.  Works on a single option or the full comma list.
export function stripAddonPrices(options: string): string {
  return options.replace(/\s*\(\+\s*RM\s*\d+(?:\.\d+)?\)/gi, '').trim();
}
