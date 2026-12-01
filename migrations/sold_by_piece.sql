-- ============================================================================
--  FUHAO POS: items sold by the piece (e.g. Shui jiao RM1 each)
--
--  On the POS the counter picks PIECES for one bowl, and add-ons (e.g. +Mee
--  RM1) are charged ONCE per bowl:
--    4 pcs × RM1.00 + Mee RM1.00 = RM5.00   (was (1 + 1) × 4 = RM8.00)
--  The order line is saved as qty 1 with "4 pcs 4粒" first in its options.
--
--  Turn it on per item in Admin > Menu ("Sold by the piece").
--  Safe to run more than once.  Run in Supabase → SQL Editor.
-- ============================================================================

alter table public.menu_items
  add column if not exists sold_by_piece boolean not null default false;

notify pgrst, 'reload schema';
