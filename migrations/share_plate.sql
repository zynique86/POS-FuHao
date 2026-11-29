-- ============================================================================
--  FUHAO POS: shared-plate pricing ("cook as pax")
--
--  A customer can order ONE plate cooked for several people to share.  Each
--  person (pax) is charged the item's price minus menu_items.share_discount.
--    Plain Noodle RM8.00, share discount RM0.50, 1 plate for 2 pax
--      → RM7.50 × 2 = RM15.00 (instead of 2 plates × RM8.00 = RM16.00)
--  Ordering separate plates keeps the normal price.
--
--  share_discount = 0 means the item can't be ordered as a shared plate.
--  Noodle items start at RM0.50; admins change it per item in Admin > Menu.
--
--  Safe to run more than once.  Run in Supabase → SQL Editor.
-- ============================================================================

alter table public.menu_items
  add column if not exists share_discount numeric(10,2) not null default 0;

alter table public.menu_items
  drop constraint if exists menu_items_share_discount_check;
alter table public.menu_items
  add constraint menu_items_share_discount_check check (share_discount >= 0);

-- Noodle items get the RM0.50-per-pax discount to start with.
update public.menu_items
set share_discount = 0.50
where lower(trim(category)) like 'noodle%'
  and share_discount = 0;

notify pgrst, 'reload schema';
