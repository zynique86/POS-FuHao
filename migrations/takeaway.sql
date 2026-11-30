-- ============================================================================
--  FUHAO POS — Take away
--
--  Two ways to take away:
--   a) A dine-in table packs one item ("Take away" on that item).
--   b) A take away order for a customer with no table.  It gets a daily
--      number (#1, #2, … restarting every business day, Malaysia time) that
--      staff call out, plus an optional customer name / phone.
--
--  1) orders.order_type     'dine_in' (default, every existing order) or
--                           'takeaway'.
--     orders.table_number   now nullable: take away orders have no table.
--                           Dine-in orders must still have one (check).
--     orders.takeaway_no    daily take away number, set by send_order().
--     orders.customer_name / customer_phone   optional, for calling the
--                           customer when the food is ready.
--  2) order_items.takeaway  true = pack this line.  Every line of a take
--                           away order is packed.
--  3) shop_settings.takeaway_drink_fee   RM packaging charge added to each
--                           packed drink (0 = none).
--  4) send_order()          new optional arguments p_order_type,
--                           p_order_id (add more to an open take away
--                           order), p_customer_name, p_customer_phone.
--                           The old 10-argument call still works the same
--                           for dine-in.  Returns takeaway_no as well.
--
--  Safe to re-run.  Until it runs, dine-in ordering keeps working exactly
--  as before; take away orders and per-item take away are refused with a
--  clear message on the POS.
-- ============================================================================

alter table public.orders alter column table_number drop not null;
alter table public.orders add column if not exists order_type     text not null default 'dine_in';
alter table public.orders add column if not exists takeaway_no    integer;
alter table public.orders add column if not exists customer_name  text;
alter table public.orders add column if not exists customer_phone text;

alter table public.orders drop constraint if exists orders_order_type_check;
alter table public.orders add constraint orders_order_type_check
  check (order_type in ('dine_in', 'takeaway'));

-- Every dine-in order keeps a table; take away orders have none.
alter table public.orders drop constraint if exists orders_table_for_dine_in_check;
alter table public.orders add constraint orders_table_for_dine_in_check
  check (order_type = 'takeaway' or table_number is not null);

-- One take away number per business day.
create unique index if not exists orders_takeaway_no_per_day
  on public.orders ((timezone('Asia/Kuala_Lumpur', created_at)::date), takeaway_no)
  where takeaway_no is not null;

alter table public.order_items add column if not exists takeaway boolean not null default false;

-- Packaging charge per packed drink (RM).  0 = no charge.  Set in
-- Admin > Settings.  Added to the drink's price when it is packed.
alter table public.shop_settings add column if not exists takeaway_drink_fee numeric(10,2) not null default 0;
alter table public.shop_settings drop constraint if exists shop_settings_takeaway_drink_fee_check;
alter table public.shop_settings add constraint shop_settings_takeaway_drink_fee_check
  check (takeaway_drink_fee >= 0 and takeaway_drink_fee <= 20);

-- The old send_order() had 10 arguments.  Move it out of the way (renamed,
-- not dropped, and no longer callable by the app) so the new one (same
-- first 10 arguments + 4 optional ones) is the only send_order and calls
-- are never ambiguous.
do $mig$
begin
  if to_regprocedure('public.send_order(integer,jsonb,numeric,numeric,numeric,numeric,numeric,text,text,numeric)') is not null
     and to_regprocedure('public.send_order_before_takeaway(integer,jsonb,numeric,numeric,numeric,numeric,numeric,text,text,numeric)') is null then
    alter function public.send_order(
      integer, jsonb, numeric, numeric, numeric, numeric, numeric, text, text, numeric
    ) rename to send_order_before_takeaway;
    revoke execute on function public.send_order_before_takeaway(
      integer, jsonb, numeric, numeric, numeric, numeric, numeric, text, text, numeric
    ) from public, anon, authenticated;
  end if;
end
$mig$;

