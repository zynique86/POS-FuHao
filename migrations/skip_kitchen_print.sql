-- ============================================================================
--  FUHAO POS: per-item "No kitchen ticket"
--
--  Some items are sold but not cooked to order (e.g. the five "Dim sum 点心"
--  price buttons, taken straight from the steamer).  Tick "No kitchen ticket"
--  on the item in Admin > Menu and:
--    * it is still added to the table's order, the bill, the receipt, the
--      customer copy, the totals and the reports, exactly as before;
--    * it is LEFT OFF every station prep ticket (kitchen / front kitchen /
--      bar), so a ticket is not printed for it at all when it is the only
--      item at that station;
--    * it does not show on the kitchen display screens;
--    * removing it from a bill does not print a VOID slip (nothing was cooked
--      from a ticket).
--  Untick it to go back to normal.  Default is off for every item, so nothing
--  changes until someone ticks it.
--
--  Also: "Add to order only" on Take Order (all staff).  For food that was
--  already served, staff add the items to the bill without any ticket:
--  no station ticket, no customer copy, not on the kitchen screens, no VOID
--  slip if removed later.  The lines are marked
--  order_items.added_without_kitchen and Logs shows an "Added, no kitchen"
--  row with the items and who did it.
--
--  The choice is saved on each order line when the order is sent
--  (order_items.skip_kitchen_print), so changing the setting later does not
--  change lines that were already sent.
--
--  Changes: three new columns, one more allowed Logs action, and
--  send_order(), void_order_item() and the menu change log trigger are
--  replaced.  Each function is today's live
--  version with only the lines marked "NEW" added.
--
--  Safe to run more than once.  Run in Supabase -> SQL Editor.
--  The app works before and after this runs.
-- ============================================================================

alter table public.menu_items
  add column if not exists skip_kitchen_print boolean not null default false;

alter table public.order_items
  add column if not exists skip_kitchen_print boolean not null default false;

-- Lines added with "Add to order only" (food already served).
alter table public.order_items
  add column if not exists added_without_kitchen boolean not null default false;

-- Allow the new Logs action 'add_no_kitchen' (same list as today, plus it).
alter table public.order_logs drop constraint if exists order_logs_action_check;
alter table public.order_logs add constraint order_logs_action_check check (action = any (array[
  'remove_order', 'change_table', 'remove_item', 'custom_item', 'discount',
  'refund', 'menu_change', 'settings_change', 'shift_open', 'shift_close',
  'shift_change', 'expense', 'reprint', 'staff_change', 'login', 'logout',
  'pay_out', 'float_correction',
  'add_no_kitchen'
]::text[]));


-- ---------------------------------------------------------------------------
-- send_order: same as live, plus the NEW lines.
-- ---------------------------------------------------------------------------
create or replace function public.send_order(p_table_number integer, p_items jsonb, p_subtotal numeric, p_service_charge numeric, p_tax numeric, p_rounding numeric, p_total numeric, p_taken_by_email text, p_taken_by_name text, p_discount numeric default 0, p_order_type text default 'dine_in'::text, p_order_id bigint default null::bigint, p_customer_name text default null::text, p_customer_phone text default null::text, p_client_ref uuid default null::uuid)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
-- p_subtotal / p_service_charge / p_tax / p_rounding / p_total are accepted
-- for compatibility but ignored: the database recomputes the bill from the
-- saved lines and the shop's tax settings.  p_discount is kept on a NEW order
-- only; an existing order keeps the discount set through apply_discount().
declare
  v_type          text := coalesce(nullif(trim(p_order_type), ''), 'dine_in');
  v_order_id      bigint;
  v_existing      boolean := false;
  v_takeaway_no   integer;
  v_table         integer;
  v_item          jsonb;
  v_inserted_id   bigint;
  v_category_id   integer;
  v_menu_item_id  bigint;
  v_category      text;
  v_is_custom     boolean;
  v_takeaway      boolean;
  v_skip_print    boolean;   -- NEW
  v_add_only      boolean;   -- NEW
  v_any_sent      boolean := false;          -- NEW
  v_add_only_list jsonb := '[]'::jsonb;      -- NEW
  v_price         numeric;
  v_qty           integer;
  v_station       text;
  v_all_ids       bigint[] := array[]::bigint[];
  v_station_map   jsonb := '{}'::jsonb;
  v_station_key   text;
  v_today         date := timezone('Asia/Kuala_Lumpur', now())::date;
  v_settings      public.shop_settings;
  v_order         public.orders;
  v_result        jsonb;
  v_actor_email   text := coalesce(public.fuhao_actor_email(), p_taken_by_email);
  v_actor_name    text := coalesce(p_taken_by_name, public.fuhao_actor_name());
