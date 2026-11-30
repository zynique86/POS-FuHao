'use client';

// Admin > Restock list — the items the front counter can ask the kitchen
// to restock (the cards on the Restock page).
//
// Admins add, rename, reorder and archive entries and set the unit
// (baskets, trays…).  An entry can be linked to a menu item, which shows
// that item's photo on the Restock page, or be restock-only (e.g. a
// filling the shop doesn't sell).
//
// Archive instead of delete, like menu items: old restock requests keep
// their entry.  The table and its admin-only rules are in
// migrations/restock_items.sql; every add / rename / archive is written to
// the Order Log by the database.

import { useEffect, useMemo, useState } from 'react';
import { supabase } from '@/lib/supabase';
import { AdminPageHeader, PrimaryBtn, SecondaryBtn, ErrorBanner, ContentCard } from '@/components/ui';
import type { MenuItem, RestockItem } from '@/lib/types';
import { DEFAULT_RESTOCK_UNIT, fetchRestockItems } from '@/lib/restock';
import { ADMIN_MAIN } from '@/lib/admin-layout';

type Row = {
  rowId: string;
  id: number | null;          // null = new, not saved yet
  name_en: string;
  name_zh: string;
  unit: string;
  menu_item_id: number | null;
};

function toRow(r: RestockItem): Row {
  return {
    rowId: `r${r.id}`,
    id: r.id,
    name_en: r.name_en,
    name_zh: r.name_zh ?? '',
    unit: r.unit ?? '',
    menu_item_id: r.menu_item_id,
  };
}

function rowChanged(r: Row, saved: RestockItem[]): boolean {
  if (r.id == null) return true;
  const s = saved.find((x) => x.id === r.id);
  if (!s) return true;
  return (
    s.name_en !== r.name_en.trim() ||
    (s.name_zh ?? '') !== r.name_zh.trim() ||
    (s.unit ?? '') !== r.unit.trim() ||
    (s.menu_item_id ?? null) !== r.menu_item_id
  );
}

const UNIT_SUGGESTIONS = ['baskets', 'trays', 'pieces', 'packs', 'pots', 'kg'];

