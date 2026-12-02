// Drink "types" shown inside one menu card.
//
// A menu item can be shown inside another item's card (menu_items.variant_of
// = the card item's id), e.g. Kopi O and Kopi C inside "Kopi".  Each type is
// still a real menu item with its own name, price, cold price, modifiers and
// sales history, so tickets, receipts, reports and printer routing see the
// real drink ("Kopi O").  Only the POS menu grid groups them: one card, and
// the popup starts with a "Type" row.
//
// Rules (also checked in Admin > Menu): one level only (a card item can't be
// inside another), and only inside an item of the SAME category.  Anything
// that breaks a rule (card archived, moved to another category, ...) simply
// shows as its own card again, so nothing ever disappears from the POS.

import type { MenuItem } from './types';
import { sortMenuItems } from './categories';

export type MenuCard = {
  card: MenuItem;        // the item whose name, photo and position the card uses
  variants: MenuItem[];  // orderable types, card item first; length 1 = plain card
};

function sameCategory(a: MenuItem, b: MenuItem) {
  return (a.category || 'Other').trim().toLowerCase() === (b.category || 'Other').trim().toLowerCase();
}

// The card item `item` is shown inside, or null when it is its own card.
export function variantParent(item: MenuItem, all: MenuItem[]): MenuItem | null {
  const pid = item.variant_of;
  if (pid == null || pid === item.id) return null;
  const parent = all.find((i) => i.id === pid);
  if (!parent || parent.archived_at || parent.is_available === false) return null;
  if (parent.variant_of != null) return null; // one level only
  if (!sameCategory(parent, item)) return null;
  return parent;
}

// Group the orderable items into POS cards.
//   all       = every menu item (to find card items that are sold out today)
//   orderable = the items that can be ordered right now, already filtered
// A card stays on the menu while ANY of its types can be ordered; a sold-out
// type just isn't offered in the popup.
export function buildMenuCards(all: MenuItem[], orderable: MenuItem[]): MenuCard[] {
  const cards = new Map<number, MenuCard>();
  const order: number[] = [];
  for (const item of sortMenuItems(orderable)) {
    const parent = variantParent(item, all);
    const card = parent ?? item;
    let entry = cards.get(card.id);
    if (!entry) {
      entry = { card, variants: [] };
      cards.set(card.id, entry);
      order.push(card.id);
    }
    if (parent) entry.variants.push(item);
    else entry.variants.unshift(item); // the card item itself goes first
  }
  // Show each card where its card item sits in the menu order.
  const pos = new Map(sortMenuItems(all).map((i, idx) => [i.id, idx]));
  return order
    .map((id) => cards.get(id)!)
    .sort((a, b) => (pos.get(a.card.id) ?? 0) - (pos.get(b.card.id) ?? 0));
}

// Ids of items that have at least one type shown inside them.
export function cardItemIds(all: MenuItem[]): Set<number> {
  const s = new Set<number>();
  for (const i of all) {
    if (i.archived_at) continue;
    const p = variantParent(i, all);
    if (p) s.add(p.id);
  }
  return s;
}
