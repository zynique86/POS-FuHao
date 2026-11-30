-- ============================================================================
--  FUHAO POS: portion sizes with fixed prices
--
--  Some dishes are sold by portion, with prices that are not simply
--  multiplied:
--    Fried Rice   1 person RM7.00 · 2 people RM13.00 · 3 people RM19.50
--
--  menu_items.portion_sizes holds the list, in the order shown on the POS:
--    [{"label":"1 person","label_zh":"1人份","price":7.00}, …]
--  Empty list = the item has one price, exactly as before.
--
--  Set in Admin > Menu.  The POS makes staff pick a size and uses its price
--  for the line (order_items.price_at_time); the size is saved in
--  order_items.options as "Size: 2 people 2人份".  send_order() is unchanged.
--
--  Safe to run more than once.  Run in Supabase → SQL Editor.
-- ============================================================================

alter table public.menu_items
  add column if not exists portion_sizes jsonb not null default '[]'::jsonb;

alter table public.menu_items
  drop constraint if exists menu_items_portion_sizes_check;
alter table public.menu_items
  add constraint menu_items_portion_sizes_check
  check (jsonb_typeof(portion_sizes) = 'array');

notify pgrst, 'reload schema';
