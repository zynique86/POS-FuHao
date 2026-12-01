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

import type { ItemModifier, PortionSize } from './types';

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

// What a modifier does, so the POS can colour it: 'remove' for "No pork",
// 'add' for "+Prawn" or any priced add-on, 'other' for choices like "Braised".
export type ModifierKind = 'remove' | 'add' | 'other';
export function modifierKind(m: ItemModifier): ModifierKind {
  const label = m.label.trim();
  if (/^no\b/i.test(label)) return 'remove';
  if (label.startsWith('+') || /^add\b/i.test(label) || addonPrice(m) > 0) return 'add';
  return 'other';
}

// The admin-typed group name of a modifier, or '' for automatic grouping.
export function modifierGroupName(m: ItemModifier): string {
  return typeof m.group === 'string' ? m.group.replace(/,/g, ' ').trim() : '';
}

// Chips grouped for the POS popup.  Automatic groups keep a fixed place:
// Options first, then the admin's own groups (in the order they first appear
// in the list), then No, then Add-ons.  Each chip keeps its index in
// options_available, so picking and the saved text order don't change.
export type ModifierGroup = {
  key: string;
  title: string;
  custom: boolean;
  kind: ModifierKind;
  items: { o: ItemModifier; idx: number }[];
};
const AUTO_TITLE: Record<ModifierKind, string> = { other: 'Options', remove: 'No', add: 'Add-ons' };
const AUTO_RANK: Record<ModifierKind, number> = { other: 0, remove: 2, add: 3 };
export function groupModifiers(mods: ItemModifier[]): ModifierGroup[] {
  const groups = new Map<string, ModifierGroup & { rank: number; first: number }>();
  mods.forEach((o, idx) => {
    const name = modifierGroupName(o);
    const kind = modifierKind(o);
    const key = name ? `g:${name.toLowerCase()}` : `auto:${kind}`;
    let g = groups.get(key);
    if (!g) {
      g = name
        ? { key, title: name, custom: true, kind, items: [], rank: 1, first: idx }
        : { key, title: AUTO_TITLE[kind], custom: false, kind, items: [], rank: AUTO_RANK[kind], first: idx };
      groups.set(key, g);
    }
    g.items.push({ o, idx });
  });
  return [...groups.values()]
    .sort((a, b) => a.rank - b.rank || a.first - b.first)
    .map(({ rank: _r, first: _f, ...g }) => { void _r; void _f; return g; });
}

// Text saved in order_items.options for one chosen modifier.
export function modifierOptionText(m: ItemModifier): string {
  const tag = addonTag(m);
  return tag ? `${modifierName(m)} (${tag})` : modifierName(m);
}

// Remove money brackets like "(+RM1.00)" or "(RM7.50 x 2)" from a saved options string, for kitchen
// and bar displays.  Works on a single option or the full comma list.
export function stripAddonPrices(options: string): string {
  return options.replace(/\s*\(\+?\s*RM\s*\d[^)]*\)/gi, '').trim();
}

// ---------------------------------------------------------------------------
// SHARED PLATE ("cook as pax")
// ---------------------------------------------------------------------------
// One plate cooked for N people.  Each pax pays (base − share_discount).
// Modifier add-ons are charged ONCE per plate, not per pax (Zynique's rule,
// 2026-12-01): +Prawn on a 2 pax share is still +RM2.
//   Plain Noodle RM8, discount RM0.50, 2 pax            → RM7.50 × 2 = RM15.00
//   same + Add prawn (+RM2)                              → RM15.00 + RM2 = RM17.00
// Separate plates are ordered the normal way and keep the full price.

export const ADDONS_PER_PAX = false;

export function shareDiscount(item: { share_discount?: number | null }): number {
  const n = Number(item.share_discount);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 0;
}

// Price for ONE plate.  pax = 1 means a normal plate (no share discount).
export function platePrice(base: number, addons: number, pax: number, discount: number): number {
  const r2 = (n: number) => Math.round(n * 100) / 100;
  if (pax <= 1) return r2(base + addons);
  const perPaxBase = Math.max(0, base - discount);
  if (ADDONS_PER_PAX) return r2((perPaxBase + addons) * pax);
  return r2(perPaxBase * pax + addons);
}

// Text saved in order_items.options for a shared plate, e.g.
// "Share 2 pax 2人份 (RM7.50 x 2)".  The bracket is stripped on kitchen tickets.
export function shareOptionText(pax: number, perPax: number): string {
  return `Share ${pax} pax ${pax}人份 (RM${perPax.toFixed(2)} x ${pax})`;
}

// ---------------------------------------------------------------------------
// SOLD BY PIECE
// ---------------------------------------------------------------------------
// One bowl of N pieces, e.g. Shui jiao RM1 each, 4 pcs + Mee (+RM1):
//   4 × RM1.00 + RM1.00 = RM5.00   (the add-on is NOT multiplied by pieces)
// Saved as ONE order line (qty 1) whose options start with "4 pcs 4粒".
export function piecePrice(base: number, pieces: number, addons: number): number {
  return Math.round((base * Math.max(1, pieces) + addons) * 100) / 100;
}
export function piecesOptionText(pieces: number): string {
  return `${pieces} pcs ${pieces}粒`;
}

// ---------------------------------------------------------------------------
// PORTION SIZES
// ---------------------------------------------------------------------------
// Some dishes are sold by portion with fixed, non-linear prices:
//   Fried Rice  1 person RM7.00 · 2 people RM13.00 · 3 people RM19.50
// The waiter picks a size on the POS; its price REPLACES the base price and
// add-ons are added once per plate.  Quantity is still the number of plates,
// so 2 × "2 people" = two plates for two people each.
// The size is saved first in order_items.options as "Size: 2 people 2人份",
// which the kitchen ticket prints as "*** SIZE: 2 PEOPLE 2人份 ***".

// The item's valid sizes (label + price > 0), in the admin's order.
export function portionSizes(item: { portion_sizes?: PortionSize[] | null }): PortionSize[] {
  const raw = Array.isArray(item.portion_sizes) ? item.portion_sizes : [];
  return raw
    .filter((s) => s && typeof s.label === 'string' && s.label.trim())
    .map((s) => ({
      label: s.label.trim(),
      label_zh: typeof s.label_zh === 'string' ? s.label_zh.trim() : '',
      price: Math.round(Number(s.price) * 100) / 100,
    }))
    .filter((s) => Number.isFinite(s.price) && s.price > 0);
}

export function sizeName(s: PortionSize): string {
  return s.label_zh ? `${s.label} ${s.label_zh}` : s.label;
}

export const SIZE_PREFIX = 'Size: ';

// Text saved in order_items.options for the chosen size.
export function sizeOptionText(s: PortionSize): string {
  return `${SIZE_PREFIX}${sizeName(s)}`;
}

// The size part of a saved options string ("2 people 2人份"), or null.
export function sizeFromOptions(options: string | null | undefined): string | null {
  if (!options) return null;
  for (const part of String(options).split(/,|\n/)) {
    const m = /^\s*size\s*:\s*(.+?)\s*$/i.exec(part);
    if (m) return m[1];
  }
  return null;
}

// "RM 7.00 – 19.50" style range for menu cards; null when the item has no sizes.
export function sizePriceRange(item: { portion_sizes?: PortionSize[] | null }): { min: number; max: number } | null {
  const sizes = portionSizes(item);
  if (sizes.length === 0) return null;
  const prices = sizes.map((s) => s.price);
  return { min: Math.min(...prices), max: Math.max(...prices) };
}
