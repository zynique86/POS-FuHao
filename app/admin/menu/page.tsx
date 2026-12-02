'use client';

// Menu management — redesigned. Category bands, item rows, modal editor.

import { useEffect, useMemo, useState } from 'react';
import { supabase } from '@/lib/supabase';
import { AdminPageHeader, PrimaryBtn, SecondaryBtn, ErrorBanner, EmptyState } from '@/components/ui';
import { stationForCategory, type ItemModifier, type MenuItem, type PrintStation } from '@/lib/types';
import {
  findCategory,
  loadCategories,
  sortByCategoryOrder,
  sortMenuItems,
  useMenuCategories,
  type MenuCategory,
} from '@/lib/categories';
import { ADMIN_MAIN } from '@/lib/admin-layout';
import { variantParent } from '@/lib/variants';
import { addonPrice, addonTag, modifierGroupName, portionSizes, sizePriceRange } from '@/lib/modifiers';

// Display metadata for the printer each category routes to.  Routing itself
// comes from the category list (Categories & printers); this is only for the
// admin badges/editor.
const STATION_META: Record<PrintStation, { label: string; emoji: string; bg: string; fg: string }> = {
  kitchen: { label: 'Back Kitchen', emoji: '👨‍🍳', bg: 'var(--brand-50)',      fg: 'var(--brand-700)' },
  cashier: { label: 'Front Kitchen', emoji: '🧾',   bg: 'var(--gold-400)/15',   fg: 'var(--gold-600)' },
  bar:     { label: 'Bar', emoji: '🫖',   bg: 'rgb(6 95 70 / 0.15)',  fg: 'var(--jade-600)' },
};

// One portion-size row in the editor.  Price stays text while typing.
type SizeDraft = { label: string; label_zh: string; price: string };

// Starting point for "1 / 2 / 3 people" dishes; the admin fills the prices.
const PEOPLE_PRESET: SizeDraft[] = [
  { label: '1 person', label_zh: '1人份', price: '' },
  { label: '2 people', label_zh: '2人份', price: '' },
  { label: '3 people', label_zh: '3人份', price: '' },
];

type Draft = {
  id?: number;
  name_en: string;
  name_zh: string;
  price: string;
  price_cold: string;   // drinks only — leave blank for a single-price item
  share_discount: string; // RM off per pax for a shared plate; blank/0 = no sharing
  image_url: string;
  options_available: ItemModifier[];
  portion_sizes: SizeDraft[]; // empty = one price, no size choice
  sold_by_piece: boolean; // POS counter picks pieces; add-ons once per bowl
  skip_kitchen_print: boolean; // sold and billed, but no station ticket / KDS
  variant_of: string; // id of the card this item shows inside on the POS; '' = own card
  category: string;
  is_available: boolean;
  temporarily_disabled: boolean;
  station: PrintStation;
};
const EMPTY: Draft = {
  name_en: '',
  name_zh: '',
  price: '',
  price_cold: '',
  share_discount: '',
  image_url: '',
  options_available: [],
  portion_sizes: [],
  sold_by_piece: false,
  skip_kitchen_print: false,
  variant_of: '',
  category: 'Dim Sum',
  is_available: true,
  temporarily_disabled: false,
  station: 'cashier',
};

