'use client';

// Waiter POS terminal — redesigned "Modern Dim Sum House" look.
// Sticky category pills, elegant menu cards, big warm cart with a
// full running-total breakdown and a hero send button.

import { useEffect, useMemo, useRef, useState } from 'react';
import { supabase } from '@/lib/supabase';
import { newRequestKey } from '@/lib/request-key';
import { computeBreakdown, sumLines } from '@/lib/pricing';
import { useSettings } from '@/lib/use-settings';
import { ModalShell, PrimaryBtn, SecondaryBtn } from '@/components/ui';
import { getCurrentUser } from '@/lib/roles';
import {
  stationForCategory,
  type MenuItem,
  type PrintStation,
  type ShopSettings,
} from '@/lib/types';
import { findCategory, sortByCategoryOrder, sortMenuItems, useMenuCategories } from '@/lib/categories';
import { buildMenuCards, type MenuCard } from '@/lib/variants';
import {
  addonPrice, addonTag, modifierName, modifierOptionText,
  platePrice, shareDiscount, shareOptionText, ADDONS_PER_PAX,
  portionSizes, sizeName, sizeOptionText, sizePriceRange,
  modifierKind,
  groupModifiers,
  type ModifierKind,
  piecePrice,
  piecesOptionText,
} from '@/lib/modifiers';
import { orderCode, pricingSettingsFor, takeawayFeeFor, TAKEAWAY_TAG } from '@/lib/order-type';

// Dine-in = a table.  Take away = a customer with no table; the order is
// called by its daily number (T-001, T-002, …) and optional name.  Dine-in
// orders get a daily D-001, D-002, … too (migrations/order_numbers.sql).
type Mode = 'dine_in' | 'takeaway';
type OpenTakeaway = {
  id: number;
  order_type: 'takeaway';
  takeaway_no: number | null;
  order_no?: number | null;
  customer_name: string | null;
  total: number;
};

type CartLine = {
  key: string;         // unique per line (so two lines of same item stay distinct)
  item: MenuItem;
  qty: number;
  unitPrice: number;   // resolved price for ONE item: base (hot vs cold for drinks) + modifier add-ons
  options: string[];   // e.g. ['No pork', 'Add prawn 虾 (+RM1.00)']
  note: string;        // free text
  // Custom (open-price) item typed in on the POS — not on the menu.  `item`
  // is then a stand-in built from what the waiter typed; it is sent with
  // menu_item_id = null and prints at its category's printer.
  custom?: boolean;
  // Pack this item to take away (dine-in tables only — on a take away
  // order every item is packed).
  takeaway?: boolean;
};
type ExistingLine = {
  id: number;
  menu_item_id: number | null;
  name_en: string;
  name_zh: string | null;
  qty: number;
  price: number;
  options: string | null;
  note: string | null;
  kitchen_status: string;
  takeaway: boolean;
};
type ExistingOrder = {
  id: number;
  discount: number;
  order_type: Mode;
  takeaway_no: number | null;
  order_no: number | null;
  customer_name: string | null;
  lines: ExistingLine[];
};