begin
  if auth.uid() is null and not public.fuhao_trusted_writer() then
    raise exception 'send_order: please sign in again';
  end if;

  -- Duplicate protection: the same request key returns the first result.
  if p_client_ref is not null then
    insert into public.request_keys (key, kind) values (p_client_ref, 'send_order')
    on conflict (key) do nothing;
    if not found then
      select result into v_result from public.request_keys where key = p_client_ref;
      if v_result is not null then
        return v_result || jsonb_build_object('duplicate', true);
      end if;
      raise exception 'send_order: this order is still being sent. Please wait a moment.';
    end if;
  end if;

  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'send_order: p_items must be a non-empty JSON array';
  end if;
  if v_type not in ('dine_in', 'takeaway', 'phone') then
    raise exception 'send_order: unknown order type "%"', v_type;
  end if;

  select * into v_settings from public.shop_settings where id = 1;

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
    limit 1
    for update;
  else
    v_table := null;
    if p_order_id is not null then
      select id, takeaway_no into v_order_id, v_takeaway_no
      from public.orders
      where id = p_order_id
        and order_type = v_type
        and paid_at is null
        and status in ('open', 'closed')
      for update;
      if v_order_id is null then
        raise exception 'send_order: order #% is already paid or removed. Start a new order.', p_order_id;
      end if;
    end if;
  end if;

  if v_order_id is not null then
    v_existing := true;
    update public.orders
    set status         = 'open',
        customer_name  = coalesce(nullif(trim(p_customer_name), ''),  customer_name),
        customer_phone = coalesce(nullif(trim(p_customer_phone), ''), customer_phone),
        taken_by_email = coalesce(v_actor_email, taken_by_email),
        taken_by_name  = coalesce(v_actor_name,  taken_by_name),
        -- Re-snapshot the rates the bill is computed with right now.
        sst_pct            = coalesce(v_settings.sst_pct, 0),
        service_charge_pct = case when v_type = 'dine_in' then coalesce(v_settings.service_charge_pct, 0) else 0 end
    where id = v_order_id;
  else
    if v_type = 'takeaway' then
      perform pg_advisory_xact_lock(hashtext('fuhao_takeaway_no'));
      select coalesce(max(takeaway_no), 0) + 1 into v_takeaway_no
      from public.orders
      where takeaway_no is not null
        and timezone('Asia/Kuala_Lumpur', created_at)::date = v_today;
    end if;

    insert into public.orders (
      table_number, order_type, takeaway_no, customer_name, customer_phone,
      subtotal, service_charge, tax, rounding, total, discount,
      status, taken_by_email, taken_by_name, sst_pct, service_charge_pct
    ) values (
      v_table, v_type, v_takeaway_no,
      nullif(trim(p_customer_name), ''), nullif(trim(p_customer_phone), ''),
      0, 0, 0, 0, 0, greatest(0, round(coalesce(p_discount, 0), 2)),
      'open', v_actor_email, v_actor_name,
      coalesce(v_settings.sst_pct, 0),
      case when v_type = 'dine_in' then coalesce(v_settings.service_charge_pct, 0) else 0 end
    )
    returning id into v_order_id;
  end if;

  for v_item in select * from jsonb_array_elements(p_items)
  loop
    v_menu_item_id := nullif(v_item->>'menu_item_id', '')::bigint;
    v_category     := nullif(trim(coalesce(v_item->>'category', '')), '');
    v_is_custom    := coalesce((v_item->>'is_custom')::boolean, false);
    v_takeaway     := v_type in ('takeaway', 'phone') or coalesce((v_item->>'takeaway')::boolean, false);
    v_price        := round((v_item->>'price_at_time')::numeric, 2);
    v_qty          := (v_item->>'qty')::integer;

    if v_qty is null or v_qty < 1 then
      raise exception 'send_order: "%" needs a quantity of at least 1', v_item->>'name_snapshot';
    end if;
    if v_price is null or v_price < 0 then
      raise exception 'send_order: "%" has no valid price', v_item->>'name_snapshot';
    end if;

    if v_is_custom then
      if nullif(trim(coalesce(v_item->>'name_snapshot', '')), '') is null then
        raise exception 'send_order: custom item needs a name';
      end if;
      if v_price <= 0 then
        raise exception 'send_order: custom item "%" needs a price above RM 0', v_item->>'name_snapshot';
      end if;
      v_menu_item_id := null;
    end if;

    if v_category is null and v_menu_item_id is not null then
      select mi.category into v_category from public.menu_items mi where mi.id = v_menu_item_id;
    end if;

    -- NEW: read from the menu item in the database (not from the app), so the
    -- setting works the same from every POS screen.  Custom items always print.
    -- NEW: "Add to order only" line (food already served).  Any staff.
    v_add_only := coalesce((v_item->>'add_only')::boolean, false);

    v_skip_print := v_add_only;
    if v_menu_item_id is not null and not v_add_only then
      select coalesce(mi.skip_kitchen_print, false) into v_skip_print
      from public.menu_items mi where mi.id = v_menu_item_id;
      v_skip_print := coalesce(v_skip_print, false);
    end if;

    insert into public.order_items (
      order_id, menu_item_id, name_snapshot, name_zh_snapshot,
      price_at_time, options, note, qty, category, is_custom, takeaway,
      skip_kitchen_print, added_without_kitchen   -- NEW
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
      v_takeaway,
      v_skip_print,        -- NEW
      v_add_only           -- NEW
    )
    returning id, category_id into v_inserted_id, v_category_id;

    -- Route by the line's category id (set by the order_items_category_id
    -- trigger from the menu item, or from the typed category for a custom
    -- item).  No id = unknown category = front kitchen, as before.
    v_station := null;
    if v_category_id is not null then
      select csr.station into v_station
      from public.category_station_routing csr
      where csr.id = v_category_id;
    end if;
    if v_station is null then v_station := 'cashier'; end if;

    if v_is_custom then
      insert into public.order_logs (
        order_id, table_number, action, reason, actor_email, actor_name, details
      ) values (
        v_order_id, v_table, 'custom_item',
        coalesce(nullif(v_item->>'note', ''), 'Custom item'),
        v_actor_email, v_actor_name,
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

    -- NEW: lines added with "Add to order only" are logged, not printed.
    if v_add_only then
      v_add_only_list := v_add_only_list || jsonb_build_object(
        'item_id', v_inserted_id,
        'item_name', concat_ws(' ', v_item->>'name_snapshot', nullif(v_item->>'name_zh_snapshot', '')),
        'qty', v_qty,
        'price', v_price
      );
    else
      v_any_sent := true;
    end if;

    -- Every line is on the customer copy (order summary) ...
    v_all_ids := array_append(v_all_ids, v_inserted_id);
    -- ... but a "No kitchen ticket" line is left off the station ticket. NEW
    if not v_skip_print then
      v_station_map := jsonb_set(
        v_station_map,
        array[v_station],
        coalesce(v_station_map -> v_station, '[]'::jsonb) || to_jsonb(v_inserted_id),
        true
      );
    end if;
  end loop;

  v_order := public.fuhao_recompute_order(v_order_id);

  -- NEW: no customer copy when every line was "Add to order only".
  if array_length(v_all_ids, 1) > 0 and v_any_sent then
    insert into public.print_jobs (order_id, station, kind, payload)
    values (v_order_id, 'cashier', 'order_summary', jsonb_build_object('item_ids', to_jsonb(v_all_ids)));
  end if;

  -- NEW: one Logs row for the lines added without the kitchen.
  if jsonb_array_length(v_add_only_list) > 0 then
    insert into public.order_logs (
      order_id, table_number, action, reason, actor_email, actor_name, details
    ) values (
      v_order_id, v_table, 'add_no_kitchen',
      (select string_agg((e->>'qty') || '× ' || (e->>'item_name'), ', ')
         from jsonb_array_elements(v_add_only_list) e),
      v_actor_email, v_actor_name,
      jsonb_build_object('items', v_add_only_list, 'order_type', v_type, 'takeaway_no', v_takeaway_no)
    );
  end if;

  -- A station with no lines left gets no ticket at all.
  for v_station_key in select jsonb_object_keys(v_station_map)
  loop
    insert into public.print_jobs (order_id, station, kind, payload)
    values (v_order_id, v_station_key, 'kitchen', jsonb_build_object('item_ids', v_station_map -> v_station_key));
  end loop;

  v_result := jsonb_build_object(
    'order_id',    v_order_id,
    'existing',    v_existing,
    'order_type',  v_type,
    'takeaway_no', v_order.takeaway_no,
    'order_no',    v_order.order_no,
    'total',       v_order.total
  );

  if p_client_ref is not null then
    update public.request_keys set result = v_result where key = p_client_ref;
  end if;

  return v_result;
end;
$function$;


-- ---------------------------------------------------------------------------
-- void_order_item: same as live, but no VOID slip for a "No kitchen ticket"
-- line (the kitchen never got a ticket for it).
-- ---------------------------------------------------------------------------
create or replace function public.void_order_item(p_item_id bigint, p_reason text, p_item_label text default null::text)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_item    public.order_items;
  v_order   public.orders;
  v_reason  text := nullif(trim(coalesce(p_reason, '')), '');
  v_station text;
  v_paid    numeric;
begin
  if auth.uid() is null and not public.fuhao_trusted_writer() then
    raise exception 'void_order_item: please sign in again';
  end if;
  if v_reason is null then
    raise exception 'A reason is required to remove an item';
  end if;

  select * into v_item from public.order_items where id = p_item_id;
  if v_item.id is null then
    raise exception 'Item % not found', p_item_id;
  end if;
  select * into v_order from public.orders where id = v_item.order_id for update;
  if v_order.paid_at is not null or v_order.status in ('void', 'refunded') then
    raise exception 'This order is already settled. Refund it instead.';
  end if;
  select coalesce(sum(amount), 0) into v_paid from public.payments
  where order_id = v_order.id and status = 'succeeded';
  if v_paid > 0 then
    raise exception 'Part of this bill is already paid, so items can''t be removed now.';
  end if;

  update public.order_items
  set voided_at = now(), void_reason = v_reason, voided_by = coalesce(public.fuhao_actor_email(), 'staff')
  where id = p_item_id and voided_at is null
  returning * into v_item;
  if v_item.id is null then
    raise exception 'This item was already removed';
  end if;

  v_order := public.fuhao_recompute_order(v_order.id);

  -- By category id first (survives a rename), then the old name match for
  -- lines that have no id.
  select csr.station into v_station
  from public.category_station_routing csr
  where csr.id = v_item.category_id;
  if v_station is null then
    select csr.station into v_station
    from public.category_station_routing csr
    where lower(trim(csr.category)) = lower(trim(coalesce(
      v_item.category,
      (select mi.category from public.menu_items mi where mi.id = v_item.menu_item_id),
      ''
    )));
  end if;
  v_station := coalesce(v_station, 'cashier');

  -- NEW: no VOID slip for a line that never had a kitchen ticket.
  if not coalesce(v_item.skip_kitchen_print, false) then
    insert into public.print_jobs (order_id, kind, station, payload)
    values (v_order.id, 'void', v_station, jsonb_build_object('item_id', p_item_id, 'reason', v_reason));
  end if;

  insert into public.order_logs (order_id, table_number, action, reason, actor_email, actor_name, details)
  values (
    v_order.id, v_order.table_number, 'remove_item', v_reason,
    public.fuhao_actor_email(), public.fuhao_actor_name(),
    jsonb_build_object(
      'item_id', p_item_id,
      'item_name', coalesce(nullif(trim(p_item_label), ''), v_item.name_snapshot),
      'qty', v_item.qty,
      'price', v_item.price_at_time
    )
  );

  return jsonb_build_object('order_id', v_order.id, 'total', v_order.total);
end;
$function$;


-- ---------------------------------------------------------------------------
-- Menu change log: same as live, plus a line when "No kitchen ticket" is
-- switched on or off, so Logs shows who changed it.
-- ---------------------------------------------------------------------------
create or replace function public.fuhao_menu_items_audit()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_changes jsonb := '{}'::jsonb;
  v_summary text;
begin
  if tg_op = 'DELETE' then
    if exists (select 1 from public.order_items where menu_item_id = old.id)
       or exists (select 1 from public.restock_requests where menu_item_id = old.id) then
      raise exception '"%" has sales or restock history, so it can''t be deleted. Archive it instead.', old.name_en;
    end if;
    insert into public.order_logs (action, reason, actor_email, actor_name, details)
    values ('menu_change', 'Deleted ' || old.name_en || ' (never sold)',
            public.fuhao_actor_email(), public.fuhao_actor_name(),
            jsonb_build_object('item_id', old.id, 'item_name', old.name_en, 'change', 'deleted', 'price', old.price));
    return old;
  end if;

  if tg_op = 'INSERT' then
    insert into public.order_logs (action, reason, actor_email, actor_name, details)
    values ('menu_change', 'Added ' || new.name_en || ' at RM ' || to_char(new.price, 'FM999990.00'),
            public.fuhao_actor_email(), public.fuhao_actor_name(),
            jsonb_build_object('item_id', new.id, 'item_name', new.name_en, 'change', 'added', 'price', new.price));
    return new;
  end if;

  if new.price is distinct from old.price then
    v_changes := v_changes || jsonb_build_object('price', jsonb_build_object('from', old.price, 'to', new.price));
  end if;
  if new.price_cold is distinct from old.price_cold then
    v_changes := v_changes || jsonb_build_object('price_cold', jsonb_build_object('from', old.price_cold, 'to', new.price_cold));
  end if;
  if new.portion_sizes is distinct from old.portion_sizes then
    v_changes := v_changes || jsonb_build_object('portion_sizes', jsonb_build_object('from', old.portion_sizes, 'to', new.portion_sizes));
  end if;
  if new.options_available is distinct from old.options_available then
    v_changes := v_changes || jsonb_build_object('add_ons', jsonb_build_object('from', old.options_available, 'to', new.options_available));
  end if;
  if new.share_discount is distinct from old.share_discount then
    v_changes := v_changes || jsonb_build_object('share_discount', jsonb_build_object('from', old.share_discount, 'to', new.share_discount));
  end if;
  if new.archived_at is distinct from old.archived_at then
    v_changes := v_changes || jsonb_build_object('archived', jsonb_build_object('from', old.archived_at is not null, 'to', new.archived_at is not null));
  end if;
  -- NEW
  if new.skip_kitchen_print is distinct from old.skip_kitchen_print then
    v_changes := v_changes || jsonb_build_object('no_kitchen_ticket', jsonb_build_object('from', old.skip_kitchen_print, 'to', new.skip_kitchen_print));
  end if;

  if v_changes = '{}'::jsonb then
    return new;
  end if;

  v_summary := case
    when v_changes ? 'archived' and new.archived_at is not null then 'Archived ' || new.name_en
    when v_changes ? 'archived' then 'Restored ' || new.name_en
    when v_changes ? 'price' then new.name_en || ' price RM ' || to_char(old.price, 'FM999990.00') || ' → RM ' || to_char(new.price, 'FM999990.00')
    else new.name_en || ' ' || (select string_agg(replace(k, '_', ' '), ', ') from jsonb_object_keys(v_changes) k) || ' changed'
  end;

  insert into public.order_logs (action, reason, actor_email, actor_name, details)
  values ('menu_change', v_summary, public.fuhao_actor_email(), public.fuhao_actor_name(),
          jsonb_build_object('item_id', new.id, 'item_name', new.name_en, 'change', 'edited', 'changes', v_changes));
  return new;
end;
$function$;

notify pgrst, 'reload schema';