export default function AdminMenuPage() {
  const [items, setItems] = useState<MenuItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [showCategories, setShowCategories] = useState(false);
  const categories = useMenuCategories();
  // True once migrations/share_plate.sql has added menu_items.share_discount.
  const hasShareColumn = items.some((i) => 'share_discount' in i);
  // True once migrations/menu_item_order.sql has added menu_items.position.
  const hasPositionColumn = items.some((i) => 'position' in i);
  // True once migrations/portion_sizes.sql has added menu_items.portion_sizes.
  const hasSizesColumn = items.some((i) => 'portion_sizes' in i);
  // True once migrations/sold_by_piece.sql has added menu_items.sold_by_piece.
  const hasPieceColumn = items.some((i) => 'sold_by_piece' in i);
  // True once migrations/skip_kitchen_print.sql has added menu_items.skip_kitchen_print.
  const hasSkipPrintColumn = items.some((i) => 'skip_kitchen_print' in i);
  // True once migrations/menu_variants.sql has added menu_items.variant_of.
  const hasVariantColumn = items.some((i) => 'variant_of' in i);
  // Reorder mode: the category being reordered and its items, top to bottom.
  const [reorder, setReorder] = useState<{ category: string; list: MenuItem[] } | null>(null);
  const [savingOrder, setSavingOrder] = useState(false);

  async function uploadImageFile(file: File): Promise<string> {
    const ext = (file.name.split('.').pop() ?? 'jpg').toLowerCase();
    // Prefix with timestamp so filenames don't collide.
    const path = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
    const { error } = await supabase.storage
      .from('menu-photos')
      .upload(path, file, { cacheControl: '3600', upsert: false });
    if (error) throw error;
    const { data } = supabase.storage.from('menu-photos').getPublicUrl(path);
    return data.publicUrl;
  }

  async function pickImage(file: File | null) {
    if (!draft || !file) return;
    if (!file.type.startsWith('image/')) {
      setErr('Please pick an image file');
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      setErr('Image is too big (5 MB max)');
      return;
    }
    setUploading(true);
    setErr(null);
    try {
      const url = await uploadImageFile(file);
      setDraft({ ...draft, image_url: url });
    } catch (e: unknown) {
      setErr(e instanceof Error ? e.message : 'Upload failed');
    } finally {
      setUploading(false);
    }
  }
  const [err, setErr] = useState<string | null>(null);

  async function load() {
    const { data, error } = await supabase
      .from('menu_items')
      .select('*')
      .order('category')
      .order('id');
    if (error) setErr(error.message);
    else setItems((data ?? []) as MenuItem[]);
    setLoading(false);
  }
  useEffect(() => { load(); }, []);

  const grouped = useMemo(() => {
    const m = new Map<string, MenuItem[]>();
    for (const i of sortMenuItems(items)) {
      if (i.archived_at) continue; // listed separately under "Archived"
      const c = i.category || 'Other';
      if (!m.has(c)) m.set(c, []);
      m.get(c)!.push(i);
    }
    // Sort in the admin-defined category order, with any unrecognised
    // categories appended at the end alphabetically.
    return sortByCategoryOrder([...m.entries()], categories);
  }, [items, categories]);

  const archived = useMemo(
    () => items.filter((i) => i.archived_at).sort((a, b) => a.name_en.localeCompare(b.name_en)),
    [items]
  );
  const [showArchived, setShowArchived] = useState(false);

  function startAdd() {
    setDraft({ ...EMPTY, category: categories[0]?.name ?? EMPTY.category });
    setErr(null);
  }
  function startEdit(item: MenuItem) {
    setDraft({
      id: item.id,
      name_en: item.name_en,
      name_zh: item.name_zh ?? '',
      price: String(item.price),
      price_cold: item.price_cold != null ? String(item.price_cold) : '',
      share_discount: Number(item.share_discount) > 0 ? Number(item.share_discount).toFixed(2) : '',
      image_url: item.image_url ?? '',
      options_available: Array.isArray(item.options_available) ? item.options_available : [],
      portion_sizes: portionSizes(item).map((sz) => ({ label: sz.label, label_zh: sz.label_zh, price: sz.price.toFixed(2) })),
      sold_by_piece: item.sold_by_piece === true,
      skip_kitchen_print: item.skip_kitchen_print === true,
      variant_of: item.variant_of != null ? String(item.variant_of) : '',
      category: item.category || 'Other',
      is_available: item.is_available !== false,
      temporarily_disabled: item.temporarily_disabled === true,
      station: item.station ?? 'kitchen',
    });
    setErr(null);
  }

  async function save() {
    if (!draft) return;
    if (!draft.name_en.trim()) return setErr('English name is required');
    // Portion sizes: every row needs a name and a price above 0, names must
    // be different, and sizes can't be mixed with hot/cold or shared plate
    // (the size price already says what the plate costs).
    const sizeRows = draft.portion_sizes.filter((r) => r.label.trim() || r.label_zh.trim() || r.price.trim());
    const sizes: { label: string; label_zh: string; price: number }[] = [];
    for (const r of sizeRows) {
      // Commas separate options on saved orders and tickets.
      const label = r.label.replace(/,/g, ' ').trim();
      if (!label) return setErr('Every portion size needs an English name (e.g. 2 people)');
      const p = parsePriceInput(r.price);
      if (p === undefined || Number.isNaN(p) || p <= 0) {
        return setErr(`Price for size "${label}" must be a number above 0 (e.g. 13.00)`);
      }
      if (sizes.some((x) => x.label.toLowerCase() === label.toLowerCase())) {
        return setErr(`Size "${label}" is listed twice`);
      }
      sizes.push({ label, label_zh: r.label_zh.replace(/,/g, ' ').trim(), price: p });
    }
    if (sizes.length > 0 && draft.price_cold.trim()) {
      return setErr('An item with portion sizes can\'t also have a cold price. Clear one of them.');
    }
    if (sizes.length > 0 && Number(draft.share_discount) > 0) {
      return setErr('An item with portion sizes can\'t also be a shared plate. Clear the shared-plate discount.');
    }
    if (draft.sold_by_piece && sizes.length > 0) {
      return setErr('An item sold by the piece can\'t also have portion sizes. Clear one of them.');
    }
    if (draft.sold_by_piece && Number(draft.share_discount) > 0) {
      return setErr('An item sold by the piece can\'t also be a shared plate. Clear the shared-plate discount.');
    }
    // "Show inside": one level only, same category, never itself.
    const variantOf = draft.variant_of ? Number(draft.variant_of) : null;
    if (variantOf != null) {
      const parent = items.find((i) => i.id === variantOf);
      if (!parent || parent.archived_at) return setErr('The card picked in "Show inside" no longer exists. Pick another or choose "Own card".');
      if (variantOf === draft.id) return setErr('An item can\'t be shown inside itself.');
      if (parent.variant_of != null) return setErr(`"${parent.name_en}" is itself shown inside another card. Pick its main card instead.`);
      if ((parent.category || 'Other').trim().toLowerCase() !== (draft.category.trim() || 'Other').toLowerCase()) {
        return setErr(`"${parent.name_en}" is in another category. Types must be in the same category as their card.`);
      }
      if (draft.id && items.some((i) => !i.archived_at && i.variant_of === draft.id)) {
        return setErr('Other items are shown inside this one, so it can\'t go inside another card.');
      }
    }
    // With sizes, the item's base price follows the first size so lists and
    // reports that show one price stay sensible.
    const priceNum = sizes.length > 0 ? sizes[0].price : Number(draft.price);
    if (!Number.isFinite(priceNum) || priceNum < 0) return setErr('Price must be a non-negative number');
    const coldTrim = draft.price_cold.trim();
    const coldNum = coldTrim ? Number(coldTrim) : null;
    if (coldNum !== null && (!Number.isFinite(coldNum) || coldNum < 0)) {
      return setErr('Cold price must be a non-negative number (or blank)');
    }
    const shareTrim = draft.share_discount.trim();
    const shareNum = shareTrim ? Number(shareTrim) : 0;
    if (!Number.isFinite(shareNum) || shareNum < 0) {
      return setErr('Shared-plate discount must be a number of 0 or more (or blank)');
    }
    if (shareNum > 0 && shareNum >= priceNum) {
      return setErr('Shared-plate discount must be less than the price');
    }
    // Every add-on price must be a valid amount; store it rounded to sen and
    // drop it when free so the menu row stays tidy.
    const badMod = draft.options_available.find((m) => Number.isNaN(m.price as number) || Number(m.price) < 0);
    if (badMod) return setErr(`Add-on price for "${badMod.label}" must be a number of 0 or more`);
    const mods = draft.options_available.map((m) => {
      const p = addonPrice(m);
      const group = modifierGroupName(m);
      const base = { label: m.label, label_zh: m.label_zh, ...(group ? { group } : {}) };
      return p > 0 ? { ...base, price: p } : base;
    });
    setSaving(true);
    setErr(null);
    const payload = {
      name_en: draft.name_en.trim(),
      name_zh: draft.name_zh.trim() || null,
      price: priceNum,
      price_cold: coldNum,
      // Only sent once migrations/share_plate.sql has added the column, so
      // saving still works on a database that hasn't been updated yet.
      ...(hasShareColumn ? { share_discount: Math.round(shareNum * 100) / 100 } : {}),
      // Only sent once migrations/portion_sizes.sql has added the column.
      ...(hasSizesColumn ? { portion_sizes: sizes } : {}),
      // Only sent once migrations/sold_by_piece.sql has added the column.
      ...(hasPieceColumn ? { sold_by_piece: draft.sold_by_piece } : {}),
      // Only sent once migrations/skip_kitchen_print.sql has added the column.
      ...(hasSkipPrintColumn ? { skip_kitchen_print: draft.skip_kitchen_print } : {}),
      // Only sent once migrations/menu_variants.sql has added the column.
      ...(hasVariantColumn ? { variant_of: variantOf } : {}),
      image_url: draft.image_url.trim() || null,
      options_available: mods,
      category: draft.category.trim() || 'Other',
      is_available: draft.is_available,
      temporarily_disabled: draft.temporarily_disabled,
      // Station is DERIVED from the category so it always matches the printer
      // the item routes to (Noodles → kitchen, Drinks → bar, else → cashier).
      station: stationForCategory(draft.category.trim() || 'Other'),
      // New items, and items moved to another category, go to the end of
      // their category.  Only sent once migrations/menu_item_order.sql has run.
      ...(hasPositionColumn &&
      (!draft.id ||
        items.find((i) => i.id === draft.id)?.category.trim().toLowerCase() !==
          (draft.category.trim() || 'Other').toLowerCase())
        ? { position: endPosition(draft.category.trim() || 'Other', draft.id) }
        : {}),
    };
    const { error } = draft.id
      ? await supabase.from('menu_items').update(payload).eq('id', draft.id)
      : await supabase.from('menu_items').insert(payload);
    setSaving(false);
    if (error) return setErr(error.message);
    setDraft(null);
    load();
  }

  // Position for an item put at the end of a category.
  function endPosition(category: string, exceptId?: number) {
    const k = category.trim().toLowerCase();
    return (
      items
        .filter((i) => i.id !== exceptId && (i.category || 'Other').trim().toLowerCase() === k)
        .reduce((m, i) => Math.max(m, Number(i.position) || 0), 0) + 10
    );
  }

  function moveInReorder(idx: number, dir: -1 | 1) {
    if (!reorder) return;
    const j = idx + dir;
    if (j < 0 || j >= reorder.list.length) return;
    const next = [...reorder.list];
    [next[idx], next[j]] = [next[j], next[idx]];
    setReorder({ ...reorder, list: next });
  }

  async function saveOrder() {
    if (!reorder) return;
    setSavingOrder(true);
    setErr(null);
    const { error } = await supabase.rpc('reorder_menu_items', {
      p_ids: reorder.list.map((i) => i.id),
    });
    setSavingOrder(false);
    if (error) return setErr(`Could not save the order: ${error.message}`);
    setReorder(null);
    load();
  }

  async function toggleTempOff(item: MenuItem) {
    // Toggling the "sold out today" flag, not the permanent availability.
    await supabase
      .from('menu_items')
      .update({ temporarily_disabled: !item.temporarily_disabled })
      .eq('id', item.id);
    load();
  }
  // Archive instead of delete: the item disappears from the POS, Restock and
  // this list, but every old order, report and ranking keeps it.  The
  // database refuses to delete an item that was ever sold or restocked.
  async function archive(item: MenuItem) {
    if (!confirm(`Archive "${item.name_en}"? It disappears from the POS. Past sales and reports keep it, and you can restore it any time.`)) return;
    const { data: sess } = await supabase.auth.getSession();
    const { error } = await supabase
      .from('menu_items')
      .update({
        archived_at: new Date().toISOString(),
        archived_by: sess?.session?.user?.email ?? null,
        is_available: false,
      })
      .eq('id', item.id);
    if (error) return alert('Archive failed: ' + error.message);
    load();
  }
  async function restore(item: MenuItem) {
    const { error } = await supabase
      .from('menu_items')
      .update({ archived_at: null, archived_by: null })
      .eq('id', item.id);
    if (error) return alert('Restore failed: ' + error.message);
    alert(`"${item.name_en}" is back in the list as Hidden. Tap Edit and tick Available to sell it again.`);
    load();
  }

  return (
    <main className={ADMIN_MAIN}>
      <AdminPageHeader
        title="Menu"
        right={
          <div className="flex gap-2">
          <button
            onClick={() => setShowCategories(true)}
            className="font-bold px-5 py-3 rounded-2xl bg-[var(--cream-100)] hover:bg-[var(--cream-200)] text-[var(--ink-800)] border border-[var(--ink-200)] transition"
          >
            🗂️ Categories &amp; printers
          </button>
          <button
            onClick={startAdd}
            className="text-white font-bold px-5 py-3 rounded-2xl transition"
            style={{
              background: 'linear-gradient(135deg, var(--brand-600), var(--brand-800))',
              boxShadow: 'var(--shadow-brand)',
            }}
          >
            + Add item
          </button>
          </div>
        }
      />

      {err && !draft && <ErrorBanner>{err}</ErrorBanner>}

      {loading ? (
        <p className="text-[var(--ink-500)]">Loading menu…</p>
      ) : grouped.length === 0 ? (
        <EmptyState emoji="🥟" title="No menu items yet" sub='Tap "Add item" to create the first one.' />
      ) : (
        <div className="space-y-6">
          {grouped.map(([category, list]) => (
            <section
              key={category}
              className="bg-white rounded-3xl border border-[var(--ink-200)] overflow-hidden"
              style={{ boxShadow: 'var(--shadow-sm)' }}
            >
              <div
                className="px-5 py-3 flex items-baseline justify-between"
                style={{
                  background: 'linear-gradient(90deg, var(--cream-100), var(--cream-50))',
                  borderBottom: '1px solid var(--ink-100)',
                }}
              >
                <h2 className="text-sm font-bold text-[var(--ink-800)] uppercase tracking-widest flex items-center gap-2">
                  {(() => {
                    const meta = findCategory(categories, category);
                    return meta ? (
                      <>
                        {meta.emoji && <span className="text-lg">{meta.emoji}</span>}
                        <span>{meta.name}</span>
                        {meta.name_zh && (
                          <span className="text-[var(--ink-500)] font-normal normal-case tracking-normal">
                            · {meta.name_zh}
                          </span>
                        )}
                      </>
                    ) : (
                      <span>{category}</span>
                    );
                  })()}
                </h2>
                {reorder?.category === category ? (
                  <div className="flex gap-2">
                    <button
                      onClick={() => setReorder(null)}
                      disabled={savingOrder}
                      className="text-xs px-4 py-2 rounded-lg bg-white border border-[var(--ink-200)] text-[var(--ink-800)] font-bold disabled:opacity-40"
                    >
                      Cancel
                    </button>
                    <button
                      onClick={saveOrder}
                      disabled={savingOrder}
                      className="text-xs px-4 py-2 rounded-lg text-white font-bold disabled:opacity-40"
                      style={{ background: 'linear-gradient(135deg, var(--brand-600), var(--brand-800))' }}
                    >
                      {savingOrder ? 'Saving…' : 'Save order'}
                    </button>
                  </div>
                ) : (
                  <div className="flex items-center gap-3">
                    <span className="text-xs text-[var(--ink-400)] font-mono">{list.length}</span>
                    {list.length > 1 && (
                      <button
                        onClick={() => {
                          setErr(null);
                          setReorder({ category, list });
                        }}
                        disabled={!hasPositionColumn || reorder !== null}
                        title={hasPositionColumn ? 'Change the order items show on the POS' : 'Needs the menu order database update first'}
                        className="text-xs px-3 py-2 rounded-lg bg-white border border-[var(--ink-200)] hover:bg-[var(--cream-100)] text-[var(--ink-800)] font-bold disabled:opacity-40"
                      >
                        ↕ Reorder
                      </button>
                    )}
                  </div>
                )}
              </div>
              {reorder?.category === category ? (
                <ul className="divide-y divide-[var(--ink-100)]">
                  {reorder.list.map((item, idx) => (
                    <li key={item.id} className="flex items-center gap-3 px-5 py-3 bg-[var(--cream-50)]">
                      <span className="w-6 text-right font-mono text-sm text-[var(--ink-400)]">{idx + 1}</span>
                      <div className="flex-1 min-w-0">
                        <div className="font-bold text-[var(--ink-900)] truncate">{item.name_en}</div>
                        {item.name_zh && <div className="text-sm text-[var(--ink-500)] truncate">{item.name_zh}</div>}
                      </div>
                      <button
                        onClick={() => moveInReorder(idx, -1)}
                        disabled={idx === 0 || savingOrder}
                        aria-label={`Move ${item.name_en} up`}
                        className="w-12 h-12 rounded-xl bg-white border border-[var(--ink-200)] text-lg font-bold text-[var(--ink-800)] active:bg-[var(--cream-200)] disabled:opacity-25"
                      >
                        ▲
                      </button>
                      <button
                        onClick={() => moveInReorder(idx, 1)}
                        disabled={idx === reorder.list.length - 1 || savingOrder}
                        aria-label={`Move ${item.name_en} down`}
                        className="w-12 h-12 rounded-xl bg-white border border-[var(--ink-200)] text-lg font-bold text-[var(--ink-800)] active:bg-[var(--cream-200)] disabled:opacity-25"
                      >
                        ▼
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
              <ul className="divide-y divide-[var(--ink-100)]">
                {list.map((item) => (
                  <li
                    key={item.id}
                    className={`flex flex-wrap items-center gap-3 px-5 py-4 ${
                      !item.is_available
                        ? 'bg-[var(--ink-100)]/50 opacity-60'
                        : item.temporarily_disabled
                        ? 'bg-[var(--gold-300)]/15'
                        : ''
                    }`}
                  >
                    {item.image_url ? (
                      <img
                        src={item.image_url}
                        alt=""
                        className="w-12 h-12 rounded-xl object-cover border border-[var(--ink-100)]"
                      />
                    ) : (
                      <div className="w-12 h-12 rounded-xl bg-[var(--cream-100)] border border-[var(--ink-100)] flex items-center justify-center text-lg opacity-40">
                        {STATION_META[stationForCategory(item.category)].emoji}
                      </div>
                    )}
                    <div className="flex-1 min-w-[200px]">
                      <div className="font-bold text-[var(--ink-900)]">{item.name_en}</div>
                      {item.name_zh && (
                        <div className="text-sm text-[var(--ink-500)]">{item.name_zh}</div>
                      )}
                      {(() => {
                        const parent = variantParent(item, items);
                        if (parent) {
                          return (
                            <span className="inline-block mt-1 text-[11px] font-semibold px-2 py-0.5 rounded-full bg-[var(--cream-100)] text-[var(--ink-600)] border border-[var(--ink-200)]">
                              Shown inside {parent.name_en}
                            </span>
                          );
                        }
                        const kids = items.filter((i) => !i.archived_at && variantParent(i, items)?.id === item.id);
                        if (kids.length === 0) return null;
                        return (
                          <span className="inline-block mt-1 text-[11px] font-semibold px-2 py-0.5 rounded-full bg-[var(--cream-100)] text-[var(--brand-700)] border border-[var(--ink-200)]">
                            Card with {kids.length + 1} types: {[item, ...kids].map((k) => k.name_en).join(', ')}
                          </span>
                        );
                      })()}
                    </div>
                    {(() => {
                      if (item.skip_kitchen_print) {
                        return (
                          <div
                            className="text-[10px] px-2 py-1 rounded-lg font-bold uppercase tracking-widest bg-[var(--ink-100)] text-[var(--ink-500)]"
                            title="Sold and billed, but not printed on any kitchen or bar ticket"
                          >
                            🚫 No ticket
                          </div>
                        );
                      }
                      const meta = STATION_META[stationForCategory(item.category)];
                      return (
                        <div
                          className="text-[10px] px-2 py-1 rounded-lg font-bold uppercase tracking-widest"
                          style={{ background: meta.bg, color: meta.fg }}
                        >
                          {meta.emoji} {meta.label}
                        </div>
                      );
                    })()}
                    <div className="font-mono text-[var(--brand-700)] font-semibold w-24 text-right">
                      {(() => {
                        const range = sizePriceRange(item);
                        if (!range) return `RM ${Number(item.price).toFixed(2)}`;
                        return (
                          <>
                            RM {range.min.toFixed(2)}
                            {range.max > range.min && <span className="block text-xs">to {range.max.toFixed(2)}</span>}
                            <span className="block text-[10px] font-sans text-[var(--ink-400)] uppercase tracking-widest">
                              {portionSizes(item).length} sizes
                            </span>
                          </>
                        );
                      })()}
                    </div>
                    <button
                      onClick={() => toggleTempOff(item)}
                      title="Toggle sold-out-today"
                      className={`text-[10px] px-3 py-1.5 rounded-lg font-bold uppercase tracking-widest ${
                        !item.is_available
                          ? 'bg-[var(--ink-200)] text-[var(--ink-500)]'
                          : item.temporarily_disabled
                          ? 'bg-[var(--gold-400)] text-[var(--ink-900)]'
                          : 'bg-[var(--jade-100)] text-[var(--jade-600)]'
                      }`}
                    >
                      {!item.is_available
                        ? 'Hidden'
                        : item.temporarily_disabled
                        ? 'Sold out'
                        : 'Selling'}
                    </button>
                    <button
                      onClick={() => startEdit(item)}
                      className="text-xs px-3 py-2 rounded-lg bg-[var(--cream-100)] hover:bg-[var(--cream-200)] text-[var(--ink-800)] font-bold"
                    >
                      Edit
                    </button>
                    <button
                      onClick={() => archive(item)}
                      title="Hide for good but keep its sales history"
                      className="text-xs px-3 py-2 rounded-lg bg-[var(--brand-50)] hover:bg-[var(--brand-100)] text-[var(--brand-700)] font-bold"
                    >
                      Archive
                    </button>
                  </li>
                ))}
              </ul>
              )}
            </section>
          ))}
        </div>
      )}

      {!loading && archived.length > 0 && (
        <section className="mt-6 bg-white rounded-3xl border border-[var(--ink-200)] overflow-hidden" style={{ boxShadow: 'var(--shadow-sm)' }}>
          <button
            onClick={() => setShowArchived((v) => !v)}
            className="w-full flex items-center justify-between px-5 py-4 text-left"
          >
            <span className="font-bold text-[var(--ink-800)]">🗄️ Archived items</span>
            <span className="text-xs text-[var(--ink-500)] font-semibold">
              {archived.length} · {showArchived ? 'Hide' : 'Show'}
            </span>
          </button>
          {showArchived && (
            <ul className="divide-y divide-[var(--ink-100)] border-t border-[var(--ink-100)]">
              {archived.map((item) => (
                <li key={item.id} className="flex flex-wrap items-center gap-3 px-5 py-3 opacity-80">
                  <div className="flex-1 min-w-[180px]">
                    <div className="font-semibold text-[var(--ink-800)]">{item.name_en}</div>
                    <div className="text-xs text-[var(--ink-500)]">
                      {item.category} · archived {item.archived_at ? new Date(item.archived_at).toLocaleDateString('en-MY') : ''}
                      {item.archived_by ? ` by ${item.archived_by.split('@')[0]}` : ''}
                    </div>
                  </div>
                  <div className="font-mono text-sm text-[var(--ink-600)]">RM {Number(item.price).toFixed(2)}</div>
                  <button
                    onClick={() => restore(item)}
                    className="text-xs px-3 py-2 rounded-lg bg-[var(--cream-100)] hover:bg-[var(--cream-200)] text-[var(--ink-800)] font-bold"
                  >
                    Restore
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {showCategories && (
        <CategoryManager
          categories={categories}
          items={items}
          onClose={() => setShowCategories(false)}
          onChanged={async () => {
            await loadCategories(true);
            await load();
          }}
        />
      )}

      {draft && (
        <div
          className="fixed inset-0 bg-[var(--ink-900)]/50 backdrop-blur-sm flex items-center justify-center p-4 z-50"
          onClick={() => !saving && setDraft(null)}
        >
          <div
            className="bg-white rounded-3xl max-w-md w-full flex flex-col max-h-[95vh] animate-rise overflow-hidden"
            onClick={(e) => e.stopPropagation()}
            style={{ boxShadow: 'var(--shadow-lg)' }}
          >
            {/* Sticky header */}
            <div className="shrink-0 px-6 pt-6 pb-3 border-b border-[var(--ink-100)]">
              <h2 className="text-xl font-bold text-[var(--ink-900)]">
                {draft.id ? 'Edit item' : 'Add item'}
              </h2>
            </div>

            {/* Scrollable body */}
            <div className="flex-1 overflow-y-auto overflow-x-hidden min-w-0 px-6 py-4">

            {/* Image uploader */}
            <div className="mb-4">
              <span className="block text-xs uppercase tracking-widest text-[var(--ink-500)] mb-1.5 font-semibold">
                Photo
              </span>
              <div className="flex items-center gap-3">
                {draft.image_url ? (
                  <div className="relative w-24 h-24 rounded-2xl overflow-hidden border border-[var(--ink-200)] shrink-0">
                    <img
                      src={draft.image_url}
                      alt=""
                      className="w-full h-full object-cover"
                    />
                    {uploading && (
                      <div className="absolute inset-0 bg-white/70 flex items-center justify-center text-xs">
                        Uploading…
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="w-24 h-24 rounded-2xl bg-[var(--cream-100)] border-2 border-dashed border-[var(--ink-200)] flex items-center justify-center text-3xl opacity-40 shrink-0">
                    📷
                  </div>
                )}
                <div className="flex-1 min-w-0 space-y-2">
                  <label
                    className={`inline-block cursor-pointer px-4 py-2 rounded-xl font-bold text-sm transition ${
                      uploading
                        ? 'bg-[var(--ink-200)] text-[var(--ink-500)]'
                        : 'bg-[var(--brand-600)] hover:bg-[var(--brand-700)] text-white'
                    }`}
                  >
                    {uploading ? 'Uploading…' : draft.image_url ? 'Change photo' : 'Upload photo'}
                    <input
                      type="file"
                      accept="image/*"
                      className="hidden"
                      disabled={uploading}
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        pickImage(f ?? null);
                        e.target.value = '';
                      }}
                    />
                  </label>
                  {draft.image_url && !uploading && (
                    <button
                      type="button"
                      onClick={() => setDraft({ ...draft, image_url: '' })}
                      className="block text-xs text-[var(--ink-500)] hover:text-[var(--brand-600)] font-semibold"
                    >
                      Remove photo
                    </button>
                  )}
                  <p className="text-[10px] text-[var(--ink-400)]">
                    JPG, PNG, WebP or GIF. 5 MB max.
                  </p>
                </div>
              </div>
            </div>

            <Field label="English name">
              <input
                autoFocus
                value={draft.name_en}
                onChange={(e) => setDraft({ ...draft, name_en: e.target.value })}
                className="w-full px-4 py-3 border border-[var(--ink-200)] rounded-xl focus:border-[var(--brand-500)] focus:outline-none focus:ring-4 focus:ring-[var(--brand-100)]"
              />
            </Field>

            <Field label="Chinese name">
              <input
                value={draft.name_zh}
                onChange={(e) => setDraft({ ...draft, name_zh: e.target.value })}
                className="w-full px-4 py-3 border border-[var(--ink-200)] rounded-xl focus:border-[var(--brand-500)] focus:outline-none focus:ring-4 focus:ring-[var(--brand-100)]"
              />
            </Field>

            <div className="grid grid-cols-2 gap-3">
              <Field label="Price (RM)">
                <input
                  type="number"
                  step="0.10"
                  value={draft.portion_sizes.length > 0 ? '' : draft.price}
                  onChange={(e) => setDraft({ ...draft, price: e.target.value })}
                  disabled={draft.portion_sizes.length > 0}
                  placeholder={draft.portion_sizes.length > 0 ? 'Set by sizes' : undefined}
                  className="w-full px-4 py-3 border border-[var(--ink-200)] rounded-xl font-mono focus:border-[var(--brand-500)] focus:outline-none focus:ring-4 focus:ring-[var(--brand-100)] disabled:bg-[var(--ink-100)]"
                />
              </Field>
              <Field label="Cold price (drinks)">
                <input
                  type="number"
                  step="0.10"
                  value={draft.price_cold}
                  onChange={(e) => setDraft({ ...draft, price_cold: e.target.value })}
                  placeholder="—"
                  className="w-full px-4 py-3 border border-[var(--ink-200)] rounded-xl font-mono focus:border-[var(--brand-500)] focus:outline-none focus:ring-4 focus:ring-[var(--brand-100)]"
                />
              </Field>
            </div>

            <PortionSizesEditor
              rows={draft.portion_sizes}
              enabled={hasSizesColumn}
              onChange={(rows) => setDraft({ ...draft, portion_sizes: rows })}
            />

            <label className={`flex items-start gap-3 p-3 rounded-xl border border-[var(--ink-200)] ${hasPieceColumn ? 'cursor-pointer' : 'opacity-60'}`}>
              <input
                type="checkbox"
                checked={draft.sold_by_piece}
                disabled={!hasPieceColumn}
                onChange={(e) => setDraft({ ...draft, sold_by_piece: e.target.checked })}
                className="mt-1 w-5 h-5"
              />
              <span>
                <span className="block font-semibold text-sm text-[var(--ink-800)]">Sold by the piece</span>
                <span className="block text-xs text-[var(--ink-400)]">
                  {hasPieceColumn
                    ? `On the POS the counter picks pieces for one bowl, and add-ons are charged once. E.g. 4 pcs × RM ${(Number(draft.price) || 0).toFixed(2)} + RM 1.00 add-on = RM ${((Number(draft.price) || 0) * 4 + 1).toFixed(2)}.`
                    : 'Needs the sold_by_piece database update before it can be used.'}
                </span>
              </span>
            </label>

            <label className={`flex items-start gap-3 p-3 rounded-xl border border-[var(--ink-200)] ${hasSkipPrintColumn ? 'cursor-pointer' : 'opacity-60'}`}>
              <input
                type="checkbox"
                checked={draft.skip_kitchen_print}
                disabled={!hasSkipPrintColumn}
                onChange={(e) => setDraft({ ...draft, skip_kitchen_print: e.target.checked })}
                className="mt-1 w-5 h-5"
              />
              <span>
                <span className="block font-semibold text-sm text-[var(--ink-800)]">No kitchen ticket</span>
                <span className="block text-xs text-[var(--ink-400)]">
                  {hasSkipPrintColumn
                    ? 'Still added to the order, bill and receipt, but not printed on any kitchen or bar ticket and not shown on the kitchen screens.'
                    : 'Needs the skip_kitchen_print database update before it can be used.'}
                </span>
              </span>
            </label>

            <Field label="Shared plate: discount per pax (RM)">
              <input
                type="number"
                step="0.10"
                min="0"
                value={draft.share_discount}
                onChange={(e) => setDraft({ ...draft, share_discount: e.target.value })}
                placeholder="Blank = can't share"
                disabled={!hasShareColumn}
                className="w-full px-4 py-3 border border-[var(--ink-200)] rounded-xl font-mono focus:border-[var(--brand-500)] focus:outline-none focus:ring-4 focus:ring-[var(--brand-100)] disabled:bg-[var(--ink-100)]"
              />
              <span className="text-xs text-[var(--ink-400)]">
                {hasShareColumn
                  ? (() => {
                      const p = Number(draft.price) || 0;
                      const d = Number(draft.share_discount) || 0;
                      return d > 0
                        ? `One plate for 2 pax = RM ${(p - d).toFixed(2)} × 2 = RM ${((p - d) * 2).toFixed(2)}. Separate plates stay RM ${p.toFixed(2)} each.`
                        : 'Lets staff order one plate cooked for several people, each pax paying less. Noodles start at 0.50.';
                    })()
                  : 'Needs the share_plate database update before it can be used.'}
              </span>
            </Field>

            <Field label="Category">
              <select
                value={draft.category}
                onChange={(e) => setDraft({ ...draft, category: e.target.value })}
                className="w-full px-4 py-3 border border-[var(--ink-200)] rounded-xl bg-white focus:border-[var(--brand-500)] focus:outline-none focus:ring-4 focus:ring-[var(--brand-100)]"
              >
                {categories.map((c) => (
                  <option key={c.key} value={c.name}>
                    {c.emoji ? `${c.emoji}  ` : ''}{c.name}{c.name_zh ? ` · ${c.name_zh}` : ''}
                  </option>
                ))}
                {/* Keep an item's current category selectable even if it
                    isn't in the list (e.g. typed in before categories
                    were editable). */}
                {draft.category && !findCategory(categories, draft.category) && (
                  <option value={draft.category}>{draft.category}</option>
                )}
              </select>
            </Field>

            <Field label="Show inside (one card on the POS)">
              {(() => {
                const cat = (draft.category.trim() || 'Other').toLowerCase();
                const hasKids = !!draft.id && items.some((i) => !i.archived_at && i.variant_of === draft.id);
                const choices = sortMenuItems(items).filter(
                  (i) =>
                    !i.archived_at &&
                    i.id !== draft.id &&
                    i.variant_of == null &&
                    (i.category || 'Other').trim().toLowerCase() === cat
                );
                const current = draft.variant_of ? Number(draft.variant_of) : null;
                const currentMissing = current != null && !choices.some((c) => c.id === current);
                return (
                  <>
                    <select
                      value={draft.variant_of}
                      disabled={!hasVariantColumn || hasKids}
                      onChange={(e) => setDraft({ ...draft, variant_of: e.target.value })}
                      className="w-full px-4 py-3 border border-[var(--ink-200)] rounded-xl bg-white focus:border-[var(--brand-500)] focus:outline-none focus:ring-4 focus:ring-[var(--brand-100)] disabled:bg-[var(--ink-100)]"
                    >
                      <option value="">Own card (not inside another item)</option>
                      {choices.map((c) => (
                        <option key={c.id} value={String(c.id)}>
                          Inside {c.name_en}{c.name_zh ? ` · ${c.name_zh}` : ''}
                        </option>
                      ))}
                      {currentMissing && (
                        <option value={draft.variant_of}>
                          Inside {items.find((i) => i.id === current)?.name_en ?? `item #${current}`} (other category)
                        </option>
                      )}
                    </select>
                    <span className="text-xs text-[var(--ink-400)]">
                      {!hasVariantColumn
                        ? 'Needs the menu_variants database update before it can be used.'
                        : hasKids
                        ? 'Other items are shown inside this card, so it stays its own card.'
                        : 'E.g. set Kopi O to "Inside Kopi": the POS shows one Kopi card, and staff pick Kopi / Kopi O / Kopi C at the top of the popup. Tickets and reports still show the real name and price.'}
                    </span>
                  </>
                );
              })()}
            </Field>

            <Field label="Prints at (set by category)">
              {(() => {
                const meta = STATION_META[stationForCategory(draft.category)];
                return (
                  <div
                    className="flex items-center gap-2 py-3 px-4 rounded-xl font-bold text-sm"
                    style={{ background: meta.bg, color: meta.fg }}
                  >
                    <span>{meta.emoji}</span>
                    <span>{meta.label}</span>
                    <span className="ml-auto text-xs font-normal opacity-70">auto</span>
                  </div>
                );
              })()}
              <span className="text-xs text-[var(--ink-400)]">
                Each category has its own printer. To change it, use
                &ldquo;Categories &amp; printers&rdquo; at the top of this page.
              </span>
            </Field>

            {/* Per-item modifiers */}
            <div className="mb-4 min-w-0">
              <span className="block text-xs uppercase tracking-widest text-[var(--ink-500)] mb-2 font-semibold">
                Modifiers for this item
              </span>

              {/* Current list — one row each, with its add-on price.  The
                  price is added to the item's price when the waiter picks
                  it (0 or blank = free). */}
              {draft.options_available.length > 0 ? (
                <ul className="space-y-2 mb-3 min-w-0">
                  {draft.options_available.map((mod, idx) => (
                    <li
                      key={`${mod.label}-${idx}`}
                      className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-2 px-3 py-2 rounded-xl bg-[var(--cream-100)] border border-[var(--ink-100)]"
                    >
                      <span className="min-w-0 break-words text-sm font-semibold text-[var(--ink-800)]">
                        {mod.label}
                        {mod.label_zh && <span className="text-[var(--ink-500)] font-normal"> · {mod.label_zh}</span>}
                        {addonTag(mod) ? (
                          <span className="ml-2 text-xs font-mono font-bold text-[var(--brand-700)]">{addonTag(mod)}</span>
                        ) : (
                          <span className="ml-2 text-xs text-[var(--ink-400)] font-normal">free</span>
                        )}
                        {/* Group heading on the POS; blank = automatic (Options / No / Add-ons). */}
                        <input
                          type="text"
                          list="modifier-groups"
                          defaultValue={modifierGroupName(mod)}
                          placeholder="Group: auto"
                          aria-label={`Group for ${mod.label}`}
                          onBlur={(e) => {
                            const next = [...draft.options_available];
                            const g = e.target.value.replace(/,/g, ' ').trim();
                            next[idx] = { label: mod.label, label_zh: mod.label_zh, ...(mod.price != null ? { price: mod.price } : {}), ...(g ? { group: g } : {}) };
                            setDraft({ ...draft, options_available: next });
                          }}
                          className="block mt-1 w-full max-w-[14rem] px-2 py-1 border border-[var(--ink-200)] rounded-lg text-xs font-normal bg-white focus:border-[var(--brand-500)] focus:outline-none"
                        />
                      </span>
                      <span className="flex items-center gap-1 text-xs text-[var(--ink-500)]">
                        +RM
                        <input
                          type="text"
                          inputMode="decimal"
                          defaultValue={addonPrice(mod) > 0 ? addonPrice(mod).toFixed(2) : ''}
                          placeholder="0.00"
                          aria-label={`Add-on price for ${mod.label}`}
                          onBlur={(e) => {
                            const next = [...draft.options_available];
                            next[idx] = { ...mod, price: parsePriceInput(e.target.value) };
                            setDraft({ ...draft, options_available: next });
                          }}
                          className="w-20 px-2 py-1.5 border border-[var(--ink-200)] rounded-lg text-sm font-mono text-right bg-white focus:border-[var(--brand-500)] focus:outline-none"
                        />
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          setDraft({
                            ...draft,
                            options_available: draft.options_available.filter((_, i) => i !== idx),
                          })
                        }
                        className="w-7 h-7 rounded-full bg-[var(--brand-50)] hover:bg-[var(--brand-100)] text-[var(--brand-700)] text-xs flex items-center justify-center shrink-0"
                        aria-label="Remove modifier"
                      >
                        ✕
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-xs text-[var(--ink-400)] mb-3">
                  No modifiers yet. Add one below. Give it a price if it costs extra (e.g. Add prawn +RM1.00).
                </p>
              )}

              {/* Custom entry */}
              <ModifierAdder
                onAdd={(m) => {
                  if (draft.options_available.some((x) => x.label === m.label)) return;
                  setDraft({ ...draft, options_available: [...draft.options_available, m] });
                }}
              />
              {/* Group names already used on any item, offered as suggestions. */}
              <datalist id="modifier-groups">
                {[...new Set(items.flatMap((it) => (Array.isArray(it.options_available) ? it.options_available : []).map(modifierGroupName)).filter(Boolean))].map((g) => (
                  <option key={g} value={g} />
                ))}
              </datalist>
            </div>

            <div className="space-y-2 mb-5">
              <label className="flex items-start gap-3 text-sm text-[var(--ink-800)] cursor-pointer p-3 rounded-xl bg-[var(--cream-100)] border border-[var(--ink-100)]">
                <input
                  type="checkbox"
                  checked={draft.is_available}
                  onChange={(e) => setDraft({ ...draft, is_available: e.target.checked })}
                  className="w-4 h-4 accent-[var(--brand-600)] mt-0.5"
                />
                <span>
                  <b>Available on menu</b>
                  <span className="block text-xs text-[var(--ink-500)] font-normal mt-0.5">
                    Uncheck to permanently remove this item from the POS.
                  </span>
                </span>
              </label>
              <label className="flex items-start gap-3 text-sm text-[var(--ink-800)] cursor-pointer p-3 rounded-xl bg-[var(--gold-300)]/25 border border-[var(--gold-400)]/40">
                <input
                  type="checkbox"
                  checked={draft.temporarily_disabled}
                  onChange={(e) => setDraft({ ...draft, temporarily_disabled: e.target.checked })}
                  className="w-4 h-4 accent-[var(--gold-500)] mt-0.5"
                />
                <span>
                  <b>Sold out today</b>
                  <span className="block text-xs text-[var(--ink-500)] font-normal mt-0.5">
                    Temporarily hides the item from POS without deleting it. Toggle off when back in stock.
                  </span>
                </span>
              </label>
            </div>

            {err && <ErrorBanner>{err}</ErrorBanner>}
            </div>

            {/* Sticky footer with Save/Cancel — always visible */}
            <div className="shrink-0 px-6 py-4 border-t border-[var(--ink-100)]">
              <div className="grid grid-cols-2 gap-2">
                <SecondaryBtn onClick={() => setDraft(null)} disabled={saving}>Cancel</SecondaryBtn>
                <PrimaryBtn onClick={save} disabled={saving}>
                  {saving ? 'Saving…' : 'Save'}
                </PrimaryBtn>
              </div>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block mb-3 min-w-0">
      <span className="block text-xs uppercase tracking-widest text-[var(--ink-500)] mb-1.5 font-semibold">
        {label}
      </span>
      {children}
    </label>
  );
}

// Turn what the admin typed in an add-on price box into a number.
// Blank = free (undefined).  Anything that isn't a number becomes NaN so
// save() can refuse it instead of silently charging the wrong amount.
function parsePriceInput(raw: string): number | undefined {
  const t = raw.trim().replace(/^rm\s*/i, '').replace(/^\+/, '');
  if (!t) return undefined;
  if (!/^\d+(\.\d{0,2})?$/.test(t)) return NaN;
  return Math.round(Number(t) * 100) / 100;
}

// Portion sizes editor: one row per size (English, Chinese, price).  Prices
// are fixed per size and need not be linear (1 person 7.00, 2 people 13.00).
function PortionSizesEditor({
  rows,
  enabled,
  onChange,
}: {
  rows: SizeDraft[];
  enabled: boolean;
  onChange: (rows: SizeDraft[]) => void;
}) {
  const inputCls =
    'min-w-0 w-full px-3 py-2 border border-[var(--ink-200)] rounded-lg text-sm bg-white focus:border-[var(--brand-500)] focus:outline-none focus:ring-4 focus:ring-[var(--brand-100)]';
  const set = (idx: number, patch: Partial<SizeDraft>) =>
    onChange(rows.map((r, i) => (i === idx ? { ...r, ...patch } : r)));
  const move = (idx: number, dir: -1 | 1) => {
    const j = idx + dir;
    if (j < 0 || j >= rows.length) return;
    const next = [...rows];
    [next[idx], next[j]] = [next[j], next[idx]];
    onChange(next);
  };

  return (
    <div className="mb-4 min-w-0">
      <span className="block text-xs uppercase tracking-widest text-[var(--ink-500)] mb-2 font-semibold">
        Portion sizes
      </span>
      {!enabled ? (
        <p className="text-xs text-[var(--ink-400)]">Needs the portion_sizes database update before it can be used.</p>
      ) : (
        <>
          {rows.length > 0 && (
            <ul className="space-y-2 mb-2 min-w-0">
              {rows.map((r, idx) => (
                <li
                  key={idx}
                  className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_5.5rem_auto] items-center gap-2 p-2 rounded-xl bg-[var(--cream-100)] border border-[var(--ink-100)]"
                >
                  <input
                    value={r.label}
                    onChange={(e) => set(idx, { label: e.target.value })}
                    placeholder="e.g. 2 people"
                    aria-label="Size name (English)"
                    className={inputCls}
                  />
                  <input
                    value={r.label_zh}
                    onChange={(e) => set(idx, { label_zh: e.target.value })}
                    placeholder="Chinese"
                    aria-label="Size name (Chinese)"
                    className={inputCls}
                  />
                  <input
                    value={r.price}
                    onChange={(e) => set(idx, { price: e.target.value })}
                    inputMode="decimal"
                    placeholder="RM 0.00"
                    aria-label={`Price for ${r.label || 'this size'} (RM)`}
                    className={`${inputCls} font-mono text-right`}
                  />
                  <span className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => move(idx, -1)}
                      disabled={idx === 0}
                      className="w-7 h-7 rounded-full bg-white border border-[var(--ink-200)] text-xs disabled:opacity-30"
                      aria-label="Move size up"
                    >
                      ▲
                    </button>
                    <button
                      type="button"
                      onClick={() => onChange(rows.filter((_, i) => i !== idx))}
                      className="w-7 h-7 rounded-full bg-[var(--brand-50)] hover:bg-[var(--brand-100)] text-[var(--brand-700)] text-xs"
                      aria-label="Remove size"
                    >
                      ✕
                    </button>
                  </span>
                </li>
              ))}
            </ul>
          )}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => onChange([...rows, { label: '', label_zh: '', price: '' }])}
              className="px-3 py-2 rounded-lg text-sm font-bold bg-white border border-[var(--ink-200)] hover:border-[var(--brand-400)] text-[var(--ink-800)]"
            >
              + Add size
            </button>
            {rows.length === 0 && (
              <button
                type="button"
                onClick={() => onChange(PEOPLE_PRESET.map((r) => ({ ...r })))}
                className="px-3 py-2 rounded-lg text-sm font-bold bg-white border border-[var(--ink-200)] hover:border-[var(--brand-400)] text-[var(--ink-800)]"
              >
                Use 1 / 2 / 3 people
              </button>
            )}
          </div>
          <p className="text-xs text-[var(--ink-400)] mt-1.5">
            {rows.length > 0
              ? 'Staff must pick a size on the POS and its price is used. Quantity is still the number of plates. Add-ons are charged once per plate.'
              : 'Optional. For dishes sold by portion, e.g. 1 person RM 7.00, 2 people RM 13.00, 3 people RM 19.50.'}
          </p>
        </>
      )}
    </div>
  );
}

// Small inline editor to add a custom modifier (English + optional Chinese +
// optional add-on price).
function ModifierAdder({ onAdd }: { onAdd: (m: ItemModifier) => void }) {
  const [en, setEn] = useState('');
  const [zh, setZh] = useState('');
  const [price, setPrice] = useState('');
  const [group, setGroup] = useState('');
  const [bad, setBad] = useState(false);

  function submit() {
    // Commas separate modifiers on saved orders and tickets, so keep them
    // out of names.
    const label = en.replace(/,/g, ' ').trim();
    if (!label) return;
    const p = parsePriceInput(price);
    if (p !== undefined && Number.isNaN(p)) {
      setBad(true);
      return;
    }
    const g = group.replace(/,/g, ' ').trim();
    onAdd({ label, label_zh: zh.replace(/,/g, ' ').trim(), ...(p ? { price: p } : {}), ...(g ? { group: g } : {}) });
    setEn('');
    setZh('');
    setPrice('');
    setBad(false);
  }

  const inputCls =
    'min-w-0 w-full px-3 py-2 border border-[var(--ink-200)] rounded-lg text-sm focus:border-[var(--brand-500)] focus:outline-none focus:ring-4 focus:ring-[var(--brand-100)]';

  return (
    <div className="min-w-0">
      <div className="grid grid-cols-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_6.5rem_auto] gap-2 min-w-0">
        <input
          value={en}
          onChange={(e) => setEn(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), submit())}
          placeholder="English"
          className={inputCls}
        />
        <input
          value={zh}
          onChange={(e) => setZh(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), submit())}
          placeholder="Chinese (optional)"
          className={inputCls}
        />
        <input
          value={price}
          onChange={(e) => {
            setPrice(e.target.value);
            setBad(false);
          }}
          onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), submit())}
          inputMode="decimal"
          placeholder="+RM 0.00"
          aria-label="Add-on price (RM)"
          className={`${inputCls} font-mono ${bad ? 'border-[var(--brand-600)]' : ''}`}
        />
        <button
          type="button"
          onClick={submit}
          disabled={!en.trim()}
          className="px-4 py-2 rounded-lg text-white font-bold text-sm disabled:opacity-40"
          style={{ background: 'linear-gradient(135deg, var(--brand-600), var(--brand-800))' }}
        >
          Add
        </button>
      </div>
      <input
        value={group}
        onChange={(e) => setGroup(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), submit())}
        list="modifier-groups"
        placeholder="Group (optional), e.g. Noodle 面类"
        aria-label="Group heading on the POS"
        className={`${inputCls} mt-2`}
      />
      <p className={`text-xs mt-1.5 ${bad ? 'text-[var(--brand-700)] font-semibold' : 'text-[var(--ink-400)]'}`}>
        {bad
          ? 'Price must be a number like 1 or 1.50.'
          : 'Price is optional. Leave it blank for a free modifier like "No pork". Group is optional: modifiers with the same group show under that heading on the POS; blank groups are sorted into Options / No / Add-ons automatically.'}
      </p>
    </div>
  );
}


// ---------------------------------------------------------------------------
// Categories & printers — admins add / rename / reorder / delete categories
// and choose which printer each one's kitchen tickets go to.  Saved through
// the save_menu_category / delete_menu_category RPCs
// (migrations/editable_categories.sql), which are admin-only in the DB.
// ---------------------------------------------------------------------------

const PRINTER_CHOICES: { value: PrintStation; label: string }[] = [
  { value: 'cashier', label: '🧾 Front Kitchen printer' },
  { value: 'kitchen', label: '👨‍🍳 Back Kitchen printer' },
  { value: 'bar',     label: '🫖 Bar printer' },
];

type CatRow = {
  rowId: string;
  origKey: string | null;   // null = new, not saved yet
  name: string;
  name_zh: string;
  emoji: string;
  station: PrintStation;
  position: number;
  packaging_fee: boolean;
};

function toRow(c: MenuCategory): CatRow {
  return {
    rowId: c.key,
    origKey: c.key,
    name: c.name,
    name_zh: c.name_zh ?? '',
    emoji: c.emoji ?? '',
    station: c.station,
    position: c.position,
    packaging_fee: c.packaging_fee,
  };
}

function rowChanged(r: CatRow, list: MenuCategory[]) {
  if (!r.origKey) return true;
  const c = list.find((x) => x.key === r.origKey);
  if (!c) return true;
  return (
    c.name !== r.name.trim() ||
    (c.name_zh ?? '') !== r.name_zh.trim() ||
    (c.emoji ?? '') !== r.emoji.trim() ||
    c.station !== r.station ||
    c.position !== r.position ||
    c.packaging_fee !== r.packaging_fee
  );
}

function CategoryManager({
  categories,
  items,
  onClose,
  onChanged,
}: {
  categories: MenuCategory[];
  items: MenuItem[];
  onClose: () => void;
  onChanged: () => Promise<void>;
}) {
  const [rows, setRows] = useState<CatRow[]>(() => categories.map(toRow));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [okMsg, setOkMsg] = useState<string | null>(null);

  // Re-sync when the saved list changes (after a save, or another admin).
  useEffect(() => {
    setRows((prev) => {
      const unsaved = prev.filter((r) => !r.origKey);
      return [...categories.map(toRow), ...unsaved];
    });
  }, [categories]);

  const itemCount = (key: string | null) =>
    key ? items.filter((i) => (i.category || '').trim().toLowerCase() === key).length : 0;

  function patch(rowId: string, p: Partial<CatRow>) {
    setRows((rs) => rs.map((r) => (r.rowId === rowId ? { ...r, ...p } : r)));
    setOkMsg(null);
  }

  function addRow() {
    const maxPos = rows.reduce((m, r) => Math.max(m, r.position), 0);
    setRows((rs) => [
      ...rs,
      {
        rowId: `new-${Date.now()}`,
        origKey: null,
        name: '',
        name_zh: '',
        emoji: '',
        station: 'cashier',
        position: maxPos + 10,
        packaging_fee: false,
      },
    ]);
    setOkMsg(null);
  }

  // Move a row up/down by renumbering every row's position 10, 20, 30…
  function move(idx: number, dir: -1 | 1) {
    const j = idx + dir;
    if (j < 0 || j >= rows.length) return;
    const next = [...rows];
    [next[idx], next[j]] = [next[j], next[idx]];
    setRows(next.map((r, i) => ({ ...r, position: (i + 1) * 10 })));
    setOkMsg(null);
  }

  const dirty = rows.filter((r) => rowChanged(r, categories));

  async function saveAll() {
    setErr(null);
    setOkMsg(null);
    for (const r of dirty) {
      if (!r.name.trim()) return setErr('Every category needs a name.');
    }
    const names = rows.map((r) => r.name.trim().toLowerCase());
    if (new Set(names).size !== names.length) {
      return setErr('Two categories have the same name.');
    }
    setBusy(true);
    // Saved one by one; on an error, the ones before it are already saved
    // and the rest stay on screen so nothing is lost.
    for (const r of dirty) {
      const { error } = await supabase.rpc('save_menu_category', {
        p_old_key: r.origKey,
        p_name: r.name.trim(),
        p_name_zh: r.name_zh.trim(),
        p_emoji: r.emoji.trim(),
        p_station: r.station,
        p_position: r.position,
      });
      const saved = categories.find((c) => c.key === r.origKey);
      const feeError = error || (!saved || saved.packaging_fee !== r.packaging_fee
        ? (await supabase.rpc('set_category_packaging_fee', {
            p_key: r.name.trim().toLowerCase(),
            p_on: r.packaging_fee,
          })).error
        : null);
      if (feeError) {
        setBusy(false);
        await onChanged();
        return setErr(`Could not save "${r.name.trim()}": ${feeError.message}`);
      }
    }
    // New rows are now saved; drop the local copies (the reload brings
    // them back as saved rows).
    setRows((rs) => rs.filter((r) => r.origKey));
    await onChanged();
    setBusy(false);
    setOkMsg('Saved. New orders print to the printers shown here.');
  }

  async function remove(r: CatRow) {
    setErr(null);
    setOkMsg(null);
    if (!r.origKey) {
      setRows((rs) => rs.filter((x) => x.rowId !== r.rowId));
      return;
    }
    const n = itemCount(r.origKey);
    if (n > 0) {
      return setErr(`"${r.name}" still has ${n} menu item(s). Move them to another category first.`);
    }
    if (!confirm(`Delete the category "${r.name}"?`)) return;
    setBusy(true);
    const { error } = await supabase.rpc('delete_menu_category', { p_key: r.origKey });
    if (error) setErr(error.message);
    await onChanged();
    setBusy(false);
  }

  return (
    <div
      className="fixed inset-0 bg-[var(--ink-900)]/50 backdrop-blur-sm flex items-center justify-center p-4 z-50"
    >
      <div
        className="bg-white rounded-3xl max-w-3xl w-full flex flex-col max-h-[95vh] animate-rise overflow-hidden"
        onClick={(e) => e.stopPropagation()}
        style={{ boxShadow: 'var(--shadow-lg)' }}
      >
        <div className="shrink-0 px-6 pt-6 pb-3 border-b border-[var(--ink-100)]">
          <h2 className="text-xl font-bold text-[var(--ink-900)]">Categories &amp; printers</h2>
          <p className="text-sm text-[var(--ink-500)] mt-1">
            Add your own categories and choose which printer their kitchen tickets print at.
            Arrows change the order on the POS.
          </p>
        </div>

        <div className="flex-1 overflow-y-auto px-6 py-4 space-y-3">
          {rows.map((r, idx) => {
            const n = itemCount(r.origKey);
            const changed = rowChanged(r, categories);
            return (
              <div
                key={r.rowId}
                className={`rounded-2xl border p-3 ${
                  changed ? 'border-[var(--gold-400)] bg-[var(--gold-300)]/10' : 'border-[var(--ink-200)]'
                }`}
              >
                <div className="grid grid-cols-[auto_minmax(0,1fr)] sm:grid-cols-[auto_4rem_minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,1.4fr)_auto] gap-2 items-center">
                  <div className="flex flex-col">
                    <button
                      type="button"
                      onClick={() => move(idx, -1)}
                      disabled={idx === 0 || busy}
                      className="text-xs px-2 leading-5 rounded hover:bg-[var(--cream-100)] disabled:opacity-25"
                      aria-label="Move up"
                    >▲</button>
                    <button
                      type="button"
                      onClick={() => move(idx, 1)}
                      disabled={idx === rows.length - 1 || busy}
                      className="text-xs px-2 leading-5 rounded hover:bg-[var(--cream-100)] disabled:opacity-25"
                      aria-label="Move down"
                    >▼</button>
                  </div>
                  <input
                    value={r.emoji}
                    onChange={(e) => patch(r.rowId, { emoji: e.target.value })}
                    placeholder="Icon"
                    aria-label="Icon (emoji)"
                    className="w-full px-2 py-2 border border-[var(--ink-200)] rounded-lg text-center"
                  />
                  <input
                    value={r.name}
                    onChange={(e) => patch(r.rowId, { name: e.target.value })}
                    placeholder="Name, e.g. Desserts"
                    aria-label="Category name"
                    autoFocus={!r.origKey}
                    className="w-full px-3 py-2 border border-[var(--ink-200)] rounded-lg font-semibold"
                  />
                  <input
                    value={r.name_zh}
                    onChange={(e) => patch(r.rowId, { name_zh: e.target.value })}
                    placeholder="Chinese (optional)"
                    aria-label="Chinese name"
                    className="w-full px-3 py-2 border border-[var(--ink-200)] rounded-lg"
                  />
                  <select
                    value={r.station}
                    onChange={(e) => patch(r.rowId, { station: e.target.value as PrintStation })}
                    aria-label="Prints at"
                    className="w-full px-3 py-2 border border-[var(--ink-200)] rounded-lg bg-white"
                  >
                    {PRINTER_CHOICES.map((p) => (
                      <option key={p.value} value={p.value}>{p.label}</option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={() => remove(r)}
                    disabled={busy}
                    className="text-xs px-3 py-2 rounded-lg bg-[var(--brand-50)] hover:bg-[var(--brand-100)] text-[var(--brand-700)] font-bold disabled:opacity-40"
                  >
                    Delete
                  </button>
                </div>
                <label className="flex items-center gap-2 mt-2 pl-8 text-sm text-[var(--ink-700)] cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={r.packaging_fee}
                    onChange={(e) => patch(r.rowId, { packaging_fee: e.target.checked })}
                    disabled={busy}
                    className="w-4 h-4"
                  />
                  Take away packaging fee (drinks: cup / bag)
                </label>
                <p className="text-[11px] text-[var(--ink-400)] mt-1.5 pl-8">
                  {r.origKey ? `${n} item${n === 1 ? '' : 's'}` : 'New, not saved yet'}
                  {r.origKey && changed ? ' · unsaved changes' : ''}
                  {r.origKey && r.name.trim() && r.name.trim().toLowerCase() !== r.origKey && n > 0
                    ? ` · renaming moves all ${n} item${n === 1 ? '' : 's'}`
                    : ''}
                </p>
              </div>
            );
          })}

          <button
            type="button"
            onClick={addRow}
            disabled={busy}
            className="w-full py-3 rounded-2xl border-2 border-dashed border-[var(--ink-200)] text-[var(--ink-500)] font-bold hover:bg-[var(--cream-50)]"
          >
            + Add category
          </button>

          {err && <ErrorBanner>{err}</ErrorBanner>}
          {okMsg && (
            <p className="text-sm font-semibold text-[var(--jade-600)]">✓ {okMsg}</p>
          )}
        </div>

        <div className="shrink-0 px-6 py-4 border-t border-[var(--ink-100)]">
          <div className="grid grid-cols-2 gap-2">
            <SecondaryBtn
              onClick={() => {
                if (dirty.length > 0 && !confirm('You have unsaved changes. Close anyway?')) return;
                onClose();
              }}
              disabled={busy}
            >
              Close
            </SecondaryBtn>
            <PrimaryBtn onClick={saveAll} disabled={busy || dirty.length === 0}>
              {busy ? 'Saving…' : dirty.length > 0 ? `Save ${dirty.length} change${dirty.length === 1 ? '' : 's'}` : 'Saved'}
            </PrimaryBtn>
          </div>
        </div>
      </div>
    </div>
  );
}
