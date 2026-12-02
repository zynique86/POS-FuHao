-- ============================================================================
--  FUHAO POS: drink types inside one menu card (Kopi → Kopi / Kopi O / Kopi C)
--
--  menu_items.variant_of = the id of the item whose card this item is shown
--  inside on the POS.  null = its own card (every item, until an admin sets
--  "Show inside" in Admin > Menu).  Each type stays a real menu item with its
--  own name, price, cold price and modifiers, so tickets, receipts, reports
--  and printer routing are unchanged.
--
--  Adds a column only; no menu data changes.  Safe to run more than once.
--  Run in Supabase → SQL Editor.
-- ============================================================================

alter table public.menu_items
  add column if not exists variant_of bigint
    references public.menu_items(id) on delete set null;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'menu_items_variant_not_self'
  ) then
    alter table public.menu_items
      add constraint menu_items_variant_not_self check (variant_of is null or variant_of <> id);
  end if;
end
$$;

create index if not exists menu_items_variant_of_idx on public.menu_items (variant_of);

notify pgrst, 'reload schema';