export default function RestockListPage() {
  const [saved, setSaved] = useState<RestockItem[] | null | undefined>(undefined); // undefined = loading, null = not set up
  const [menu, setMenu] = useState<MenuItem[]>([]);
  const [rows, setRows] = useState<Row[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [okMsg, setOkMsg] = useState<string | null>(null);
  const [showArchived, setShowArchived] = useState(false);

  async function load(keepNew = true) {
    setErr(null);
    try {
      const [list, menuRes] = await Promise.all([
        fetchRestockItems(),
        supabase.from('menu_items').select('*').order('category').order('position').order('id'),
      ]);
      setMenu((menuRes.data ?? []) as MenuItem[]);
      setSaved(list);
      setRows((prev) => {
        const unsaved = keepNew ? prev.filter((r) => r.id == null) : [];
        return [...(list ?? []).filter((r) => !r.archived_at).map(toRow), ...unsaved];
      });
    } catch (e: unknown) {
      setErr(e instanceof Error ? e.message : 'Could not load the restock list');
      setSaved((s) => (s === undefined ? [] : s));
    }
  }

  useEffect(() => {
    load(false);
  }, []);

  const savedList = useMemo(() => saved ?? [], [saved]);
  const archived = savedList.filter((r) => r.archived_at);
  const activeSavedIds = savedList.filter((r) => !r.archived_at).map((r) => r.id);
  const rowIds = rows.filter((r) => r.id != null).map((r) => r.id as number);
  const orderChanged =
    rowIds.length !== activeSavedIds.length || rowIds.some((id, i) => id !== activeSavedIds[i]);
  const dirty = rows.filter((r) => rowChanged(r, savedList));
  const changeCount = dirty.length + (orderChanged ? 1 : 0);

  // Menu items an entry can link to (live ones, plus whatever is already linked).
  const menuChoices = useMemo(
    () => menu.filter((m) => !m.archived_at || rows.some((r) => r.menu_item_id === m.id)),
    [menu, rows]
  );
  const menuById = useMemo(() => new Map(menu.map((m) => [m.id, m])), [menu]);

  function patch(rowId: string, p: Partial<Row>) {
    setRows((rs) => rs.map((r) => (r.rowId === rowId ? { ...r, ...p } : r)));
    setOkMsg(null);
  }

  function linkMenu(row: Row, value: string) {
    const id = value ? Number(value) : null;
    const m = id != null ? menuById.get(id) : undefined;
    // Fill in empty names from the menu item, so "add from menu" is one pick.
    patch(row.rowId, {
      menu_item_id: id,
      name_en: row.name_en.trim() ? row.name_en : m?.name_en ?? row.name_en,
      name_zh: row.name_zh.trim() ? row.name_zh : m?.name_zh ?? row.name_zh,
    });
  }

  function addRow() {
    setRows((rs) => [
      ...rs,
      { rowId: `new-${Date.now()}`, id: null, name_en: '', name_zh: '', unit: DEFAULT_RESTOCK_UNIT, menu_item_id: null },
    ]);
    setOkMsg(null);
  }

  function move(idx: number, dir: -1 | 1) {
    const j = idx + dir;
    if (j < 0 || j >= rows.length) return;
    const next = [...rows];
    [next[idx], next[j]] = [next[j], next[idx]];
    setRows(next);
    setOkMsg(null);
  }

  async function saveAll() {
    setErr(null);
    setOkMsg(null);
    for (const r of rows) {
      if (!r.name_en.trim()) return setErr('Every item needs an English name.');
    }
    const names = rows.map((r) => r.name_en.trim().toLowerCase());
    const dup = names.find((n, i) => names.indexOf(n) !== i);
    if (dup) return setErr(`"${rows.find((r) => r.name_en.trim().toLowerCase() === dup)?.name_en.trim()}" is on the list twice.`);

    setBusy(true);
    const ids: (number | null)[] = rows.map((r) => r.id);
    // Saved one by one; on an error the ones before it are kept and the
    // rest stay on screen so nothing typed is lost.
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (!rowChanged(r, savedList)) continue;
      const fields = {
        name_en: r.name_en.trim(),
        name_zh: r.name_zh.trim() || null,
        unit: r.unit.trim() || null,
        menu_item_id: r.menu_item_id,
      };
      if (r.id == null) {
        const { data, error } = await supabase
          .from('restock_items')
          .insert({ ...fields, position: (i + 1) * 10 })
          .select('id')
          .single();
        if (error) {
          setBusy(false);
          return setErr(`Could not add "${fields.name_en}": ${error.message}`);
        }
        ids[i] = data.id as number;
        // Mark it saved so a retry after a later error doesn't add it twice.
        setRows((rs) => rs.map((x) => (x.rowId === r.rowId ? { ...x, id: data.id as number, rowId: `r${data.id}` } : x)));
      } else {
        const { error } = await supabase.from('restock_items').update(fields).eq('id', r.id);
        if (error) {
          setBusy(false);
          return setErr(`Could not save "${fields.name_en}": ${error.message}`);
        }
      }
    }
    const { error } = await supabase.rpc('reorder_restock_items', { p_ids: ids });
    setBusy(false);
    if (error) {
      await load();
      return setErr(`Saved, but the order could not be saved: ${error.message}`);
    }
    await load(false);
    setOkMsg('Saved. The Restock page shows the new list straight away.');
  }

  async function archive(r: Row) {
    setErr(null);
    setOkMsg(null);
    if (r.id == null) {
      setRows((rs) => rs.filter((x) => x.rowId !== r.rowId));
      return;
    }
    if (!confirm(`Archive "${r.name_en}"? It leaves the Restock page. Old requests keep it, and you can restore it later.`)) return;
    setBusy(true);
    const { data: u } = await supabase.auth.getUser();
    const { error } = await supabase
      .from('restock_items')
      .update({ archived_at: new Date().toISOString(), archived_by: u?.user?.email ?? null })
      .eq('id', r.id);
    setBusy(false);
    if (error) return setErr(`Could not archive "${r.name_en}": ${error.message}`);
    // Drop the row here; other unsaved edits stay.
    setRows((rs) => rs.filter((x) => x.rowId !== r.rowId));
    await load();
  }

  async function restore(item: RestockItem) {
    setErr(null);
    setOkMsg(null);
    setBusy(true);
    const maxPos = savedList.reduce((m, x) => Math.max(m, x.position), 0);
    const { error } = await supabase
      .from('restock_items')
      .update({ archived_at: null, archived_by: null, position: maxPos + 10 })
      .eq('id', item.id);
    setBusy(false);
    if (error) return setErr(`Could not restore "${item.name_en}": ${error.message}`);
    // Restored entries go to the end of the list.
    setRows((rs) => {
      const unsaved = rs.filter((x) => x.id == null);
      const kept = rs.filter((x) => x.id != null);
      return [...kept, toRow({ ...item, archived_at: null }), ...unsaved];
    });
    await load();
  }

  return (
    <main className={ADMIN_MAIN}>
      <AdminPageHeader
        title="Restock list"
        sub="The items staff can ask the kitchen to restock. Arrows set the order on the Restock page."
        right={
          <a
            href="/restock"
            className="text-sm px-4 py-3 rounded-2xl bg-white border border-[var(--ink-200)] hover:bg-[var(--cream-100)] text-[var(--ink-800)] font-bold"
          >
            Open Restock page →
          </a>
        }
      />

      {saved === undefined && <p className="text-[var(--ink-500)]">Loading…</p>}

      {saved === null && (
        <ErrorBanner>
          The restock list needs a database update first (migrations/restock_items.sql). Until then the
          Restock page shows every available Front Kitchen menu item, as before.
        </ErrorBanner>
      )}

      {saved && (
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_20rem] items-start">
          <ContentCard padded={false} className="overflow-hidden">
            <div className="hidden md:grid grid-cols-[2.5rem_minmax(0,1.4fr)_minmax(0,1fr)_8rem_minmax(0,1.3fr)_6rem] gap-2 px-4 pt-4 pb-2 text-[11px] uppercase tracking-widest text-[var(--ink-400)] font-semibold">
              <span />
              <span>Name</span>
              <span>Chinese</span>
              <span>Unit</span>
              <span>Menu item (photo)</span>
              <span />
            </div>
            <ul className="divide-y divide-[var(--ink-100)]">
              {rows.map((r, idx) => {
                const changed = rowChanged(r, savedList);
                const linked = r.menu_item_id != null ? menuById.get(r.menu_item_id) : undefined;
                return (
                  <li
                    key={r.rowId}
                    className={`px-4 py-3 ${changed ? 'bg-[var(--gold-300)]/10' : ''}`}
                  >
                    <div className="grid grid-cols-[2.5rem_minmax(0,1fr)] md:grid-cols-[2.5rem_minmax(0,1.4fr)_minmax(0,1fr)_8rem_minmax(0,1.3fr)_6rem] gap-2 items-center">
                      <div className="flex flex-col row-span-5 md:row-span-1 self-start md:self-center">
                        <button
                          type="button"
                          onClick={() => move(idx, -1)}
                          disabled={idx === 0 || busy}
                          aria-label={`Move ${r.name_en || 'item'} up`}
                          className="h-9 rounded-lg hover:bg-[var(--cream-100)] text-sm disabled:opacity-25"
                        >▲</button>
                        <button
                          type="button"
                          onClick={() => move(idx, 1)}
                          disabled={idx === rows.length - 1 || busy}
                          aria-label={`Move ${r.name_en || 'item'} down`}
                          className="h-9 rounded-lg hover:bg-[var(--cream-100)] text-sm disabled:opacity-25"
                        >▼</button>
                      </div>
                      <input
                        value={r.name_en}
                        onChange={(e) => patch(r.rowId, { name_en: e.target.value })}
                        placeholder="Name, e.g. Har Gow"
                        aria-label="Name"
                        autoFocus={r.id == null}
                        className="w-full px-3 py-2.5 border border-[var(--ink-200)] rounded-lg font-semibold"
                      />
                      <input
                        value={r.name_zh}
                        onChange={(e) => patch(r.rowId, { name_zh: e.target.value })}
                        placeholder="Chinese (optional)"
                        aria-label="Chinese name"
                        className="w-full px-3 py-2.5 border border-[var(--ink-200)] rounded-lg"
                      />
                      <input
                        value={r.unit}
                        onChange={(e) => patch(r.rowId, { unit: e.target.value })}
                        placeholder={DEFAULT_RESTOCK_UNIT}
                        aria-label="Unit"
                        list="restock-units"
                        className="w-full px-3 py-2.5 border border-[var(--ink-200)] rounded-lg"
                      />
                      <select
                        value={r.menu_item_id ?? ''}
                        onChange={(e) => linkMenu(r, e.target.value)}
                        aria-label="Linked menu item"
                        className="w-full px-3 py-2.5 border border-[var(--ink-200)] rounded-lg bg-white"
                      >
                        <option value="">Not on the menu</option>
                        {menuChoices.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.name_en}{m.name_zh ? ` ${m.name_zh}` : ''} · {m.category}{m.archived_at ? ' (archived)' : ''}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        onClick={() => archive(r)}
                        disabled={busy}
                        className="justify-self-start md:justify-self-stretch text-xs px-4 md:px-3 py-2.5 rounded-lg bg-[var(--brand-50)] hover:bg-[var(--brand-100)] text-[var(--brand-700)] font-bold disabled:opacity-40"
                      >
                        {r.id == null ? 'Remove' : 'Archive'}
                      </button>
                    </div>
                    <p className="text-[11px] text-[var(--ink-400)] mt-1.5 pl-12">
                      {r.id == null ? 'New, not saved yet' : changed ? 'Unsaved changes' : linked ? `Photo from ${linked.name_en}` : 'Restock only'}
                    </p>
                  </li>
                );
              })}
              {rows.length === 0 && (
                <li className="px-4 py-10 text-center text-[var(--ink-500)]">
                  Nothing on the list. Add the first item below.
                </li>
              )}
            </ul>
            <datalist id="restock-units">
              {UNIT_SUGGESTIONS.map((u) => <option key={u} value={u} />)}
            </datalist>
            <div className="p-4 border-t border-[var(--ink-100)]">
              <button
                type="button"
                onClick={addRow}
                disabled={busy}
                className="w-full py-3 rounded-2xl border-2 border-dashed border-[var(--ink-200)] text-[var(--ink-500)] font-bold hover:bg-[var(--cream-50)]"
              >
                + Add item
              </button>
            </div>
          </ContentCard>

          <div className="space-y-4 lg:sticky lg:top-20">
            {/* Stays in view at the bottom on a phone, where the list is long. */}
            <ContentCard className="!p-5 sticky bottom-3 z-10 lg:static shadow-lg lg:shadow-none">
              {err && <ErrorBanner>{err}</ErrorBanner>}
              {okMsg && <p className="text-sm font-semibold text-[var(--jade-600)] mb-3">✓ {okMsg}</p>}
              <div className="grid grid-cols-2 gap-2">
                <SecondaryBtn
                  onClick={() => {
                    if (changeCount > 0 && !confirm('Undo all unsaved changes?')) return;
                    load(false);
                    setOkMsg(null);
                  }}
                  disabled={busy || changeCount === 0}
                >
                  Undo
                </SecondaryBtn>
                <PrimaryBtn onClick={saveAll} disabled={busy || changeCount === 0}>
                  {busy ? 'Saving…' : changeCount > 0 ? `Save ${changeCount} change${changeCount === 1 ? '' : 's'}` : 'Saved'}
                </PrimaryBtn>
              </div>
              <p className="text-xs text-[var(--ink-500)] mt-3">
                {rows.length} item{rows.length === 1 ? '' : 's'} on the Restock page. Link a menu item to show its photo.
                Restock slips always print at the Back Kitchen.
              </p>
            </ContentCard>

            {archived.length > 0 && (
              <ContentCard className="!p-5">
                <button
                  type="button"
                  onClick={() => setShowArchived((v) => !v)}
                  className="w-full flex items-center justify-between text-sm font-bold text-[var(--ink-800)]"
                >
                  <span>Archived ({archived.length})</span>
                  <span className="text-[var(--ink-400)]">{showArchived ? 'Hide' : 'Show'}</span>
                </button>
                {showArchived && (
                  <ul className="mt-3 divide-y divide-[var(--ink-100)]">
                    {archived.map((a) => (
                      <li key={a.id} className="flex items-center gap-2 py-2">
                        <div className="flex-1 min-w-0">
                          <p className="text-sm font-semibold text-[var(--ink-700)] truncate">{a.name_en}</p>
                          {a.name_zh && <p className="text-xs text-[var(--ink-500)] truncate">{a.name_zh}</p>}
                        </div>
                        <button
                          type="button"
                          onClick={() => restore(a)}
                          disabled={busy}
                          className="text-xs px-3 py-2 rounded-lg bg-white border border-[var(--ink-200)] hover:bg-[var(--cream-100)] font-bold disabled:opacity-40"
                        >
                          Restore
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </ContentCard>
            )}
          </div>
        </div>
      )}
    </main>
  );
}