export default function POSTerminal({
  items: initialItems,
  settings: initialSettings,
}: {
  items: MenuItem[];
  settings: ShopSettings;
}) {
  const [items, setItems] = useState<MenuItem[]>(initialItems);
  const settings = useSettings(initialSettings);

  const [mode, setMode] = useState<Mode>('dine_in');
  const [tableNo, setTableNo] = useState<number>(1);
  // Take away: which open take away order to add to (null = a new one),
  // plus the optional name / phone for a new one.
  const [takeawayOrderId, setTakeawayOrderId] = useState<number | null>(null);
  const [customerName, setCustomerName] = useState('');
  const [customerPhone, setCustomerPhone] = useState('');
  const [openTakeaways, setOpenTakeaways] = useState<OpenTakeaway[]>([]);
  // Has the take away database update (migrations/takeaway.sql) been run?
  // null = still checking.
  const [takeawayReady, setTakeawayReady] = useState<boolean | null>(null);
  // Has migrations/skip_kitchen_print.sql been run?  Until then the
  // "Add to Order" button stays hidden (the database would still print).
  const [addOnlyReady, setAddOnlyReady] = useState(false);
  const [existing, setExisting] = useState<ExistingOrder | null>(null);
  const [cart, setCart] = useState<CartLine[]>([]);
  // Category filter for faster ordering — 'all' shows every category.
  // Any other value must match a MenuItem.category key exactly.
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  // Phone: show every category chip wrapped in rows instead of one
  // sideways-scrolling row.  Folds back up after a pick.
  const [chipsExpanded, setChipsExpanded] = useState(false);
  // Marks where the menu column starts, so picking a category can jump
  // back to the top of its items.
  const menuTopRef = useRef<HTMLDivElement>(null);
  const chipRowRef = useRef<HTMLDivElement>(null);

  // Pick a category: filter, fold the chip list, and if the page is
  // scrolled down into the menu, jump back to the top of the menu so the
  // first item of the new category is in view.
  function pickCategory(key: string) {
    setCategoryFilter(key);
    setChipsExpanded(false);
    const el = menuTopRef.current;
    if (el) {
      // 56px = the sticky app header (top-14).
      const target = el.getBoundingClientRect().top + window.scrollY - 56;
      if (window.scrollY > target) window.scrollTo({ top: target });
    }
    // Keep the picked chip visible in the sideways row.
    requestAnimationFrame(() => {
      const row = chipRowRef.current;
      const chip = row?.querySelector<HTMLElement>(`[data-chip="${CSS.escape(key)}"]`);
      if (row && chip) {
        const left = chip.offsetLeft - row.offsetLeft;
        if (left < row.scrollLeft || left + chip.offsetWidth > row.scrollLeft + row.clientWidth) {
          row.scrollTo({ left: Math.max(0, left - 16), behavior: 'smooth' });
        }
      }
    });
  }
  const [sending, setSending] = useState(false);
  const [flash, setFlash] = useState<string | null>(null);
  const [optionsFor, setOptionsFor] = useState<MenuCard | null>(null);
  // Category key the "Custom item" form is open for (null = closed).
  const [customFor, setCustomFor] = useState<string | null>(null);
  // Admin-editable category list (order, icon, printer) — live.
  const categories = useMenuCategories();

  // Live menu
  useEffect(() => {
    const channel = supabase
      .channel('pos-menu')
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'menu_items' },
        async () => {
          const { data } = await supabase
            .from('menu_items')
            .select('*')
            .order('category')
            .order('id');
          if (data) setItems(data as MenuItem[]);
        }
      )
      .subscribe();
    return () => {
      supabase.removeChannel(channel);
    };
  }, []);

  // "Add to Order" needs order_items.added_without_kitchen.
  useEffect(() => {
    let mounted = true;
    supabase
      .from('order_items')
      .select('added_without_kitchen')
      .limit(1)
      .then(({ error }) => {
        if (mounted) setAddOnlyReady(!error);
      });
    return () => {
      mounted = false;
    };
  }, []);

  // Open (unpaid) take away orders — so staff can add to one, and so the
  // take away columns' presence tells us the database update has run.
  useEffect(() => {
    let mounted = true;
    async function loadTakeaways() {
      const { data, error } = await supabase
        .from('orders')
        .select('*')
        .eq('order_type', 'takeaway')
        .is('paid_at', null)
        .in('status', ['open', 'closed'])
        .order('created_at', { ascending: true });
      if (!mounted) return;
      if (error) {
        // Column missing = migrations/takeaway.sql not run yet.
        setTakeawayReady(false);
        setOpenTakeaways([]);
        return;
      }
      setTakeawayReady(true);
      const list = (data ?? []).map((o) => ({
        id: o.id,
        order_type: 'takeaway' as const,
        takeaway_no: o.takeaway_no ?? null,
        order_no: o.order_no ?? null,
        customer_name: o.customer_name ?? null,
        total: Number(o.total) || 0,
      })) as OpenTakeaway[];
      setOpenTakeaways(list);
      // The chosen order was paid / removed meanwhile → back to "New".
      setTakeawayOrderId((cur) => (cur != null && !list.some((o) => o.id === cur) ? null : cur));
    }
    loadTakeaways();
    const channel = supabase
      .channel('pos-takeaways')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'orders' }, () => loadTakeaways())
      .subscribe();
    return () => {
      mounted = false;
      supabase.removeChannel(channel);
    };
  }, []);

  // Load the existing open order this cart adds to: the table's open order
  // (dine-in) or the chosen take away order.
  useEffect(() => {
    let mounted = true;
    async function loadExisting() {
      let order:
        | { id: number; discount: number; takeaway_no?: number | null; order_no?: number | null; customer_name?: string | null }
        | undefined;
      if (mode === 'dine_in') {
        // Take away orders have no table_number, so they never match here.
        const { data: orders } = await supabase
          .from('orders')
          .select('*')
          .eq('table_number', tableNo)
          .is('paid_at', null)
          .in('status', ['open', 'closed'])
          .order('created_at', { ascending: false })
          .limit(1);
        order = orders?.[0];
      } else if (takeawayOrderId != null) {
        const { data: orders } = await supabase
          .from('orders')
          .select('*')
          .eq('id', takeawayOrderId)
          .is('paid_at', null)
          .in('status', ['open', 'closed'])
          .limit(1);
        order = orders?.[0];
      }
      if (!mounted) return;
      if (!order) return setExisting(null);

      // select('*') so older databases without the take away column still load.
      const { data: rows } = await supabase
        .from('order_items')
        .select('*')
        .eq('order_id', order.id)
        .is('voided_at', null)
        .order('id');
      if (!mounted) return;
      setExisting({
        id: order.id,
        discount: Number(order.discount) || 0,
        order_type: mode,
        takeaway_no: order.takeaway_no ?? null,
        order_no: order.order_no ?? null,
        customer_name: order.customer_name ?? null,
        lines: (rows ?? []).map((r) => ({
          id: r.id,
          menu_item_id: r.menu_item_id,
          name_en: r.name_snapshot,
          name_zh: r.name_zh_snapshot,
          qty: r.qty,
          price: Number(r.price_at_time),
          options: r.options,
          note: r.note,
          kitchen_status: r.kitchen_status,
          takeaway: r.takeaway === true,
        })),
      });
    }
    loadExisting();

    const channel = supabase
      .channel(`pos-${mode}-${mode === 'dine_in' ? tableNo : takeawayOrderId ?? 'new'}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'order_items' }, () => loadExisting())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'orders' }, () => loadExisting())
      .subscribe();
    return () => {
      mounted = false;
      supabase.removeChannel(channel);
    };
  }, [mode, tableNo, takeawayOrderId]);

  // Duplicate protection for "Send": one request key per cart.  Any change
  // to the cart or where it goes starts a new key.
  const sendKey = useRef<string | null>(null);
  useEffect(() => {
    sendKey.current = null;
  }, [cart, mode, tableNo, takeawayOrderId]);

  // Items visible after station + category filters — grouped for display.
  const visibleItems = useMemo(
    () =>
      sortMenuItems(items)
        // Hide items that the owner marked "off menu" (is_available = false)
        // or that the shop toggled "sold out today" (temporarily_disabled = true).
        .filter((i) => !i.archived_at && i.is_available !== false && i.temporarily_disabled !== true)
        .filter((i) => categoryFilter === 'all' || (i.category || 'Other') === categoryFilter),
    [items, categoryFilter]
  );

  // Per-category counts — one number under each category chip.  Counts
  // cards, so Kopi with its types inside counts once.
  const categoryCounts = useMemo(() => {
    const available = items.filter(
      (i) => !i.archived_at && i.is_available !== false && i.temporarily_disabled !== true
    );
    const cards = buildMenuCards(items, available);
    const counts: Record<string, number> = { all: cards.length };
    for (const c of cards) {
      const k = c.card.category || 'Other';
      counts[k] = (counts[k] || 0) + 1;
    }
    return counts;
  }, [items]);

  // One chip per category that has items: admin-defined order first, then
  // any category text an item uses that isn't in the list yet.
  const chips = useMemo(
    () =>
      sortByCategoryOrder(
        Object.keys(categoryCounts).filter((k) => k !== 'all').map((k) => [k, k] as [string, string]),
        categories
      ).map(([name]) => {
        const c = findCategory(categories, name);
        return { key: name, label: c?.name ?? name, label_zh: c?.name_zh ?? '', emoji: c?.emoji ?? '🍽️' };
      }),
    [categoryCounts, categories]
  );

  const grouped = useMemo(() => {
    // One card per item, except types shown inside another item's card
    // (Kopi O inside Kopi) — see lib/variants.ts.
    const m = new Map<string, MenuCard[]>();
    for (const card of buildMenuCards(items, visibleItems)) {
      const c = card.card.category || 'Other';
      if (!m.has(c)) m.set(c, []);
      m.get(c)!.push(card);
    }
    // Sort sections in the admin-defined category order, then any
    // unrecognised keys alphabetically.
    return sortByCategoryOrder([...m.entries()], categories);
  }, [items, visibleItems, categories]);

  // Lookup map used by the cart to render thumbnails for existing (sent)
  // items — the order_items row only carries name snapshots, not images.
  const imageByItemId = useMemo(() => {
    const m = new Map<number, string>();
    items.forEach((i) => {
      if (i.image_url) m.set(i.id, i.image_url);
    });
    return m;
  }, [items]);

  // Cart mutations
  // Opening the item opens a modal for qty + optional modifiers + note.
  // If the user just wants a plain qty=1 with no options, they can tap "Add"
  // in the modal without touching anything.
  function openAddModal(card: MenuCard) {
    setOptionsFor(card);
  }

  function addLineToCart(line: CartLine) {
    // If a matching plain line (no options, no note) already exists, just
    // bump its qty. Otherwise add as a new line so notes stay distinct.
    // Lines with the same choices (e.g. the same portion size and
    // modifiers, no note) merge too, so tapping "2 people" twice gives one
    // line of 2 instead of two lines of 1.
    const isPlain = !line.custom && !line.note.trim();
    const sameOptions = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
    setCart((prev) => {
      if (isPlain) {
        const existing = prev.find(
          (l) => !l.custom && l.item.id === line.item.id && sameOptions(l.options, line.options)
            && l.unitPrice === line.unitPrice && !l.note.trim()
            && !!l.takeaway === !!line.takeaway
        );
        if (existing) {
          return prev.map((l) =>
            l.key === existing.key ? { ...l, qty: l.qty + line.qty } : l
          );
        }
      }
      return [...prev, line];
    });
  }

  function removeOne(key: string) {
    setCart((prev) =>
      prev.map((l) => (l.key === key ? { ...l, qty: l.qty - 1 } : l)).filter((l) => l.qty > 0)
    );
  }
  function addOne(key: string) {
    setCart((prev) => prev.map((l) => (l.key === key ? { ...l, qty: l.qty + 1 } : l)));
  }
  // Dine-in: flip "pack this item to take away" on a cart line.
  function toggleTakeaway(key: string) {
    setCart((prev) => prev.map((l) => (l.key === key ? { ...l, takeaway: !l.takeaway } : l)));
  }

  function switchMode(next: Mode) {
    if (next === mode) return;
    // Lines packed for a table make no sense on a take away order and the
    // other way round, so start a fresh cart.
    if (cart.length > 0 && !confirm('Switching clears the items not sent yet. Continue?')) return;
    setMode(next);
    setCart([]);
    setFlash(null);
  }

  // Totals
  const existingSub = existing
    ? sumLines(existing.lines.map((l) => ({ qty: l.qty, price: l.price })))
    : 0;
  // Take away packaging charge (Admin > Settings) per packed item, for
  // categories ticked in Admin > Menu > Categories & printers.
  const packed = (l: CartLine) => mode === 'takeaway' || !!l.takeaway;
  const feeOf = (l: CartLine) => takeawayFeeFor(l.item.category, packed(l), settings);
  const lineUnit = (l: CartLine) => Math.round((l.unitPrice + feeOf(l)) * 100) / 100;
  const newSub = sumLines(cart.map((l) => ({ qty: l.qty, price: lineUnit(l) })));
  const runningSub = existingSub + newSub;
  // Take away orders carry no service charge (table service only).
  const pricing = pricingSettingsFor(settings, mode);
  const breakdown = computeBreakdown(runningSub, pricing, existing?.discount ?? 0);
  const newCount = cart.reduce((s, l) => s + l.qty, 0);

  // Send — one atomic RPC that inserts (or appends to) the order, writes
  // every order_items line, and queues the print_jobs (customer summary +
  // per-station prep tickets).  Previously this ran as three separate
  // round-trips; a failure mid-flight could leave orphan rows and skip the
  // kitchen printer.  Routing of each line to kitchen / bar / cashier is
  // decided inside the RPC against the public.category_station_routing
  // table (seeded by migrations/send_order_rpc.sql).
  // addOnly = "Add to Order": the items go on the bill but no ticket
  // prints anywhere (the food was already served).
  async function sendOrder(addOnly = false) {
    if (cart.length === 0 || sending) return;
    if (addOnly && !addOnlyReady) return;
    const needsTakeawayDb = mode === 'takeaway' || cart.some((l) => l.takeaway);
    if (needsTakeawayDb && takeawayReady === false) {
      alert(
        'Take away needs a one-time database update (migrations/takeaway.sql). ' +
        'Ask the admin to run it, then try again.'
      );
      return;
    }
    setSending(true);
    try {
      // Record which signed-in user is sending THIS ticket so Kitchen,
      // Bar and Cashier screens display who took it — on resend by a
      // different waiter, the RPC updates the order's taken_by_name too.
      const me = await getCurrentUser();
      // Thread the existing order's discount into the breakdown so the RPC
      // writes the discounted total back on resend/append (otherwise the
      // discount silently drops; see PR #2).
      const existingDiscount = existing?.discount ?? 0;
      const b = computeBreakdown(runningSub, pricing, existingDiscount);
      const lines = cart.map((l) => ({
        menu_item_id: l.custom ? null : l.item.id,
        category: l.item.category || 'Other',
        is_custom: l.custom === true,
        name_snapshot: l.item.name_en,
        name_zh_snapshot: l.item.name_zh,
        price_at_time: lineUnit(l),
        options: (() => {
          const fee = feeOf(l);
          const opts = [
            // Dine-in packed item: the tag reaches the customer copy and
            // receipt even on a printer service that predates take away.
            ...(mode === 'dine_in' && l.takeaway ? [TAKEAWAY_TAG] : []),
            ...l.options,
            ...(fee > 0 ? [`Packaging (+RM${fee.toFixed(2)})`] : []),
          ];
          return opts.length > 0 ? opts.join(', ') : null;
        })(),
        note: l.note.trim() || null,
        qty: l.qty,
        // Only sent when set, so dine-in orders work the same on a
        // database that hasn't had the take away update yet.
        ...(mode === 'takeaway' || l.takeaway ? { takeaway: true } : {}),
        // Only sent for "Add to Order" (migrations/skip_kitchen_print.sql).
        ...(addOnly ? { add_only: true } : {}),
      }));

      const { data, error } = await supabase.rpc('send_order', {
        p_table_number: mode === 'dine_in' ? tableNo : null,
        p_items: lines,
        p_subtotal: b.subtotal,
        p_service_charge: b.service_charge,
        p_tax: b.tax,
        p_rounding: b.rounding,
        p_total: b.total,
        p_discount: existingDiscount,
        p_taken_by_email: me.email,
        p_taken_by_name: me.name,
        // Same key for retries of this exact cart: if the first send reached
        // the database but the answer was lost (Wi-Fi drop), the retry
        // returns that order instead of sending the items to the kitchen twice.
        p_client_ref: (sendKey.current ??= newRequestKey()),
        ...(mode === 'takeaway'
          ? {
              p_order_type: 'takeaway',
              p_order_id: takeawayOrderId,
              p_customer_name: takeawayOrderId == null ? customerName.trim() || null : null,
              p_customer_phone: takeawayOrderId == null ? customerPhone.trim() || null : null,
            }
          : {}),
      });
      if (error || !data) {
        alert('Could not send order: ' + (error?.message ?? 'unknown'));
        return;
      }

      // Routing to kitchen / bar / cashier printers, the per-station print
      // jobs and the orders-row totals (incl. discount) are all written
      // inside the send_order() RPC transaction. See migrations/send_order_rpc.sql.
      const result = data as { order_id: number; existing: boolean; takeaway_no?: number | null };
      const orderId = result.order_id;
      const wasExisting = result.existing;

      // The daily number (D-012 / T-005) is set by the database when the
      // order is created; read it back for the confirmation message.
      const { data: numbered } = await supabase
        .from('orders')
        .select('*')
        .eq('id', orderId)
        .maybeSingle();
      sendKey.current = null;
      const code = orderCode({
        id: orderId,
        order_type: mode,
        table_number: mode === 'dine_in' ? tableNo : null,
        order_no: numbered?.order_no ?? null,
        takeaway_no: numbered?.takeaway_no ?? result.takeaway_no ?? null,
      });

      setCart([]);
      if (addOnly) {
        setFlash(`✓ Add to Order: ${code}${mode === 'dine_in' ? ` · Table ${tableNo}` : ''} (not printed)`);
        if (mode === 'takeaway') {
          setTakeawayOrderId(null);
          setCustomerName('');
          setCustomerPhone('');
        }
        setTimeout(() => setFlash(null), 4000);
      } else if (mode === 'takeaway') {
        setFlash(
          wasExisting
            ? `✓ Sent to Kitchen: Take away ${code}`
            : `✓ Take away ${code} sent to kitchen. Give the customer number ${code}.`
        );
        // Ready for the next customer.
        setTakeawayOrderId(null);
        setCustomerName('');
        setCustomerPhone('');
        setTimeout(() => setFlash(null), 6000);
      } else {
        setFlash(`✓ Sent to Kitchen: ${code} · Table ${tableNo}`);
        setTimeout(() => setFlash(null), 2600);
      }
    } finally {
      setSending(false);
    }
  }

  return (
    <main className="min-h-[calc(100vh-56px)] max-w-[1600px] mx-auto px-4 md:px-6 py-6">
      <PageHeader
        mode={mode}
        onMode={switchMode}
        tableNo={tableNo}
        onTable={(n) => { setTableNo(n); setCart([]); setFlash(null); }}
      />

      {mode === 'takeaway' && (
        <TakeawayBar
          ready={takeawayReady}
          openOrders={openTakeaways}
          selectedId={takeawayOrderId}
          onSelect={(id) => { setTakeawayOrderId(id); setFlash(null); }}
          customerName={customerName}
          customerPhone={customerPhone}
          onCustomerName={setCustomerName}
          onCustomerPhone={setCustomerPhone}
        />
      )}

      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_400px] gap-6 mt-6">
        <section className="min-w-0">
          {/* Sticky filter bar — one chip per menu category so items are easy
              to find.  Each category prints at one of three stations (back
              kitchen / front kitchen / bar); see stationForCategory in lib/types. */}
          <div ref={menuTopRef} />
          <div className="sticky top-14 z-10 -mx-4 md:-mx-6 px-4 md:px-6 py-3 bg-[var(--cream-50)]/90 backdrop-blur border-b border-[var(--ink-200)] mb-6">

            {/* Category filter */}
            <div className="flex items-center gap-3 min-w-0">
              <span className="hidden md:inline text-[10px] uppercase tracking-widest text-[var(--ink-500)] font-bold shrink-0">
                Category
              </span>
              <div
                ref={chipRowRef}
                className={`flex gap-2 pb-1 -mx-1 px-1 flex-1 min-w-0 ${
                  chipsExpanded ? 'flex-wrap' : 'overflow-x-auto no-scrollbar'
                }`}
              >
                <FilterChip
                  chipKey="all"
                  active={categoryFilter === 'all'}
                  onClick={() => pickCategory('all')}
                  count={categoryCounts.all ?? 0}
                  variant="primary"
                >
                  <span className="text-base">🍽️</span>
                  <span>All</span>
                </FilterChip>
                {chips.map((c) => {
                  const n = categoryCounts[c.key] ?? 0;
                  if (n === 0 && categoryFilter !== c.key) return null;
                  return (
                    <FilterChip
                      key={c.key}
                      chipKey={c.key}
                      active={categoryFilter === c.key}
                      onClick={() => pickCategory(c.key)}
                      count={n}
                      variant="primary"
                    >
                      <span className="text-base">{c.emoji}</span>
                      <span>{c.label}</span>
                      {c.label_zh && (
                        <span className="text-[var(--ink-400)] font-normal hidden sm:inline">
                          · {c.label_zh}
                        </span>
                      )}
                    </FilterChip>
                  );
                })}
              </div>
              {/* Show all / fold categories (phone + tablet). */}
              <button
                type="button"
                onClick={() => setChipsExpanded((v) => !v)}
                aria-expanded={chipsExpanded}
                aria-label={chipsExpanded ? 'Show fewer categories' : 'Show all categories'}
                className={`lg:hidden shrink-0 self-start w-10 h-10 rounded-full border inline-flex items-center justify-center text-lg font-bold transition ${
                  chipsExpanded
                    ? 'bg-[var(--ink-900)] text-white border-[var(--ink-900)]'
                    : 'bg-white text-[var(--ink-700)] border-[var(--ink-200)]'
                }`}
              >
                <span className={`inline-block transition-transform ${chipsExpanded ? 'rotate-180' : ''}`}>▾</span>
              </button>
            </div>
          </div>

          {/* Categories as sections, items in a grid per section.  When
              a single category is filtered we skip the section header
              since the filter chip above already names it. */}
          <div className="space-y-6">
            {grouped.map(([category, list]) => {
              const cat = findCategory(categories, category);
              const meta = cat && { emoji: cat.emoji ?? '🍽️', label: cat.name, label_zh: cat.name_zh ?? '' };
              return (
              <section key={category}>
                {categoryFilter === 'all' && (
                  <h2 className="text-xs uppercase tracking-widest text-[var(--ink-500)] font-semibold mb-3 flex items-baseline gap-2">
                    {meta && <span className="text-base">{meta.emoji}</span>}
                    <span>{meta ? meta.label : category}</span>
                    {meta && meta.label_zh && (
                      <span className="text-[var(--ink-400)] font-normal normal-case tracking-normal">
                        · {meta.label_zh}
                      </span>
                    )}
                    <span className="ml-1 text-[var(--ink-400)] font-normal font-mono">
                      {list.length}
                    </span>
                  </h2>
                )}
                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-3">
                  {list.map((card) => (
                    <MenuButton
                      key={card.card.id}
                      item={card.card}
                      variants={card.variants}
                      onAdd={() => openAddModal(card)}
                    />
                  ))}
                  {/* Dish not on the menu? Ring it up here — prints at
                      this category's printer. */}
                  <CustomItemButton onAdd={() => setCustomFor(category)} />
                </div>
              </section>
              );
            })}

            {grouped.length === 0 && (
              <div className="py-16 text-center">
                <div className="text-6xl mb-3 opacity-40">🥟</div>
                <p className="text-[var(--ink-500)]">No items available.</p>
                <p className="text-xs text-[var(--ink-400)] mt-1">Add items in Admin → Menu.</p>
              </div>
            )}
          </div>
        </section>

        {/* Item options modal */}
        {optionsFor && (
          <ItemOptionsModal
            item={optionsFor.card}
            variants={optionsFor.variants}
            allowTakeaway={mode === 'dine_in'}
            onCancel={() => setOptionsFor(null)}
            onAdd={(line) => {
              addLineToCart(line);
              setOptionsFor(null);
            }}
          />
        )}

        {/* Custom (not on the menu) item modal */}
        {customFor !== null && (
          <CustomItemModal
            category={customFor}
            categoryLabel={(() => {
              const c = findCategory(categories, customFor);
              return c ? `${c.emoji ?? '🍽️'} ${c.name}${c.name_zh ? ` · ${c.name_zh}` : ''}` : customFor;
            })()}
            onCancel={() => setCustomFor(null)}
            onAdd={(line) => {
              addLineToCart(line);
              setCustomFor(null);
            }}
          />
        )}

        {/* Cart — sticky on desktop; on mobile it lives below the menu
             (natural page flow), plus a floating summary chip pinned to
             the bottom of the viewport for one-tap access. */}
        <aside id="cart-panel" className="lg:sticky lg:top-[76px] h-fit scroll-mt-24 pb-24 lg:pb-0">
          <CartPanel
            mode={mode}
            tableNo={tableNo}
            settingsForOrder={pricing}
            onToggleTakeaway={toggleTakeaway}
            lineUnit={lineUnit}
            feeOf={feeOf}
            existing={existing}
            cart={cart}
            breakdown={breakdown}
            settings={settings}
            newCount={newCount}
            imageByItemId={imageByItemId}
            onRemoveOne={removeOne}
            onAddOne={addOne}
            sending={sending}
            onSend={() => sendOrder(false)}
            onAddOnly={addOnlyReady ? () => sendOrder(true) : null}
            flash={flash}
          />
        </aside>
      </div>

      {/* Mobile-only floating cart summary — appears when cart has items */}
      {newCount > 0 && (
        <a
          href="#cart-panel"
          className="lg:hidden fixed bottom-4 left-1/2 -translate-x-1/2 z-30 flex items-center gap-3 px-5 py-3 rounded-full text-white font-bold shadow-lg active:scale-[0.98] transition"
          style={{
            background: 'linear-gradient(135deg, var(--brand-600), var(--brand-800))',
            boxShadow: 'var(--shadow-brand)',
          }}
        >
          <span className="inline-flex items-center justify-center w-6 h-6 rounded-full bg-white/25 text-xs font-mono">
            {newCount}
          </span>
          <span>View cart</span>
          <span className="font-mono">RM {breakdown.total.toFixed(2)}</span>
        </a>
      )}
    </main>
  );
}

// ─── page header ──────────────────────────────────────────────────────────

function PageHeader({
  mode,
  onMode,
  tableNo,
  onTable,
}: {
  mode: Mode;
  onMode: (m: Mode) => void;
  tableNo: number;
  onTable: (n: number) => void;
}) {
  // Typed table number.  It may be empty while the waiter is typing; it is
  // only applied on blur / Enter.  Empty or 0 falls back to the current
  // table, so an order can never go to a blank table.
  const [tableDraft, setTableDraft] = useState(String(tableNo));
  const [draftFor, setDraftFor] = useState(tableNo);
  if (draftFor !== tableNo) {
    // Table changed from outside (− / + buttons): show the new number.
    setDraftFor(tableNo);
    setTableDraft(String(tableNo));
  }
  function commitTable() {
    const n = parseInt(tableDraft, 10);
    if (Number.isFinite(n) && n >= 1) {
      if (n !== tableNo) onTable(n);
      else setTableDraft(String(tableNo));
    } else {
      setTableDraft(String(tableNo));
    }
  }

  return (
    <div className="flex flex-wrap items-end justify-between gap-4">
      <div>
        <p className="text-xs uppercase tracking-[0.2em] text-[var(--ink-500)]">
          Waiter
        </p>
        <h1 className="text-3xl md:text-4xl font-bold text-[var(--ink-900)] mt-1">
          Take Order
        </h1>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        {/* Dine-in (table) or take away (no table) */}
        <div
          role="tablist"
          aria-label="Order type"
          className="flex bg-white rounded-2xl p-1 border border-[var(--ink-200)]"
          style={{ boxShadow: 'var(--shadow-sm)' }}
        >
          {([
            { k: 'dine_in' as const, label: '🍽️ Dine-in' },
            { k: 'takeaway' as const, label: '🥡 Take away' },
          ]).map((o) => (
            <button
              key={o.k}
              role="tab"
              aria-selected={mode === o.k}
              onClick={() => onMode(o.k)}
              className={`px-4 py-2.5 rounded-xl text-sm font-bold transition ${
                mode === o.k ? 'text-white' : 'text-[var(--ink-700)] hover:bg-[var(--cream-100)]'
              }`}
              style={mode === o.k ? { background: 'linear-gradient(135deg, var(--brand-600), var(--brand-800))' } : undefined}
            >
              {o.label}
            </button>
          ))}
        </div>
        {mode === 'dine_in' && (
          <div className="flex items-center gap-2 bg-white rounded-2xl p-2 pl-4 border border-[var(--ink-200)]"
               style={{ boxShadow: 'var(--shadow-sm)' }}>
            <span className="text-xs uppercase tracking-wider text-[var(--ink-500)]">Table</span>
            <button
              onClick={() => onTable(Math.max(1, tableNo - 1))}
              className="w-9 h-9 rounded-lg bg-[var(--ink-100)] hover:bg-[var(--ink-200)] text-[var(--ink-700)] text-lg font-bold"
            >
              −
            </button>
            <input
              type="text"
              inputMode="numeric"
              pattern="[0-9]*"
              aria-label="Table number"
              value={tableDraft}
              onFocus={(e) => e.currentTarget.select()}
              onChange={(e) => setTableDraft(e.target.value.replace(/\D/g, '').slice(0, 3))}
              onBlur={commitTable}
              onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
              className="w-14 text-center font-mono text-2xl font-bold text-[var(--brand-700)] bg-transparent focus:outline-none focus:bg-[var(--cream-100)] rounded-lg"
            />
            <button
              onClick={() => onTable(tableNo + 1)}
              className="w-9 h-9 rounded-lg bg-[var(--ink-100)] hover:bg-[var(--ink-200)] text-[var(--ink-700)] text-lg font-bold"
            >
              +
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

// ─── take away bar ────────────────────────────────────────────────────────

// Pick "New take away" (with optional name / phone) or an open take away
// order to add more items to.
function TakeawayBar({
  ready,
  openOrders,
  selectedId,
  onSelect,
  customerName,
  customerPhone,
  onCustomerName,
  onCustomerPhone,
}: {
  ready: boolean | null;
  openOrders: OpenTakeaway[];
  selectedId: number | null;
  onSelect: (id: number | null) => void;
  customerName: string;
  customerPhone: string;
  onCustomerName: (v: string) => void;
  onCustomerPhone: (v: string) => void;
}) {
  const inputCls =
    'w-full px-3 py-2.5 border border-[var(--ink-200)] rounded-xl bg-white focus:border-[var(--brand-500)] focus:outline-none focus:ring-4 focus:ring-[var(--brand-100)]';
  return (
    <div
      className="mt-4 bg-white rounded-2xl border border-[var(--ink-200)] p-4"
      style={{ boxShadow: 'var(--shadow-sm)' }}
    >
      {ready === false && (
        <p className="mb-3 px-3 py-2 rounded-xl bg-[var(--brand-50)] text-sm text-[var(--brand-700)] font-semibold">
          Take away needs a one-time database update before orders can be sent. Ask the admin to run migrations/takeaway.sql.
        </p>
      )}
      <div className="flex gap-2 overflow-x-auto no-scrollbar pb-1">
        <button
          onClick={() => onSelect(null)}
          className={`shrink-0 px-4 py-2 rounded-full text-sm font-bold transition ${
            selectedId == null
              ? 'text-white'
              : 'bg-white text-[var(--ink-700)] border border-[var(--ink-200)] hover:border-[var(--brand-400)]'
          }`}
          style={selectedId == null ? { background: 'linear-gradient(135deg, var(--brand-600), var(--brand-800))' } : undefined}
        >
          + New take away
        </button>
        {openOrders.map((o) => {
          const active = selectedId === o.id;
          return (
            <button
              key={o.id}
              onClick={() => onSelect(o.id)}
              title="Add more items to this take away order"
              className={`shrink-0 px-4 py-2 rounded-full text-sm font-bold transition inline-flex items-center gap-1.5 ${
                active
                  ? 'bg-[var(--ink-900)] text-white'
                  : 'bg-[var(--cream-100)] text-[var(--ink-700)] border border-[var(--ink-200)] hover:border-[var(--brand-400)]'
              }`}
            >
              <span className="font-mono">🥡 {orderCode(o)}</span>
              {o.customer_name && <span className="font-normal">{o.customer_name}</span>}
              <span className={`font-mono text-[11px] ${active ? 'text-white/70' : 'text-[var(--ink-400)]'}`}>
                RM {o.total.toFixed(2)}
              </span>
            </button>
          );
        })}
      </div>
      {selectedId == null ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 mt-3">
          <input
            value={customerName}
            maxLength={40}
            onChange={(e) => onCustomerName(e.target.value)}
            placeholder="Customer name (optional)"
            aria-label="Customer name"
            className={inputCls}
          />
          <input
            value={customerPhone}
            maxLength={20}
            inputMode="tel"
            onChange={(e) => onCustomerPhone(e.target.value)}
            placeholder="Phone (optional, for phone orders)"
            aria-label="Customer phone"
            className={inputCls}
          />
        </div>
      ) : (
        <p className="mt-3 text-xs text-[var(--ink-500)]">
          New items are added to this take away order and sent to the kitchen.
        </p>
      )}
    </div>
  );
}

// ─── menu button ──────────────────────────────────────────────────────────

// Unified filter chip.  `primary` is used for category (bigger, brand
// coloured when active); `secondary` for station (compact, subtler).
function FilterChip({
  chipKey,
  active,
  onClick,
  count,
  children,
  variant = 'primary',
}: {
  chipKey?: string;
  active: boolean;
  onClick: () => void;
  count: number;
  children: React.ReactNode;
  variant?: 'primary' | 'secondary';
}) {
  const isPrimary = variant === 'primary';
  return (
    <button
      data-chip={chipKey}
      onClick={onClick}
      className={[
        'rounded-full whitespace-nowrap transition inline-flex items-center gap-1.5',
        isPrimary
          ? 'px-3.5 md:px-4 py-2 text-sm font-bold'
          : 'px-3 py-1 text-xs font-semibold',
        active
          ? isPrimary
            ? 'bg-[var(--brand-600)] text-white'
            : 'bg-[var(--ink-900)] text-white'
          : 'bg-white text-[var(--ink-700)] border border-[var(--ink-200)] hover:border-[var(--brand-400)]',
      ].join(' ')}
      style={active && isPrimary ? { boxShadow: 'var(--shadow-brand)' } : undefined}
    >
      {children}
      <span className={`ml-1 font-mono ${isPrimary ? 'text-[11px]' : 'text-[10px]'} ${active ? 'text-white/80' : 'text-[var(--ink-400)]'}`}>
        {count}
      </span>
    </button>
  );
}

function MenuButton({ item, variants, onAdd }: { item: MenuItem; variants?: MenuItem[]; onAdd: () => void }) {
  // A card with types inside (Kopi → Kopi / Kopi O / Kopi C).
  const types = variants && variants.length > 1 ? variants : null;
  return (
    <button
      onClick={onAdd}
      className="card-hover text-left bg-white rounded-2xl border border-[var(--ink-200)] active:scale-[0.98] overflow-hidden flex flex-col h-full"
      style={{ boxShadow: 'var(--shadow-sm)' }}
    >
      {item.image_url ? (
        <div className="aspect-[4/3] w-full overflow-hidden bg-[var(--cream-100)]">
          <img
            src={item.image_url}
            alt=""
            loading="lazy"
            className="w-full h-full object-cover"
          />
        </div>
      ) : (
        <div className="aspect-[4/3] w-full flex items-center justify-center bg-[var(--cream-100)] text-4xl opacity-40">
          {item.station === 'bar' ? '🫖' : '🥟'}
        </div>
      )}
      <div className="p-3 md:p-4 flex-1 flex flex-col">
        <div className="flex-1 min-h-[42px]">
          <h3 className="font-bold text-[var(--ink-900)] leading-snug text-sm md:text-[15px] line-clamp-2">
            {item.name_en}
          </h3>
          {item.name_zh && (
            <p className="text-xs md:text-sm text-[var(--ink-500)] mt-0.5 line-clamp-1">
              {item.name_zh}
            </p>
          )}
          {types && (
            <span className="inline-block mt-1.5 text-[11px] font-semibold px-2 py-0.5 rounded-full bg-[var(--cream-100)] text-[var(--brand-700)] border border-[var(--ink-200)]">
              {types.length} types
            </span>
          )}
        </div>
        <div className="mt-2.5 md:mt-3 flex items-center justify-between gap-2">
          {(() => {
            if (types) {
              const min = Math.min(...types.map((t) => Number(t.price)));
              return (
                <span className="text-[var(--brand-700)] font-mono font-bold text-sm md:text-base whitespace-nowrap">
                  <span className="font-sans text-[11px] font-semibold text-[var(--ink-500)]">from </span>
                  RM {min.toFixed(2)}
                </span>
              );
            }
            const range = sizePriceRange(item);
            if (range) {
              return (
                // "from RM 7.00": a full range doesn't fit on narrow cards.
                <span className="text-[var(--brand-700)] font-mono font-bold text-sm md:text-base whitespace-nowrap">
                  {range.max > range.min && (
                    <span className="font-sans text-[11px] font-semibold text-[var(--ink-500)]">from </span>
                  )}
                  RM {range.min.toFixed(2)}
                </span>
              );
            }
            return (
              <span className="text-[var(--brand-700)] font-mono font-bold text-sm md:text-base whitespace-nowrap">
                RM {Number(item.price).toFixed(2)}
                {item.price_cold != null && ` / ${Number(item.price_cold).toFixed(2)}`}
              </span>
            );
          })()}
          <span
            className="text-sm font-bold w-7 h-7 md:w-8 md:h-8 rounded-full flex items-center justify-center text-white shrink-0"
            style={{
              background: 'linear-gradient(135deg, var(--brand-500), var(--brand-700))',
            }}
          >
            +
          </span>
        </div>
      </div>
    </button>
  );
}

// "Custom item" tile shown at the end of every category's grid.
function CustomItemButton({ onAdd }: { onAdd: () => void }) {
  return (
    <button
      onClick={onAdd}
      className="text-left rounded-2xl border-2 border-dashed border-[var(--ink-300)] bg-white/60 hover:border-[var(--brand-400)] hover:bg-white active:scale-[0.98] transition flex flex-col items-center justify-center gap-1 p-4 min-h-[160px] h-full"
    >
      <span
        className="text-xl font-bold w-10 h-10 rounded-full flex items-center justify-center text-white"
        style={{ background: 'linear-gradient(135deg, var(--brand-500), var(--brand-700))' }}
      >
        +
      </span>
      <span className="font-bold text-sm text-[var(--ink-900)] mt-1">Custom item</span>
      <span className="text-xs text-[var(--ink-500)] text-center">Not on the menu? Type name &amp; price</span>
    </button>
  );
}

// ─── cart panel ───────────────────────────────────────────────────────────

function CartPanel({
  mode,
  tableNo,
  settingsForOrder,
  onToggleTakeaway,
  lineUnit,
  feeOf,
  existing,
  cart,
  breakdown,
  settings,
  newCount,
  imageByItemId,
  onRemoveOne,
  onAddOne,
  sending,
  onSend,
  onAddOnly,
  flash,
}: {
  mode: Mode;
  tableNo: number;
  settingsForOrder: Pick<ShopSettings, 'service_charge_pct'>;
  onToggleTakeaway: (key: string) => void;
  lineUnit: (l: CartLine) => number;
  feeOf: (l: CartLine) => number;
  existing: ExistingOrder | null;
  cart: CartLine[];
  breakdown: ReturnType<typeof computeBreakdown>;
  settings: ShopSettings;
  newCount: number;
  imageByItemId: Map<number, string>;
  onRemoveOne: (key: string) => void;
  onAddOne: (key: string) => void;
  sending: boolean;
  onSend: () => void;
  // null = button hidden (database update not run yet).
  onAddOnly: (() => void) | null;
  flash: string | null;
}) {
  return (
    <div
      className="bg-white rounded-3xl border border-[var(--ink-200)] overflow-hidden"
      style={{ boxShadow: 'var(--shadow-md)' }}
    >
      {/* Header */}
      <div
        className="px-5 py-4 text-white"
        style={{
          background:
            'linear-gradient(135deg, var(--brand-700), var(--brand-900))',
        }}
      >
        <div className="flex items-baseline justify-between">
          {mode === 'dine_in' ? (
            <div>
              <p className="text-[10px] uppercase tracking-[0.25em] text-white/70">
                Table
              </p>
              <p className="text-2xl font-bold">
                {tableNo}
                {existing && (
                  <span className="ml-2 text-xs font-normal text-white/70 font-mono">
                    {orderCode({ ...existing, table_number: tableNo })}
                  </span>
                )}
              </p>
            </div>
          ) : (
            <div className="min-w-0">
              <p className="text-[10px] uppercase tracking-[0.25em] text-white/70">
                🥡 Take away
              </p>
              <p className="text-2xl font-bold truncate">
                {existing ? orderCode({ ...existing, table_number: null }) : 'New'}
                {existing?.customer_name && (
                  <span className="ml-2 text-sm font-normal text-white/80">
                    {existing.customer_name}
                  </span>
                )}
              </p>
            </div>
          )}
          <div className="text-right">
            <p className="text-[10px] uppercase tracking-[0.25em] text-white/70">Total</p>
            <p className="text-3xl font-bold font-mono">
              RM {breakdown.total.toFixed(2)}
            </p>
          </div>
        </div>
      </div>

      <div className="p-5">
        {/* Existing items */}
        {existing && existing.lines.length > 0 && (
          <>
            <p className="text-[10px] uppercase tracking-widest text-[var(--ink-400)] font-semibold mb-2">
              {mode === 'dine_in' ? 'On this table' : 'Already ordered'}
            </p>
            <ul className="space-y-2 mb-4">
              {existing.lines.map((l) => {
                const img = l.menu_item_id != null ? imageByItemId.get(l.menu_item_id) : undefined;
                return (
                  <li key={l.id} className="flex items-start gap-2 text-sm">
                    <CartThumb src={img} station="kitchen" />
                    <div className="min-w-0 flex-1">
                      <div>
                        <span className="font-mono text-[var(--ink-400)]">{l.qty}×</span>{' '}
                        <span className="text-[var(--ink-700)]">{l.name_en}</span>
                      </div>
                      {l.name_zh && (
                        <div className="text-xs text-[var(--ink-400)]">{l.name_zh}</div>
                      )}
                      {l.options && (
                        <div className="text-[10px] text-[var(--gold-600)] font-semibold mt-0.5">
                          {l.options}
                        </div>
                      )}
                      {l.note && (
                        <div className="text-[10px] text-[var(--ink-500)] italic mt-0.5">
                          &ldquo;{l.note}&rdquo;
                        </div>
                      )}
                      <StatusBadge status={l.kitchen_status} />
                    </div>
                    <span className="font-mono text-[var(--ink-500)] ml-2 shrink-0">
                      RM {(l.price * l.qty).toFixed(2)}
                    </span>
                  </li>
                );
              })}
            </ul>
            <div className="h-px bg-[var(--ink-200)] mb-4" />
          </>
        )}

        {/* New cart */}
        <p className="text-[10px] uppercase tracking-widest text-[var(--ink-400)] font-semibold mb-2">
          New order
        </p>
        {cart.length === 0 ? (
          <div className="text-center py-6 bg-[var(--cream-100)] rounded-xl mb-4">
            <div className="text-3xl mb-1">🥢</div>
            <p className="text-sm text-[var(--ink-500)]">
              Tap items to add them.
            </p>
          </div>
        ) : (
          <ul className="space-y-2 mb-4">
            {cart.map((l) => (
              <li
                key={l.key}
                className="flex items-start justify-between gap-2 bg-[var(--cream-100)] rounded-xl px-2 py-2"
              >
                <CartThumb src={l.item.image_url ?? undefined} station={l.item.station} />
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-semibold text-[var(--ink-900)] truncate">
                    {l.item.name_en}
                  </p>
                  {l.custom && (
                    <span className="inline-block text-[9px] px-1.5 py-0.5 rounded-full uppercase font-bold bg-[var(--jade-100)] text-[var(--jade-600)]">
                      Custom item
                    </span>
                  )}
                  {l.item.name_zh && (
                    <p className="text-xs text-[var(--ink-500)] truncate">
                      {l.item.name_zh}
                    </p>
                  )}
                  {l.options.length > 0 && (
                    <p className="text-[10px] text-[var(--gold-600)] font-semibold mt-0.5 break-words">
                      {l.options.join(', ')}
                    </p>
                  )}
                  {feeOf(l) > 0 && (
                    <p className="text-[10px] text-[var(--ink-500)] mt-0.5">
                      + packaging RM {feeOf(l).toFixed(2)} each
                    </p>
                  )}
                  {mode === 'dine_in' && (
                    <button
                      onClick={() => onToggleTakeaway(l.key)}
                      aria-pressed={!!l.takeaway}
                      className={`mt-1 text-[10px] px-2 py-1 rounded-full font-bold uppercase tracking-wider transition ${
                        l.takeaway
                          ? 'bg-[var(--gold-500)] text-black'
                          : 'bg-white text-[var(--ink-500)] border border-[var(--ink-200)] hover:border-[var(--brand-400)]'
                      }`}
                    >
                      🥡 {l.takeaway ? 'Take away' : 'Pack to take away'}
                    </button>
                  )}
                  {l.note && (
                    <p className="text-[10px] text-[var(--ink-500)] italic mt-0.5 truncate">
                      &ldquo;{l.note}&rdquo;
                    </p>
                  )}
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    onClick={() => onRemoveOne(l.key)}
                    className="w-8 h-8 rounded-lg bg-white border border-[var(--ink-200)] text-[var(--ink-700)] font-bold text-lg hover:border-[var(--brand-400)]"
                    aria-label="Remove one"
                  >
                    −
                  </button>
                  <span className="font-mono w-6 text-center font-bold">{l.qty}</span>
                  <button
                    onClick={() => onAddOne(l.key)}
                    className="w-8 h-8 rounded-lg bg-white border border-[var(--ink-200)] text-[var(--ink-700)] font-bold text-lg hover:border-[var(--brand-400)]"
                    aria-label="Add one"
                  >
                    +
                  </button>
                </div>
                <span className="font-mono w-16 text-right text-sm text-[var(--brand-700)] font-bold">
                  RM {(lineUnit(l) * l.qty).toFixed(2)}
                </span>
              </li>
            ))}
          </ul>
        )}

        {/* Breakdown */}
        {(existing || cart.length > 0) && (
          <div className="text-sm space-y-1 border-t border-[var(--ink-100)] pt-4">
            <Row label="Subtotal" value={breakdown.subtotal} />
            {breakdown.service_charge > 0 && (
              <Row label={`Service ${Number(settingsForOrder.service_charge_pct)}%`} value={breakdown.service_charge} />
            )}
            {breakdown.tax > 0 && (
              <Row label={`SST ${Number(settings.sst_pct)}%`} value={breakdown.tax} />
            )}
            {breakdown.rounding !== 0 && <Row label="Rounding" value={breakdown.rounding} />}
          </div>
        )}

        {/* Send — the button says where the order goes (TABLE 5 / TAKE AWAY)
             in big letters, and take away is a different colour, so a
             mode mix-up is caught before the ticket prints. */}
        {cart.length > 0 && (
          <button
            onClick={onSend}
            disabled={sending}
            className="mt-5 w-full text-white font-bold py-3 rounded-2xl transition disabled:opacity-60"
            style={{
              background:
                mode === 'takeaway'
                  ? 'linear-gradient(135deg, var(--gold-500), var(--gold-600))'
                  : 'linear-gradient(135deg, var(--brand-600), var(--brand-800))',
              boxShadow: 'var(--shadow-brand)',
            }}
          >
            {sending ? (
              <span className="text-base">Sending…</span>
            ) : (
              <>
                <span className="block text-xl tracking-wide">
                  {mode === 'dine_in'
                    ? `🍽 TABLE ${tableNo}`
                    : `🥡 TAKE AWAY${existing ? ` ${orderCode({ ...existing, table_number: null })}` : ''}`}
                </span>
                <span className="block text-sm font-semibold text-white/90">
                  {`Send to Kitchen (${newCount})  ·  RM ${breakdown.total.toFixed(2)}`}
                </span>
              </>
            )}
          </button>
        )}

        {/* Add to the bill only: food already served, nothing prints. */}
        {cart.length > 0 && onAddOnly && (
          <button
            onClick={onAddOnly}
            disabled={sending}
            className="mt-2 w-full py-3.5 rounded-2xl text-base font-bold border-2 border-[var(--ink-200)] text-[var(--ink-700)] bg-white hover:bg-[var(--cream-100)] transition disabled:opacity-60"
          >
            {`Add to Order · ${mode === 'dine_in' ? `Table ${tableNo}` : 'Take away'}`}
          </button>
        )}

        {flash && (
          <div className="mt-4 text-center py-2 px-3 rounded-xl bg-[var(--jade-100)] text-[var(--jade-600)] text-sm font-semibold">
            {flash}
          </div>
        )}
      </div>
    </div>
  );
}

function Row({ label, value }: { label: string; value: number }) {
  return (
    <div className="flex justify-between text-[var(--ink-500)]">
      <span>{label}</span>
      <span className="font-mono">RM {value.toFixed(2)}</span>
    </div>
  );
}

// ─── item options modal ──────────────────────────────────────────────────

// Modifier chip colours on the item popup: "No ..." in red, add-ons ("+...",
// or anything priced) in green, other choices (Braised, Dry Fried) neutral.
const MOD_LOOK: Record<ModifierKind, { idle: string; active: string; tag: string }> = {
  remove: {
    idle: 'bg-[var(--brand-50)] text-[var(--brand-700)] border-[var(--brand-200)] hover:border-[var(--brand-400)]',
    active: 'linear-gradient(135deg, var(--brand-500), var(--brand-700))',
    tag: 'text-[var(--brand-700)]',
  },
  add: {
    idle: 'bg-[var(--jade-100)] text-[var(--jade-600)] border-[#9DD9C0] hover:border-[var(--jade-500)]',
    active: 'linear-gradient(135deg, var(--jade-500), var(--jade-600))',
    tag: 'text-[var(--jade-600)]',
  },
  other: {
    idle: 'bg-[var(--cream-100)] text-[var(--ink-700)] border-[var(--ink-200)] hover:border-[var(--brand-400)]',
    active: 'linear-gradient(135deg, var(--gold-500), var(--brand-600))',
    tag: 'text-[var(--brand-700)]',
  },
};

// Colour for chips in a group the admin named (e.g. "Noodle 面类").
const CUSTOM_GROUP_LOOK = {
  idle: 'bg-[#FFF7E0] text-[var(--gold-600)] border-[var(--gold-300)] hover:border-[var(--gold-500)]',
  active: 'linear-gradient(135deg, var(--gold-400), var(--gold-600))',
  tag: 'text-[var(--gold-600)]',
};

function ItemOptionsModal({
  item: card,
  variants,
  allowTakeaway,
  onCancel,
  onAdd,
}: {
  item: MenuItem;
  // The orderable types inside this card (Kopi / Kopi O / Kopi C), card
  // item first.  More than one = the popup starts with a "Type" row and the
  // waiter must pick one; the picked type is what goes in the cart, so
  // tickets and reports show the real drink.  See lib/variants.ts.
  variants?: MenuItem[];
  // Dine-in only: offer "pack this item to take away".
  allowTakeaway: boolean;
  onCancel: () => void;
  onAdd: (line: CartLine) => void;
}) {
  const types = variants && variants.length > 1 ? variants : null;
  const [typeId, setTypeId] = useState<number | null>(null);
  const needsType = types != null && typeId == null;
  // The item actually being ordered.  Until a type is picked, the first
  // type's hot/cold and modifiers are shown (prices hidden).
  const item: MenuItem =
    (types && types.find((t) => t.id === typeId)) || variants?.[0] || card;
  const [qty, setQty] = useState(1);
  // Chosen modifiers, by their index in item.options_available.
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [note, setNote] = useState('');
  const [takeaway, setTakeaway] = useState(false);
  // Portion sizes (e.g. 1 person / 2 people / 3 people), each with its own
  // fixed price.  The waiter must pick one; its price replaces the base
  // price, and hot/cold and shared plate don't apply.
  const sizes = portionSizes(item);
  const hasSizes = sizes.length > 0;
  const [sizeIdx, setSizeIdx] = useState<number | null>(sizes.length === 1 ? 0 : null);
  const size = hasSizes && sizeIdx != null ? sizes[sizeIdx] : null;
  const needsSize = hasSizes && !size;
  // Drinks with a cold price get a Hot/Cold choice (defaults to Hot).
  const hasHotCold = item.price_cold != null && !hasSizes;
  const [temp, setTemp] = useState<'hot' | 'cold'>('hot');
  const basePrice = size
    ? size.price
    : hasSizes
    ? 0
    : Number(hasHotCold && temp === 'cold' ? item.price_cold : item.price);
  const mods = Array.isArray(item.options_available) ? item.options_available : [];
  // Picked modifiers in menu order, so the saved text is stable.
  const chosen = mods.filter((_, idx) => selected.has(idx));
  // Chips grouped on screen (see groupModifiers): Options, the admin's own
  // groups, No, Add-ons.
  const modGroups = groupModifiers(mods);
  const addonTotal = chosen.reduce((s, m) => s + addonPrice(m), 0);
  // Shared plate ("cook as pax"): one plate for `pax` people, each paying
  // base − share discount.  pax 1 = a normal plate at full price.
  const discount = hasSizes ? 0 : shareDiscount(item);
  const [pax, setPax] = useState(1);
  const sharing = discount > 0 && pax > 1;
  const perPax = Math.round(((Math.max(0, basePrice - discount)) + (ADDONS_PER_PAX ? addonTotal : 0)) * 100) / 100;
  // Sold by piece (Shui jiao): the counter below picks PIECES for one bowl,
  // and add-ons count once per bowl.  Not combined with sizes or sharing.
  const byPiece = item.sold_by_piece === true && !hasSizes && discount <= 0;
  // Unit price for ONE plate = base + add-ons, or the shared-plate total,
  // or (by piece) pieces × base + add-ons for the whole bowl.
  const unitPrice = byPiece
    ? piecePrice(basePrice, qty, addonTotal)
    : platePrice(basePrice, addonTotal, discount > 0 ? pax : 1, discount);
  // How many order lines' worth go in the cart: a by-piece bowl is one line.
  const lineQty = byPiece ? 1 : qty;

  function toggle(idx: number) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  }

  // Switch type: keep the picked modifiers the new type also has (matched
  // by name, e.g. Kosong), and reset the size choice to the new type's.
  function pickType(t: MenuItem) {
    if (t.id === item.id && typeId != null) return;
    const oldMods = Array.isArray(item.options_available) ? item.options_available : [];
    const newMods = Array.isArray(t.options_available) ? t.options_available : [];
    const keep = new Set<number>();
    for (const idx of selected) {
      const m = oldMods[idx];
      if (!m) continue;
      const j = newMods.findIndex((n) => n.label === m.label && (n.label_zh || '') === (m.label_zh || ''));
      if (j >= 0) keep.add(j);
    }
    setSelected(keep);
    const newSizes = portionSizes(t);
    setSizeIdx(newSizes.length === 1 ? 0 : null);
    setPax(1);
    setTypeId(t.id);
  }

  function submit() {
    if (needsSize || needsType) return;
    const tempLabel = hasHotCold ? (temp === 'cold' ? 'Cold 冰' : 'Hot 热') : null;
    const line: CartLine = {
      key: `${item.id}-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      item,
      qty: lineQty,
      unitPrice,
      options: [
        // Portion size / shared plate / pieces first so the kitchen sees it straight away.
        ...(byPiece ? [piecesOptionText(qty)] : []),
        ...(size ? [sizeOptionText(size)] : []),
        ...(sharing ? [shareOptionText(pax, perPax)] : []),
        ...(tempLabel ? [tempLabel] : []),
        ...chosen.map(modifierOptionText),
      ],
      note: note.trim(),
      takeaway: allowTakeaway && takeaway,
    };
    onAdd(line);
  }

  return (
    <ModalShell
      onClose={onCancel}
      title={types ? card.name_en : item.name_en}
      sub={(types ? card.name_zh : item.name_zh) ?? undefined}
    >
      {(types ? card.image_url : item.image_url) && (
        <div className="w-full aspect-[4/2] rounded-2xl overflow-hidden mb-4 bg-[var(--cream-100)]">
          <img src={(types ? card.image_url : item.image_url) as string} alt="" className="w-full h-full object-cover" />
        </div>
      )}

      {types && (
        <>
          <p className="block text-xs uppercase tracking-widest text-[var(--ink-500)] mb-2 font-semibold">
            Type {needsType && <span className="text-[var(--brand-600)] normal-case tracking-normal">· pick one</span>}
          </p>
          <div className={`grid gap-2 mb-4 ${types.length === 2 ? 'grid-cols-2' : types.length === 4 ? 'grid-cols-2 sm:grid-cols-4' : 'grid-cols-2 sm:grid-cols-3'}`}>
            {types.map((t) => {
              const active = typeId === t.id;
              const tSizes = portionSizes(t);
              const priceText = tSizes.length > 0
                ? `from RM ${Math.min(...tSizes.map((z) => z.price)).toFixed(2)}`
                : `RM ${Number(t.price).toFixed(2)}${t.price_cold != null && Number(t.price_cold) !== Number(t.price) ? ` / ${Number(t.price_cold).toFixed(2)}` : ''}`;
              return (
                <button
                  key={t.id}
                  onClick={() => pickType(t)}
                  aria-pressed={active}
                  className={`py-3 px-2 rounded-xl text-sm font-bold transition flex flex-col items-center gap-0.5 ${
                    active
                      ? 'text-white'
                      : 'bg-[var(--cream-100)] text-[var(--ink-700)] border border-[var(--ink-200)] hover:border-[var(--brand-400)]'
                  }`}
                  style={active ? { background: 'linear-gradient(135deg, var(--brand-600), var(--brand-800))' } : undefined}
                >
                  <span className="leading-tight text-center text-base">{t.name_en}</span>
                  {t.name_zh && (
                    <span className={`leading-tight text-center text-xs font-semibold ${active ? 'text-white/90' : 'text-[var(--ink-500)]'}`}>{t.name_zh}</span>
                  )}
                  <span className={`font-mono text-xs ${active ? 'text-white/90' : 'text-[var(--brand-700)]'}`}>
                    {priceText}
                  </span>
                </button>
              );
            })}
          </div>
        </>
      )}

      {hasSizes && (
        <>
          <p className="block text-xs uppercase tracking-widest text-[var(--ink-500)] mb-2 font-semibold">
            Portion size {needsSize && <span className="text-[var(--brand-600)] normal-case tracking-normal">· pick one</span>}
          </p>
          <div className={`grid gap-2 mb-4 ${sizes.length === 2 ? 'grid-cols-2' : sizes.length === 4 ? 'grid-cols-2 sm:grid-cols-4' : 'grid-cols-2 sm:grid-cols-3'}`}>
            {sizes.map((s, idx) => {
              const active = sizeIdx === idx;
              return (
                <button
                  key={`${s.label}-${idx}`}
                  onClick={() => setSizeIdx(idx)}
                  aria-pressed={active}
                  className={`py-3 px-2 rounded-xl text-sm font-bold transition flex flex-col items-center gap-0.5 ${
                    active
                      ? 'text-white'
                      : 'bg-[var(--cream-100)] text-[var(--ink-700)] border border-[var(--ink-200)] hover:border-[var(--brand-400)]'
                  }`}
                  style={active ? { background: 'linear-gradient(135deg, var(--brand-600), var(--brand-800))' } : undefined}
                >
                  <span className="leading-tight text-center">{sizeName(s)}</span>
                  <span className={`font-mono text-xs ${active ? 'text-white/90' : 'text-[var(--brand-700)]'}`}>
                    RM {s.price.toFixed(2)}
                  </span>
                </button>
              );
            })}
          </div>
        </>
      )}

      {hasHotCold && (
        <>
          <p className="block text-xs uppercase tracking-widest text-[var(--ink-500)] mb-2 font-semibold">
            Hot or Cold
          </p>
          <div className="grid grid-cols-2 gap-2 mb-4">
            {([
              { k: 'hot' as const, label: '🔥 Hot 热', p: item.price },
              { k: 'cold' as const, label: '🧊 Cold 冰', p: item.price_cold as number },
            ]).map((o) => (
              <button
                key={o.k}
                onClick={() => setTemp(o.k)}
                className={`py-3 rounded-xl text-sm font-bold transition ${
                  temp === o.k
                    ? 'text-white'
                    : 'bg-[var(--cream-100)] text-[var(--ink-700)] border border-[var(--ink-200)] hover:border-[var(--brand-400)]'
                }`}
                style={temp === o.k ? { background: 'linear-gradient(135deg, var(--brand-600), var(--brand-800))' } : undefined}
              >
                {o.label}{needsType ? '' : ` · RM ${Number(o.p).toFixed(2)}`}
              </button>
            ))}
          </div>
        </>
      )}

      {discount > 0 && (
        <>
          <p className="block text-xs uppercase tracking-widest text-[var(--ink-500)] mb-1 font-semibold">
            One plate to share?
          </p>
          <p className="text-xs text-[var(--ink-500)] mb-2">
            Cooked in one plate for several people. Each pax pays RM {Math.max(0, basePrice - discount).toFixed(2)}
            {' '}(RM {discount.toFixed(2)} less). For separate plates, leave this on &ldquo;Own plate&rdquo; and change Quantity.
          </p>
          <div className="grid grid-cols-3 sm:grid-cols-6 gap-2 mb-4">
            {[1, 2, 3, 4, 5, 6].map((n) => (
              <button
                key={n}
                onClick={() => setPax(n)}
                className={`py-2.5 rounded-xl text-sm font-bold transition ${
                  pax === n
                    ? 'text-white'
                    : 'bg-[var(--cream-100)] text-[var(--ink-700)] border border-[var(--ink-200)] hover:border-[var(--brand-400)]'
                }`}
                style={pax === n ? { background: 'linear-gradient(135deg, var(--brand-600), var(--brand-800))' } : undefined}
              >
                {n === 1 ? 'Own plate' : `${n} pax`}
              </button>
            ))}
          </div>
        </>
      )}

      {modGroups.map((g) => (
        <div key={g.key}>
          <p className="block text-xs uppercase tracking-widest text-[var(--ink-500)] mb-2 font-semibold">
            {modGroups.length > 1 || g.custom ? g.title : 'Modifiers'}
          </p>
          <div className="flex flex-wrap gap-2 mb-4">
            {g.items.map(({ o, idx }) => {
              const active = selected.has(idx);
              const tag = addonTag(o);
              const look = g.custom ? CUSTOM_GROUP_LOOK : MOD_LOOK[modifierKind(o)];
              return (
                <button
                  key={`${o.label}-${idx}`}
                  onClick={() => toggle(idx)}
                  title={modifierName(o)}
                  className={`px-3 py-1.5 rounded-full text-xs font-bold transition border ${active ? 'text-white border-transparent' : look.idle}`}
                  style={active ? { background: look.active } : undefined}
                >
                  {o.label}
                  {o.label_zh && <span> · {o.label_zh}</span>}
                  {tag && (
                    <span className={`ml-1.5 font-mono ${active ? 'text-white' : look.tag}`}>
                      {tag}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      ))}

      {allowTakeaway && (
        <button
          onClick={() => setTakeaway((v) => !v)}
          aria-pressed={takeaway}
          className={`w-full mb-4 py-3 rounded-xl text-sm font-bold transition flex items-center justify-center gap-2 ${
            takeaway
              ? 'bg-[var(--gold-500)] text-black'
              : 'bg-[var(--cream-100)] text-[var(--ink-700)] border border-[var(--ink-200)] hover:border-[var(--brand-400)]'
          }`}
        >
          <span>🥡</span>
          <span>{takeaway ? 'Take away: pack this item ✓' : 'Take away (pack this item)'}</span>
        </button>
      )}

      <label className="block text-xs uppercase tracking-widest text-[var(--ink-500)] mb-1.5 font-semibold">
        Note
      </label>
      <textarea
        value={note}
        onChange={(e) => setNote(e.target.value)}
        placeholder="e.g. customer is allergic to peanut"
        rows={2}
        className="w-full px-4 py-3 border border-[var(--ink-200)] rounded-xl mb-4 focus:border-[var(--brand-500)] focus:outline-none focus:ring-4 focus:ring-[var(--brand-100)]"
      />

      <div className="flex items-center gap-3 mb-4 bg-[var(--cream-100)] rounded-xl p-2">
        <span className="text-xs uppercase tracking-widest text-[var(--ink-500)] font-semibold pl-2">
          {byPiece ? 'Pieces' : sharing ? 'Plates' : 'Quantity'}
        </span>
        <button
          onClick={() => setQty(Math.max(1, qty - 1))}
          className="w-10 h-10 rounded-lg bg-white border border-[var(--ink-200)] text-lg font-bold"
        >
          −
        </button>
        <span className="flex-1 text-center text-2xl font-bold font-mono">{qty}</span>
        <button
          onClick={() => setQty(qty + 1)}
          className="w-10 h-10 rounded-lg bg-white border border-[var(--ink-200)] text-lg font-bold"
        >
          +
        </button>
      </div>

      {byPiece ? (
        <div className="mb-3 px-3 py-2 rounded-xl bg-[var(--cream-100)] text-sm text-[var(--ink-700)] flex justify-between gap-2">
          <span>
            {qty} pcs × RM {basePrice.toFixed(2)}
            {addonTotal > 0 && ` + add-ons RM ${addonTotal.toFixed(2)}`}
          </span>
          <span className="font-mono font-bold text-[var(--brand-700)]">
            RM {unitPrice.toFixed(2)} / bowl
          </span>
        </div>
      ) : sharing ? (
        <div className="mb-3 px-3 py-2 rounded-xl bg-[var(--cream-100)] text-sm text-[var(--ink-700)] flex justify-between gap-2">
          <span>
            1 plate for {pax} pax · RM {perPax.toFixed(2)} × {pax}
            {addonTotal > 0 && !ADDONS_PER_PAX && ` + add-ons RM ${addonTotal.toFixed(2)}`}
          </span>
          <span className="font-mono font-bold text-[var(--brand-700)]">
            RM {unitPrice.toFixed(2)} / plate
          </span>
        </div>
      ) : addonTotal > 0 && !needsSize && (
        <div className="mb-3 px-3 py-2 rounded-xl bg-[var(--cream-100)] text-sm text-[var(--ink-700)] flex justify-between gap-2">
          <span>
            {size ? `${size.label} ` : ''}RM {basePrice.toFixed(2)} + add-ons RM {addonTotal.toFixed(2)}
          </span>
          <span className="font-mono font-bold text-[var(--brand-700)]">
            RM {unitPrice.toFixed(2)} each
          </span>
        </div>
      )}

      <div className="grid grid-cols-2 gap-2">
        <SecondaryBtn onClick={onCancel}>Cancel</SecondaryBtn>
        <PrimaryBtn onClick={submit} disabled={needsSize || needsType}>
          {needsType
            ? 'Pick a type'
            : needsSize
            ? 'Pick a size'
            : `Add ${lineQty > 1 ? `${lineQty}× ` : ''}· RM ${(unitPrice * lineQty).toFixed(2)}`}
        </PrimaryBtn>
      </div>
    </ModalShell>
  );
}

const STATION_LABEL: Record<PrintStation, string> = {
  kitchen: 'Back Kitchen',
  cashier: 'Front Kitchen',
  bar: 'Bar',
};

// Highest price a custom item accepts — catches a mistyped "850" for 8.50.
const CUSTOM_MAX_PRICE = 500;

function CustomItemModal({
  category,
  categoryLabel,
  onCancel,
  onAdd,
}: {
  category: string;
  categoryLabel: string;
  onCancel: () => void;
  onAdd: (line: CartLine) => void;
}) {
  const [name, setName] = useState('');
  const [nameZh, setNameZh] = useState('');
  const [priceText, setPriceText] = useState('');
  const [qty, setQty] = useState(1);
  const [note, setNote] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const station = stationForCategory(category);

  const price = Math.round(Number(priceText) * 100) / 100;
  const priceOk = priceText.trim() !== '' && Number.isFinite(price) && price > 0 && price <= CUSTOM_MAX_PRICE;
  // Button stays tappable once both are typed so a bad price explains itself.
  const ready = name.trim() !== '' && priceText.trim() !== '';

  function submit() {
    if (!name.trim()) return setErr('Type the dish name.');
    if (!priceOk) {
      return setErr(
        Number(priceText) > CUSTOM_MAX_PRICE
          ? `Price looks too high (max RM ${CUSTOM_MAX_PRICE}). Check it again.`
          : 'Type a price above RM 0.00.'
      );
    }
    // Stand-in menu item: unique negative id so it never merges with
    // another line; sent to the database with menu_item_id = null.
    const id = -(Date.now() * 1000 + Math.floor(Math.random() * 1000));
    const item: MenuItem = {
      id,
      name_en: name.trim().slice(0, 80),
      name_zh: nameZh.trim().slice(0, 40) || null,
      price,
      price_cold: null,
      image_url: null,
      options_available: [],
      category,
      is_available: true,
      temporarily_disabled: false,
      station,
    };
    onAdd({
      key: `custom-${-id}`,
      item,
      qty,
      unitPrice: price,
      options: [],
      note: note.trim().slice(0, 200),
      custom: true,
    });
  }

  const inputCls =
    'w-full px-4 py-3 border border-[var(--ink-200)] rounded-xl focus:border-[var(--brand-500)] focus:outline-none focus:ring-4 focus:ring-[var(--brand-100)]';
  const labelCls = 'block text-xs uppercase tracking-widest text-[var(--ink-500)] mb-1.5 font-semibold';

  return (
    <ModalShell onClose={onCancel} title="Custom item" sub={categoryLabel}>
      <p className="text-xs text-[var(--ink-500)] mb-4">
        For a dish that isn&rsquo;t on the menu. Prints at the{' '}
        <span className="font-bold text-[var(--ink-700)]">{STATION_LABEL[station]}</span> printer, like the rest of this category.
      </p>

      <label className={labelCls} htmlFor="custom-name">Dish name</label>
      <input
        id="custom-name"
        autoFocus
        value={name}
        maxLength={80}
        onChange={(e) => { setName(e.target.value); setErr(null); }}
        placeholder="e.g. Steamed fish head"
        className={`${inputCls} mb-3`}
      />

      <label className={labelCls} htmlFor="custom-name-zh">Chinese name (optional)</label>
      <input
        id="custom-name-zh"
        value={nameZh}
        maxLength={40}
        onChange={(e) => setNameZh(e.target.value)}
        placeholder="e.g. 蒸鱼头"
        className={`${inputCls} mb-3`}
      />

      <label className={labelCls} htmlFor="custom-price">Price each (RM)</label>
      <input
        id="custom-price"
        type="number"
        inputMode="decimal"
        min="0.01"
        step="0.10"
        value={priceText}
        onChange={(e) => { setPriceText(e.target.value); setErr(null); }}
        onKeyDown={(e) => { if (e.key === 'Enter') submit(); }}
        placeholder="0.00"
        className={`${inputCls} mb-3 font-mono text-lg`}
      />

      <label className={labelCls} htmlFor="custom-note">Note</label>
      <textarea
        id="custom-note"
        value={note}
        maxLength={200}
        onChange={(e) => setNote(e.target.value)}
        placeholder="e.g. less spicy, customer request"
        rows={2}
        className={`${inputCls} mb-4`}
      />

      <div className="flex items-center gap-3 mb-4 bg-[var(--cream-100)] rounded-xl p-2">
        <span className="text-xs uppercase tracking-widest text-[var(--ink-500)] font-semibold pl-2">
          Quantity
        </span>
        <button
          onClick={() => setQty(Math.max(1, qty - 1))}
          className="w-10 h-10 rounded-lg bg-white border border-[var(--ink-200)] text-lg font-bold"
          aria-label="Less"
        >
          −
        </button>
        <span className="flex-1 text-center text-2xl font-bold font-mono">{qty}</span>
        <button
          onClick={() => setQty(qty + 1)}
          className="w-10 h-10 rounded-lg bg-white border border-[var(--ink-200)] text-lg font-bold"
          aria-label="More"
        >
          +
        </button>
      </div>

      {err && (
        <p className="mb-3 px-3 py-2 rounded-xl bg-[var(--brand-50)] text-sm text-[var(--brand-700)] font-semibold">
          {err}
        </p>
      )}

      <div className="grid grid-cols-2 gap-2">
        <SecondaryBtn onClick={onCancel}>Cancel</SecondaryBtn>
        <PrimaryBtn onClick={submit} disabled={!ready}>
          Add {qty > 1 ? `${qty}× ` : ''}· RM {(priceOk ? price * qty : 0).toFixed(2)}
        </PrimaryBtn>
      </div>
    </ModalShell>
  );
}

function CartThumb({ src, station }: { src?: string; station: 'kitchen' | 'bar' | 'cashier' }) {
  if (src) {
    return (
      <img
        src={src}
        alt=""
        loading="lazy"
        className="w-10 h-10 rounded-lg object-cover shrink-0 border border-[var(--ink-100)]"
      />
    );
  }
  return (
    <div className="w-10 h-10 rounded-lg bg-white border border-[var(--ink-100)] flex items-center justify-center text-base shrink-0 opacity-60">
      {station === 'bar' ? '🫖' : '🥟'}
    </div>
  );
}

function StatusBadge({ status }: { status: string }) {
  if (status === 'served') return null;
  const map: Record<string, string> = {
    cooking: 'bg-[var(--gold-400)]/20 text-[var(--gold-600)]',
    pending: 'bg-[var(--ink-100)] text-[var(--ink-500)]',
  };
  const cls = map[status] ?? map.pending;
  return (
    <span className={`ml-2 text-[10px] px-1.5 py-0.5 rounded-full uppercase font-bold ${cls}`}>
      {status}
    </span>
  );
}

