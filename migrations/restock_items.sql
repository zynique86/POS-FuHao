-- ---------------------------------------------------------------------------
-- Editable restock list (Admin > Restock list)
--
-- Before: the Restock page listed every available Front Kitchen menu item
-- (Dim Sum, Buns, Rice), and admins could not change that list.
--
-- After: the list lives in its own table, restock_items.  Admins add,
-- rename, reorder and archive entries and set the unit (baskets, trays…).
-- An entry can be linked to a menu item (to show its photo) or be a
-- restock-only thing the shop does not sell, e.g. a filling.
--
-- Archive instead of delete, like menu items: old restock requests keep
-- their item, and an entry with requests can't be deleted.  Every add /
-- rename / archive is written to the Order Log as a menu change.
--
-- The table starts filled with today's list, in today's order, and old
-- restock requests are linked to their new entry.  Safe to run twice.
-- ---------------------------------------------------------------------------

begin;

create table if not exists public.restock_items (
  id            bigserial primary key,
  name_en       text not null check (btrim(name_en) <> ''),
  name_zh       text,
  unit          text,
  menu_item_id  bigint references public.menu_items(id) on delete set null,
  position      integer not null default 0,
  archived_at   timestamptz,
  archived_by   text,
  created_at    timestamptz not null default now()
);

create index if not exists restock_items_position_idx on public.restock_items (position, id);

alter table public.restock_items enable row level security;
grant select, insert, update, delete on public.restock_items to authenticated;
grant usage, select on sequence public.restock_items_id_seq to authenticated;

drop policy if exists restock_items_read on public.restock_items;
create policy restock_items_read on public.restock_items
  for select to authenticated using (true);

drop policy if exists restock_items_admin_write on public.restock_items;
create policy restock_items_admin_write on public.restock_items
  for all to authenticated using (public.is_admin()) with check (public.is_admin());

-- Requests point at the restock entry; menu_item_id becomes optional
-- (restock-only entries have no menu item).
alter table public.restock_requests
  add column if not exists restock_item_id bigint references public.restock_items(id) on delete restrict;
alter table public.restock_requests
  add column if not exists unit_snapshot text;
alter table public.restock_requests
  alter column menu_item_id drop not null;

-- A restock request must name something.
alter table public.restock_requests drop constraint if exists restock_requests_has_item;
alter table public.restock_requests add constraint restock_requests_has_item
  check (restock_item_id is not null or menu_item_id is not null);

-- ── Seed with today's list (only when the table is empty) ────────────────
insert into public.restock_items (name_en, name_zh, unit, menu_item_id, position)
select m.name_en, m.name_zh, 'baskets', m.id,
       (row_number() over (order by coalesce(c.position, 999), m.position, m.id) * 10)::int
from public.menu_items m
left join public.category_station_routing c
  on c.category = lower(btrim(m.category))
where m.archived_at is null
  and m.is_available
  and coalesce(c.station, 'cashier') = 'cashier'
  and not exists (select 1 from public.restock_items);

-- Link old requests to their entry (by menu item).
update public.restock_requests r
set restock_item_id = ri.id
from public.restock_items ri
where r.restock_item_id is null
  and ri.menu_item_id = r.menu_item_id;

-- ── Reorder in one go (admin only) ───────────────────────────────────────
create or replace function public.reorder_restock_items(p_ids bigint[])
returns void
language plpgsql
security invoker
set search_path = public
as $$
begin
  if not coalesce(public.is_admin(), false) then
    raise exception 'Only admins can change the restock list';
  end if;
  update restock_items r
  set position = t.ord * 10
  from unnest(p_ids) with ordinality as t(id, ord)
  where r.id = t.id
    and r.position is distinct from t.ord * 10;
end;
$$;
grant execute on function public.reorder_restock_items(bigint[]) to authenticated;

-- ── Audit + delete guard ─────────────────────────────────────────────────
create or replace function public.fuhao_restock_items_audit()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_summary text;
begin
  if tg_op = 'DELETE' then
    if exists (select 1 from public.restock_requests where restock_item_id = old.id) then
      raise exception '"%" has restock history, so it can''t be deleted. Archive it instead.', old.name_en;
    end if;
    insert into public.order_logs (action, reason, actor_email, actor_name, details)
    values ('menu_change', 'Restock list: deleted ' || old.name_en,
            public.fuhao_actor_email(), public.fuhao_actor_name(),
            jsonb_build_object('list', 'restock', 'restock_item_id', old.id, 'item_name', old.name_en, 'change', 'deleted'));
    return old;
  end if;

  if tg_op = 'INSERT' then
    v_summary := 'Restock list: added ' || new.name_en;
  elsif new.archived_at is distinct from old.archived_at then
    v_summary := 'Restock list: ' || case when new.archived_at is null then 'restored ' else 'archived ' end || new.name_en;
  elsif new.name_en is distinct from old.name_en then
    v_summary := 'Restock list: renamed ' || old.name_en || ' → ' || new.name_en;
  elsif new.name_zh is distinct from old.name_zh
        or new.unit is distinct from old.unit
        or new.menu_item_id is distinct from old.menu_item_id then
    v_summary := 'Restock list: edited ' || new.name_en;
  else
    return new;   -- position-only changes are not logged
  end if;

  insert into public.order_logs (action, reason, actor_email, actor_name, details)
  values ('menu_change', v_summary, public.fuhao_actor_email(), public.fuhao_actor_name(),
          jsonb_build_object('list', 'restock', 'restock_item_id', new.id, 'item_name', new.name_en,
                             'change', lower(tg_op)));
  return new;
end;
$$;

drop trigger if exists restock_items_audit on public.restock_items;
create trigger restock_items_audit after insert or update on public.restock_items
  for each row execute function public.fuhao_restock_items_audit();
drop trigger if exists restock_items_no_delete_with_history on public.restock_items;
create trigger restock_items_no_delete_with_history before delete on public.restock_items
  for each row execute function public.fuhao_restock_items_audit();

-- Live updates on the Restock page when an admin edits the list.
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'restock_items'
  ) then
    alter publication supabase_realtime add table public.restock_items;
  end if;
end $$;

commit;

notify pgrst, 'reload schema';