create or replace function public.send_order(
  p_table_number    integer,
  p_items           jsonb,
  p_subtotal        numeric,
  p_service_charge  numeric,
  p_tax             numeric,
  p_rounding        numeric,
  p_total           numeric,
  p_taken_by_email  text,
  p_taken_by_name   text,
  p_discount        numeric default 0,
  p_order_type      text    default 'dine_in',
  p_order_id        bigint  default null,
  p_customer_name   text    default null,
  p_customer_phone  text    default null
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_type          text := coalesce(nullif(trim(p_order_type), ''), 'dine_in');
  v_order_id      bigint;
  v_existing      boolean := false;
  v_takeaway_no   integer;
  v_table         integer;
  v_item          jsonb;
  v_inserted_id   bigint;
  v_menu_item_id  bigint;
  v_category      text;
  v_is_custom     boolean;
  v_takeaway      boolean;
  v_price         numeric;
  v_qty           integer;
  v_station       text;
  v_all_ids       bigint[] := array[]::bigint[];
  v_station_map   jsonb := '{}'::jsonb;
  v_station_key   text;
  v_today         date := timezone('Asia/Kuala_Lumpur', now())::date;
begin
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'send_order: p_items must be a non-empty JSON array';
  end if;
  if v_type not in ('dine_in', 'takeaway') then
    raise exception 'send_order: unknown order type "%"', v_type;
  end if;

  if v_type = 'dine_in' then
    if p_table_number is null or p_table_number < 1 then
      raise exception 'send_order: a dine-in order needs a table number';
    end if;
    v_table := p_table_number;

    select id into v_order_id
    from public.orders
    where table_number = p_table_number
      and order_type = 'dine_in'
      and paid_at is null
      and status in ('open', 'closed')
    order by created_at desc
    limit 1;
  else
    v_table := null;
    -- Adding more to a take away order that is still waiting to be paid.
    if p_order_id is not null then
      select id, takeaway_no into v_order_id, v_takeaway_no
      from public.orders
      where id = p_order_id
        and order_type = 'takeaway'
        and paid_at is null
        and status in ('open', 'closed');
      if v_order_id is null then
        raise exception 'send_order: take away order #% is already paid or removed. Start a new take away order.', p_order_id;
      end if;
    end if;
  end if;

  if v_order_id is not null then
    v_existing := true;
    update public.orders
    set subtotal       = p_subtotal,
        service_charge = p_service_charge,
        tax            = p_tax,
        rounding       = p_rounding,
        total          = p_total,
        discount       = coalesce(p_discount, discount, 0),
        status         = 'open',
        customer_name  = coalesce(nullif(trim(p_customer_name), ''),  customer_name),
        customer_phone = coalesce(nullif(trim(p_customer_phone), ''), customer_phone),
        taken_by_email = coalesce(p_taken_by_email, taken_by_email),
        taken_by_name  = coalesce(p_taken_by_name,  taken_by_name)
    where id = v_order_id;
  else
    if v_type = 'takeaway' then
      -- Next number for today.  The lock makes two tills sending at the
      -- same moment get #4 and #5, never two #4s.
      perform pg_advisory_xact_lock(hashtext('fuhao_takeaway_no'));
      select coalesce(max(takeaway_no), 0) + 1 into v_takeaway_no
      from public.orders
      where takeaway_no is not null
        and timezone('Asia/Kuala_Lumpur', created_at)::date = v_today;
    end if;

    insert into public.orders (
      table_number, order_type, takeaway_no, customer_name, customer_phone,
      subtotal, service_charge, tax, rounding, total, discount,
      status, taken_by_email, taken_by_name
    ) values (
      v_table, v_type, v_takeaway_no,
      nullif(trim(p_customer_name), ''), nullif(trim(p_customer_phone), ''),
      p_subtotal, p_service_charge, p_tax, p_rounding, p_total, coalesce(p_discount, 0),
      'open', p_taken_by_email, p_taken_by_name
    )
    returning id into v_order_id;
  end if;

  for v_item in select * from jsonb_array_elements(p_items)
  loop
    v_menu_item_id := nullif(v_item->>'menu_item_id', '')::bigint;
    v_category     := nullif(trim(coalesce(v_item->>'category', '')), '');
    v_is_custom    := coalesce((v_item->>'is_custom')::boolean, false);
    -- Every line of a take away order is packed.
    v_takeaway     := v_type = 'takeaway' or coalesce((v_item->>'takeaway')::boolean, false);
    v_price        := (v_item->>'price_at_time')::numeric;
    v_qty          := (v_item->>'qty')::integer;

    if v_is_custom then
      if nullif(trim(coalesce(v_item->>'name_snapshot', '')), '') is null then
        raise exception 'send_order: custom item needs a name';
      end if;
      if v_price is null or v_price <= 0 then
        raise exception 'send_order: custom item "%" needs a price above RM 0', v_item->>'name_snapshot';
      end if;
      v_menu_item_id := null;
    end if;

    if v_category is null and v_menu_item_id is not null then
      select mi.category into v_category from public.menu_items mi where mi.id = v_menu_item_id;
    end if;

    insert into public.order_items (
      order_id, menu_item_id, name_snapshot, name_zh_snapshot,
      price_at_time, options, note, qty, category, is_custom, takeaway
    ) values (
      v_order_id,
      v_menu_item_id,
      v_item->>'name_snapshot',
      nullif(v_item->>'name_zh_snapshot', ''),
      v_price,
      nullif(v_item->>'options', ''),
      nullif(v_item->>'note', ''),
      v_qty,
      v_category,
      v_is_custom,
      v_takeaway
    )
    returning id into v_inserted_id;

    v_station := null;
    if v_menu_item_id is not null then
      select csr.station
      into v_station
      from public.menu_items mi
      left join public.category_station_routing csr
        on lower(trim(csr.category)) = lower(trim(mi.category))
      where mi.id = v_menu_item_id;
    elsif v_category is not null then
      select csr.station into v_station
      from public.category_station_routing csr
      where lower(trim(csr.category)) = lower(v_category);
    end if;
    if v_station is null then v_station := 'cashier'; end if;

    if v_is_custom then
      insert into public.order_logs (
        order_id, table_number, action, reason, actor_email, actor_name, details
      ) values (
        v_order_id,
        v_table,
        'custom_item',
        coalesce(nullif(v_item->>'note', ''), 'Custom item'),
        p_taken_by_email,
        p_taken_by_name,
        jsonb_build_object(
          'item_id',     v_inserted_id,
          'item_name',   v_item->>'name_snapshot',
          'qty',         v_qty,
          'price',       v_price,
          'category',    v_category,
          'station',     v_station,
          'order_type',  v_type,
          'takeaway_no', v_takeaway_no
        )
      );
    end if;

    v_all_ids := array_append(v_all_ids, v_inserted_id);
    v_station_map := jsonb_set(
      v_station_map,
      array[v_station],
      coalesce(v_station_map -> v_station, '[]'::jsonb) || to_jsonb(v_inserted_id),
      true
    );
  end loop;

  if array_length(v_all_ids, 1) > 0 then
    insert into public.print_jobs (order_id, station, kind, payload)
    values (
      v_order_id,
      'cashier',
      'order_summary',
      jsonb_build_object('item_ids', to_jsonb(v_all_ids))
    );
  end if;

  for v_station_key in select jsonb_object_keys(v_station_map)
  loop
    insert into public.print_jobs (order_id, station, kind, payload)
    values (
      v_order_id,
      v_station_key,
      'kitchen',
      jsonb_build_object('item_ids', v_station_map -> v_station_key)
    );
  end loop;

  return jsonb_build_object(
    'order_id',    v_order_id,
    'existing',    v_existing,
    'order_type',  v_type,
    'takeaway_no', v_takeaway_no
  );
end;
$$;

grant execute on function public.send_order(
  integer, jsonb, numeric, numeric, numeric, numeric, numeric, text, text, numeric,
  text, bigint, text, text
) to authenticated;

notify pgrst, 'reload schema';
