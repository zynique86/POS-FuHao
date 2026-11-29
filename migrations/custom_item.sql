-- ============================================================================
--  FUHAO POS — "Custom item" (open item) on the POS menu
--
--  Lets a waiter ring up a dish that isn't on the menu: type a name, price,
--  quantity and note under any category.  The line prints at that
--  category's printer, exactly like a normal item from the same category.
--
--  1) order_items.category   — snapshot of the menu category the line was
--                              ordered under.  Custom lines have no
--                              menu_item_id, so this is how routing,
--                              the kitchen screens and reports know where
--                              they belong.  Filled for every new line.
--     order_items.is_custom  — true for custom (open-price) lines.
--  2) order_logs action 'custom_item' — every custom line is written to the
--     Order Log with who rang it up and the price, so open-price items can
--     be checked later.
--  3) send_order() — saves the two new fields, routes custom lines by their
--     category, and writes the order-log rows, all in the same transaction.
--
--  Safe to re-run.  Until it runs, the app still works: custom lines are
--  saved and print at the Front Kitchen printer (the old fallback), they
--  just aren't routed by category or logged.
-- ============================================================================

alter table public.order_items add column if not exists category  text;
alter table public.order_items add column if not exists is_custom boolean not null default false;

alter table public.order_logs drop constraint if exists order_logs_action_check;
alter table public.order_logs add constraint order_logs_action_check
  check (action in ('remove_order', 'change_table', 'remove_item', 'custom_item'));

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
  p_discount        numeric default 0
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_order_id      bigint;
  v_existing      boolean := false;
  v_item          jsonb;
  v_inserted_id   bigint;
  v_menu_item_id  bigint;
  v_category      text;
  v_is_custom     boolean;
  v_price         numeric;
  v_qty           integer;
  v_station       text;
  v_all_ids       bigint[] := array[]::bigint[];
  v_station_map   jsonb := '{}'::jsonb;
  v_station_key   text;
begin
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'send_order: p_items must be a non-empty JSON array';
  end if;

  select id into v_order_id
  from public.orders
  where table_number = p_table_number
    and paid_at is null
    and status in ('open', 'closed')
  order by created_at desc
  limit 1;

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
        taken_by_email = coalesce(p_taken_by_email, taken_by_email),
        taken_by_name  = coalesce(p_taken_by_name,  taken_by_name)
    where id = v_order_id;
  else
    insert into public.orders (
      table_number, subtotal, service_charge, tax, rounding, total, discount,
      status, taken_by_email, taken_by_name
    ) values (
      p_table_number, p_subtotal, p_service_charge, p_tax, p_rounding, p_total, coalesce(p_discount, 0),
      'open', p_taken_by_email, p_taken_by_name
    )
    returning id into v_order_id;
  end if;

  for v_item in select * from jsonb_array_elements(p_items)
  loop
    v_menu_item_id := nullif(v_item->>'menu_item_id', '')::bigint;
    v_category     := nullif(trim(coalesce(v_item->>'category', '')), '');
    v_is_custom    := coalesce((v_item->>'is_custom')::boolean, false);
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

    -- Category snapshot: what the client sent, else the menu item's category.
    if v_category is null and v_menu_item_id is not null then
      select mi.category into v_category from public.menu_items mi where mi.id = v_menu_item_id;
    end if;

    insert into public.order_items (
      order_id, menu_item_id, name_snapshot, name_zh_snapshot,
      price_at_time, options, note, qty, category, is_custom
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
      v_is_custom
    )
    returning id into v_inserted_id;

    -- Printer station: menu items follow their menu category (as before);
    -- custom lines follow the category they were rung up under.  Unknown
    -- categories fall back to 'cashier' (front kitchen).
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

    -- Audit trail for open-price lines.
    if v_is_custom then
      insert into public.order_logs (
        order_id, table_number, action, reason, actor_email, actor_name, details
      ) values (
        v_order_id,
        p_table_number,
        'custom_item',
        coalesce(nullif(v_item->>'note', ''), 'Custom item'),
        p_taken_by_email,
        p_taken_by_name,
        jsonb_build_object(
          'item_id',   v_inserted_id,
          'item_name', v_item->>'name_snapshot',
          'qty',       v_qty,
          'price',     v_price,
          'category',  v_category,
          'station',   v_station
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
    'order_id', v_order_id,
    'existing', v_existing
  );
end;
$$;

grant execute on function public.send_order(
  integer, jsonb, numeric, numeric, numeric, numeric, numeric, text, text, numeric
) to authenticated;

notify pgrst, 'reload schema';
