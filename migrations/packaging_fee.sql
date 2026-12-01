-- Take away packaging fee per category
-- =====================================
-- Until now the RM packaging fee (shop_settings.takeaway_drink_fee) was added
-- to every packed item whose category prints at the Bar.  Century Egg Congee
-- (category "Rice") prints at the Bar, so it was charged a drink packaging
-- fee too.  The fee is now its own per-category switch, ticked in
-- Admin > Menu > Categories & printers, separate from the printer choice.
--
-- Safe to run more than once.  The app works before and after this runs
-- (before it, the app keeps the old "Bar categories pay" rule).

alter table public.category_station_routing
  add column if not exists packaging_fee boolean not null default false;

-- First run only: keep today's behaviour (Bar categories pay) except Rice,
-- which is congee, not a drink.
do $$
begin
  if not exists (select 1 from public.category_station_routing where packaging_fee) then
    update public.category_station_routing
       set packaging_fee = (station = 'bar' and category <> 'rice');
  end if;
end $$;

-- Admin-only switch.  Kept separate from save_menu_category() so that
-- function's signature (and the app already deployed) doesn't change.
create or replace function public.set_category_packaging_fee(p_key text, p_on boolean)
returns void
language plpgsql
set search_path to 'public'
as $function$
begin
  if not public.is_admin() then
    raise exception 'Only admins can change categories';
  end if;
  update category_station_routing
     set packaging_fee = coalesce(p_on, false)
   where category = lower(trim(coalesce(p_key, '')));
  if not found then
    raise exception 'Category not found';
  end if;
end;
$function$;

revoke all on function public.set_category_packaging_fee(text, boolean) from public, anon;
grant execute on function public.set_category_packaging_fee(text, boolean) to authenticated;
