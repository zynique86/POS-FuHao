-- ============================================================================
--  FUHAO POS: manual menu item order
--
--  Adds menu_items.position so admins can set the order items appear in on
--  the POS (Admin > Menu > "Reorder" on each category).  Low numbers first;
--  items with the same number fall back to the order they were added (id).
--
--  The first run numbers every existing item 10, 20, 30… inside its
--  category in the current order (by id), so nothing moves until an admin
--  reorders.
--
--  Safe to run more than once.  Run in Supabase → SQL Editor.
-- ============================================================================

alter table public.menu_items
  add column if not exists position integer not null default 0;

-- Number the items of any category that hasn't been ordered yet.
with unordered as (
  select lower(trim(category)) as k
  from public.menu_items
  group by lower(trim(category))
  having max(position) = 0
),
numbered as (
  select m.id,
         row_number() over (partition by lower(trim(m.category)) order by m.id) * 10 as pos
  from public.menu_items m
  join unordered u on u.k = lower(trim(m.category))
)
update public.menu_items m
set position = n.pos
from numbered n
where m.id = n.id;

-- ---------------------------------------------------------------------------
-- reorder_menu_items(p_ids): save a new order in one go.  p_ids lists the
-- items of a category top to bottom; they get position 10, 20, 30…
-- SECURITY INVOKER: the admin-only RLS on menu_items still applies.
-- ---------------------------------------------------------------------------
create or replace function public.reorder_menu_items(p_ids bigint[])
returns void
language plpgsql
security invoker
set search_path = public
as $$
begin
  if not coalesce(public.is_admin(), false) then
    raise exception 'Only admins can change the menu order';
  end if;

  update menu_items m
  set position = t.ord * 10
  from unnest(p_ids) with ordinality as t(id, ord)
  where m.id = t.id
    and m.position is distinct from t.ord * 10;
end;
$$;

grant execute on function public.reorder_menu_items(bigint[]) to authenticated;

notify pgrst, 'reload schema';
