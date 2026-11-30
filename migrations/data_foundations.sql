-- Data foundations before launch (2026-11-30)
-- ---------------------------------------------------------------------------
-- Locks in the parts of the data model that are hard to change once real
-- sales exist.  Safe to run once on the live database; existing orders,
-- payments and reports keep their numbers.
--
--  1. Tax snapshot     orders.sst_pct / service_charge_pct are saved with every
--                      order, so changing Settings never re-prices old bills.
--                      Order totals are now computed in the database from the
--                      saved lines (fuhao_recompute_order), not trusted from
--                      the browser.
--  2. Cash rounding    5 sen rounding applies to CASH payments only (Bank
--                      Negara rule, Zynique's choice 2026-11-30).  Card / QR /
--                      e-wallet pay the exact amount.  The rounding of each cash
--                      payment is saved on the payment (payments.rounding) and
--                      added to orders.rounding / orders.total, so
--                      orders.total is always "money actually collected" and
--                      SUM(payments.amount) = orders.total, as before.
--  3. Archive          menu_items.archived_at.  A menu item that was ever sold
--                      or restocked can't be deleted any more, only archived.
--  4. Audit            who + why on discounts, refunds, item voids, payments,
--                      menu price changes and tax / rounding setting changes.
--                      order_logs can't be edited or deleted by app users.
--  5. Payments         one row per payment (already) + who recorded it; refunds
--                      now reverse each original payment method separately, so
--                      a split bill refunds cash to cash and card to card.
--  6. Order types      'phone' joins 'dine_in' and 'takeaway' (P-001 numbers).
--  7. Duplicates       send_order / record_payment take a client request key;
--                      a retried or double-tapped request returns the first
--                      result instead of creating a second order or payment.
--  8. Receipt numbers  orders.receipt_no: one gapless running number, given
--                      when an order is fully paid (separate from D-/T- numbers).
--  9. Lockdown         money fields on orders, prices on order lines and
--                      payments can only change through the RPCs below.  App
--                      users can't DELETE orders, items, payments, logs, Z
--                      reports or shifts.  Signed-out visitors can no longer
--                      read orders or payments.  Expenses are admin-only.
--
-- Business day stays at midnight Asia/Kuala_Lumpur (Zynique's choice
-- 2026-11-30).
-- ---------------------------------------------------------------------------

begin;

-- ── 0. Helpers ─────────────────────────────────────────────────────────────

create or replace function public.fuhao_actor_email()
returns text language sql stable set search_path = public as $$
  select nullif(lower(coalesce(auth.jwt() ->> 'email', '')), '');
$$;

create or replace function public.fuhao_actor_name()
returns text language sql stable set search_path = public as $$
  select coalesce(
    nullif(trim(auth.jwt() -> 'user_metadata' ->> 'name'), ''),
    nullif(split_part(coalesce(auth.jwt() ->> 'email', ''), '@', 1), '')
  );
$$;

-- True inside a SECURITY DEFINER RPC below (they run as the table owner) or
-- for the printer service / dashboard (service_role / postgres).
create or replace function public.fuhao_trusted_writer()
returns boolean language sql stable set search_path = public as $$
  select current_user in ('postgres', 'supabase_admin', 'service_role')
      or coalesce(auth.role(), '') = 'service_role';
$$;

-- ── 1. Columns ─────────────────────────────────────────────────────────────

alter table public.orders
  add column if not exists sst_pct            numeric,
  add column if not exists service_charge_pct numeric,
  add column if not exists discounted_by      text,
  add column if not exists discounted_at      timestamptz,
  add column if not exists receipt_no         bigint,
  add column if not exists business_date      date
    generated always as ((timezone('Asia/Kuala_Lumpur', created_at))::date) stored;

create unique index if not exists orders_receipt_no_key
  on public.orders (receipt_no) where receipt_no is not null;
create index if not exists orders_business_date_idx on public.orders (business_date);

alter table public.payments
  add column if not exists rounding    numeric not null default 0,
  add column if not exists recorded_by text default public.fuhao_actor_email(),
  add column if not exists business_date date
    generated always as ((timezone('Asia/Kuala_Lumpur', created_at))::date) stored;

create index if not exists payments_business_date_idx on public.payments (business_date);

alter table public.menu_items
  add column if not exists archived_at timestamptz,
  add column if not exists archived_by text;

alter table public.shop_settings
  add column if not exists company_reg_no text not null default '';

-- Receipt counter: one row, bumped under its row lock inside record_payment,
-- so numbers are gapless (a rolled-back payment rolls the number back too).
create table if not exists public.receipt_counter (
  id      integer primary key default 1 check (id = 1),
  last_no bigint  not null default 0
);
insert into public.receipt_counter (id, last_no) values (1, 0) on conflict (id) do nothing;
alter table public.receipt_counter enable row level security;

-- Request keys for duplicate protection (send_order / record_payment).
create table if not exists public.request_keys (
  key        uuid primary key,
  kind       text not null,
  result     jsonb,
  created_at timestamptz not null default now()
);
alter table public.request_keys enable row level security;

-- ── 2. Order types: add 'phone' ───────────────────────────────────────────

alter table public.orders drop constraint if exists orders_order_type_check;
alter table public.orders add constraint orders_order_type_check
  check (order_type in ('dine_in', 'takeaway', 'phone'));

alter table public.orders drop constraint if exists orders_table_for_dine_in_check;
alter table public.orders add constraint orders_table_for_dine_in_check
  check (order_type <> 'dine_in' or table_number is not null);

-- ── 3. Payment methods + order log actions ────────────────────────────────

alter table public.payments drop constraint if exists payments_method_check;
alter table public.payments add constraint payments_method_check
  check (method in ('cash', 'card', 'duitnow_qr', 'ewallet', 'bank_transfer', 'other'));

alter table public.order_logs drop constraint if exists order_logs_action_check;
alter table public.order_logs add constraint order_logs_action_check
  check (action in (
    'remove_order', 'change_table', 'remove_item', 'custom_item',
    'discount', 'refund', 'menu_change', 'settings_change'
  ));

-- ── 4. Category snapshot backfill on old order lines ─────────────────────
-- New lines already save their category.  Old lines whose menu item still
-- exists get its current category; lines whose menu row was deleted get the
-- category of a current item with exactly the same English name.

update public.order_items oi
set category = mi.category
from public.menu_items mi
where oi.category is null and oi.menu_item_id = mi.id;

update public.order_items oi
set category = m.category
from (
  select lower(trim(name_en)) as k, min(category) as category
  from public.menu_items
  group by 1
  having count(distinct category) = 1
) m
where oi.category is null
  and oi.menu_item_id is null
  and lower(trim(oi.name_snapshot)) = m.k;

-- ── 5. Recompute an order's money from its saved lines ───────────────────

create or replace function public.fuhao_recompute_order(p_order_id bigint)
returns public.orders
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order    public.orders;
  v_settings public.shop_settings;
  v_sub      numeric;
  v_svc_pct  numeric;
  v_sst_pct  numeric;
  v_svc      numeric;
  v_tax      numeric;
  v_disc     numeric;
  v_gross    numeric;
  v_rounding numeric;
begin
  select * into v_order from public.orders where id = p_order_id for update;
  if v_order.id is null then
    raise exception 'Order % not found', p_order_id;
  end if;
  select * into v_settings from public.shop_settings where id = 1;

  v_svc_pct := coalesce(v_order.service_charge_pct,
                        case when v_order.order_type = 'dine_in'
                             then coalesce(v_settings.service_charge_pct, 0) else 0 end);
  v_sst_pct := coalesce(v_order.sst_pct, coalesce(v_settings.sst_pct, 0));

  select round(coalesce(sum(price_at_time * qty), 0), 2) into v_sub
  from public.order_items
  where order_id = p_order_id and voided_at is null;

  v_svc   := round(v_sub * v_svc_pct / 100, 2);
  v_tax   := round((v_sub + v_svc) * v_sst_pct / 100, 2);
  v_disc  := greatest(0, least(round(coalesce(v_order.discount, 0), 2), v_sub + v_svc + v_tax));
  v_gross := greatest(0, round(v_sub + v_svc + v_tax - v_disc, 2));

  -- Rounding only comes from cash payments already taken on this order.
  select coalesce(sum(rounding), 0) into v_rounding
  from public.payments
  where order_id = p_order_id and status = 'succeeded';

  update public.orders
  set subtotal           = v_sub,
      service_charge     = v_svc,
      tax                = v_tax,
      discount           = v_disc,
      discount_reason    = case when v_disc > 0 then discount_reason else null end,
      rounding           = v_rounding,
      total              = v_gross + v_rounding,
      sst_pct            = v_sst_pct,
      service_charge_pct = v_svc_pct
  where id = p_order_id
  returning * into v_order;

  return v_order;
end;
$$;
revoke all on function public.fuhao_recompute_order(bigint) from public, anon, authenticated;

-- ── 6. send_order: phone type, tax snapshot, server totals, request key ──

do $$
begin
  if exists (
    select 1 where to_regprocedure('public.send_order(integer, jsonb, numeric, numeric, numeric, numeric, numeric, text, text, numeric, text, bigint, text, text)') is not null
  ) then
    alter function public.send_order(integer, jsonb, numeric, numeric, numeric, numeric, numeric, text, text, numeric, text, bigint, text, text)
      rename to send_order_before_foundations;
    revoke execute on function public.send_order_before_foundations(integer, jsonb, numeric, numeric, numeric, numeric, numeric, text, text, numeric, text, bigint, text, text)
      from public, anon, authenticated;
  end if;
end $$;

create or replace function public.send_order(
  p_table_number   integer,
  p_items          jsonb,
  p_subtotal       numeric,
  p_service_charge numeric,
  p_tax            numeric,
  p_rounding       numeric,
  p_total          numeric,
  p_taken_by_email text,
  p_taken_by_name  text,
  p_discount       numeric default 0,
  p_order_type     text    default 'dine_in',
  p_order_id       bigint  default null,
  p_customer_name  text    default null,
  p_customer_phone text    default null,
  p_client_ref     uuid    default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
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

    v_all_ids := array_append(v_all_ids, v_inserted_id);
    v_station_map := jsonb_set(
      v_station_map,
      array[v_station],
      coalesce(v_station_map -> v_station, '[]'::jsonb) || to_jsonb(v_inserted_id),
      true
    );
  end loop;

  v_order := public.fuhao_recompute_order(v_order_id);

  if array_length(v_all_ids, 1) > 0 then
    insert into public.print_jobs (order_id, station, kind, payload)
    values (v_order_id, 'cashier', 'order_summary', jsonb_build_object('item_ids', to_jsonb(v_all_ids)));
  end if;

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
$$;
revoke all on function public.send_order(integer, jsonb, numeric, numeric, numeric, numeric, numeric, text, text, numeric, text, bigint, text, text, uuid) from public, anon;
grant execute on function public.send_order(integer, jsonb, numeric, numeric, numeric, numeric, numeric, text, text, numeric, text, bigint, text, text, uuid) to authenticated;

-- ── 7. record_payment: cash-only rounding, receipt no, who, request key ──

do $$
begin
  if exists (
    select 1 where to_regprocedure('public.record_payment(bigint, text, numeric, numeric, numeric)') is not null
  ) then
    alter function public.record_payment(bigint, text, numeric, numeric, numeric)
      rename to record_payment_before_foundations;
    revoke execute on function public.record_payment_before_foundations(bigint, text, numeric, numeric, numeric)
      from public, anon, authenticated;
  end if;
end $$;

create or replace function public.record_payment(
  p_order_id     bigint,
  p_method       text,
  p_amount       numeric,           -- part of the bill this payment settles (exact sen)
  p_received     numeric,           -- cash handed over (cash only)
  p_change_given numeric default null, -- ignored: the database works out change
  p_client_ref   uuid    default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order      public.orders;
  v_round5     boolean;
  v_paid_sum   numeric;
  v_remaining  numeric;
  v_portion    numeric;
  v_charge     numeric;
  v_rounding   numeric := 0;
  v_received   numeric;
  v_change     numeric := 0;
  v_receipt_no bigint;
  v_result     jsonb;
  v_method     text := lower(trim(coalesce(p_method, '')));
begin
  if auth.uid() is null and not public.fuhao_trusted_writer() then
    raise exception 'record_payment: please sign in again';
  end if;

  if p_client_ref is not null then
    insert into public.request_keys (key, kind) values (p_client_ref, 'record_payment')
    on conflict (key) do nothing;
    if not found then
      select result into v_result from public.request_keys where key = p_client_ref;
      if v_result is not null then
        return v_result || jsonb_build_object('duplicate', true);
      end if;
      raise exception 'record_payment: this payment is still being saved. Please wait a moment.';
    end if;
  end if;

  if v_method not in ('cash', 'card', 'duitnow_qr', 'ewallet', 'bank_transfer', 'other') then
    raise exception 'record_payment: unknown payment method "%"', p_method;
  end if;

  select * into v_order from public.orders where id = p_order_id for update;
  if v_order.id is null then
    raise exception 'record_payment: order % not found', p_order_id;
  end if;
  if v_order.paid_at is not null then
    raise exception 'record_payment: order % is already paid', p_order_id;
  end if;
  if v_order.status in ('void', 'refunded') then
    raise exception 'record_payment: order % is % and cannot take payment', p_order_id, v_order.status;
  end if;

  select coalesce(sum(amount), 0) into v_paid_sum
  from public.payments where order_id = p_order_id and status = 'succeeded';
  v_remaining := round(v_order.total - v_paid_sum, 2);
  if v_remaining <= 0 then
    raise exception 'record_payment: order % has nothing left to pay', p_order_id;
  end if;

  v_portion := round(coalesce(p_amount, 0), 2);
  if v_portion <= 0 then
    raise exception 'record_payment: amount must be above RM 0';
  end if;
  v_portion := least(v_portion, v_remaining);

  select coalesce(round_to_5_sen, true) into v_round5 from public.shop_settings where id = 1;

  if v_method = 'cash' and coalesce(v_round5, true) then
    v_charge   := round(round(v_portion * 20) / 20, 2);
    v_rounding := round(v_charge - v_portion, 2);
  else
    v_charge := v_portion;
  end if;

  if v_method = 'cash' then
    v_received := round(coalesce(p_received, v_charge), 2);
    if v_received + 0.001 < v_charge then
      raise exception 'record_payment: cash received RM % is less than RM % due', v_received, v_charge;
    end if;
    v_change := round(v_received - v_charge, 2);
  else
    v_received := v_charge;
  end if;

  insert into public.payments (order_id, method, amount, received, change_given, status, rounding, recorded_by)
  values (p_order_id, v_method, v_charge, v_received, v_change, 'succeeded', v_rounding, public.fuhao_actor_email());

  if v_rounding <> 0 then
    update public.orders
    set rounding = coalesce(rounding, 0) + v_rounding,
        total    = total + v_rounding
    where id = p_order_id
    returning * into v_order;
  end if;

  v_paid_sum := v_paid_sum + v_charge;

  if v_paid_sum + 0.001 >= v_order.total then
    update public.receipt_counter set last_no = last_no + 1 where id = 1
    returning last_no into v_receipt_no;

    update public.orders
    set paid_at        = now(),
        payment_method = v_method,
        status         = 'paid',
        receipt_no     = v_receipt_no
    where id = p_order_id;

    insert into public.print_jobs (order_id, kind, station, payload)
    values (p_order_id, 'receipt', 'cashier', jsonb_build_object('reprint', false));

    v_result := jsonb_build_object(
      'paid', true, 'remaining', 0, 'amount', v_charge, 'rounding', v_rounding,
      'change', v_change, 'receipt_no', v_receipt_no
    );
  else
    v_result := jsonb_build_object(
      'paid', false, 'remaining', round(v_order.total - v_paid_sum, 2),
      'amount', v_charge, 'rounding', v_rounding, 'change', v_change
    );
  end if;

  if p_client_ref is not null then
    update public.request_keys set result = v_result where key = p_client_ref;
  end if;
  return v_result;
end;
$$;
revoke all on function public.record_payment(bigint, text, numeric, numeric, numeric, uuid) from public, anon;
grant execute on function public.record_payment(bigint, text, numeric, numeric, numeric, uuid) to authenticated;

-- ── 8. apply_discount: reason + who, logged ──────────────────────────────

create or replace function public.apply_discount(p_order_id bigint, p_mode text, p_value numeric, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order    public.orders;
  v_gross    numeric;
  v_discount numeric;
  v_reason   text := nullif(trim(coalesce(p_reason, '')), '');
  v_paid     numeric;
begin
  if auth.uid() is null and not public.fuhao_trusted_writer() then
    raise exception 'apply_discount: please sign in again';
  end if;

  select * into v_order from public.orders where id = p_order_id for update;
  if v_order.id is null then
    raise exception 'apply_discount: order % not found', p_order_id;
  end if;
  if v_order.paid_at is not null or v_order.status in ('void', 'refunded') then
    raise exception 'apply_discount: order % is already settled', p_order_id;
  end if;
  select coalesce(sum(amount), 0) into v_paid from public.payments
  where order_id = p_order_id and status = 'succeeded';
  if v_paid > 0 then
    raise exception 'apply_discount: part of this bill is already paid. Change the discount before taking payment.';
  end if;

  v_gross := round(coalesce(v_order.subtotal, 0) + coalesce(v_order.service_charge, 0) + coalesce(v_order.tax, 0), 2);
  if p_mode = 'pct' then
    v_discount := round(v_gross * coalesce(p_value, 0) / 100, 2);
  else
    v_discount := round(coalesce(p_value, 0), 2);
  end if;
  v_discount := greatest(0, least(v_discount, v_gross));

  if v_discount > 0 and v_reason is null then
    raise exception 'apply_discount: a reason is required for a discount';
  end if;

  update public.orders
  set discount        = v_discount,
      discount_reason = case when v_discount > 0 then v_reason else null end,
      discounted_by   = public.fuhao_actor_email(),
      discounted_at   = now()
  where id = p_order_id;

  v_order := public.fuhao_recompute_order(p_order_id);

  insert into public.order_logs (order_id, table_number, action, reason, actor_email, actor_name, details)
  values (
    p_order_id, v_order.table_number, 'discount',
    coalesce(v_reason, 'Discount removed'),
    public.fuhao_actor_email(), public.fuhao_actor_name(),
    jsonb_build_object('mode', p_mode, 'value', p_value, 'amount', v_discount, 'total', v_order.total)
  );

  return jsonb_build_object('discount', v_order.discount, 'total', v_order.total, 'rounding', v_order.rounding);
end;
$$;
revoke all on function public.apply_discount(bigint, text, numeric, text) from public, anon;
grant execute on function public.apply_discount(bigint, text, numeric, text) to authenticated;

-- ── 9. refund_order: reverse each payment method separately ──────────────

create or replace function public.refund_order(p_order_id bigint, p_reason text, p_by text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order  public.orders;
  v_reason text := nullif(trim(coalesce(p_reason, '')), '');
  v_by     text := coalesce(public.fuhao_actor_email(), p_by);
begin
  if auth.uid() is null and not public.fuhao_trusted_writer() then
    raise exception 'refund_order: please sign in again';
  end if;
  if v_reason is null then
    raise exception 'refund_order: a reason is required';
  end if;

  update public.orders
  set status        = 'refunded',
      refunded_at   = now(),
      refund_reason = v_reason,
      refunded_by   = v_by
  where id = p_order_id
    and status <> 'refunded'
    and paid_at is not null
  returning * into v_order;

  if v_order.id is null then
    raise exception 'refund_order: order % is already refunded or was never paid', p_order_id;
  end if;

  -- One negative row per original method: the original payments stay as
  -- they were, and cash / card / QR each net to zero for this order.
  insert into public.payments (order_id, method, amount, received, change_given, status, rounding, recorded_by)
  select p_order_id, method, -sum(amount), -sum(amount), 0, 'refunded', -sum(rounding), v_by
  from public.payments
  where order_id = p_order_id and status = 'succeeded'
  group by method
  having sum(amount) <> 0;

  insert into public.print_jobs (order_id, kind, station, payload)
  values (p_order_id, 'refund', 'cashier', jsonb_build_object('reason', v_reason, 'by', v_by, 'amount', v_order.total));

  insert into public.order_logs (order_id, table_number, action, reason, actor_email, actor_name, details)
  values (
    p_order_id, v_order.table_number, 'refund', v_reason, v_by, public.fuhao_actor_name(),
    jsonb_build_object('amount', v_order.total, 'receipt_no', v_order.receipt_no)
  );

  return jsonb_build_object('order_id', p_order_id, 'amount', v_order.total, 'method', v_order.payment_method);
end;
$$;
revoke all on function public.refund_order(bigint, text, text) from public, anon;
grant execute on function public.refund_order(bigint, text, text) to authenticated;

-- ── 10. void_order_item: one atomic step for "Remove item" ──────────────

create or replace function public.void_order_item(p_item_id bigint, p_reason text, p_item_label text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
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

  select csr.station into v_station
  from public.category_station_routing csr
  where lower(trim(csr.category)) = lower(trim(coalesce(
    v_item.category,
    (select mi.category from public.menu_items mi where mi.id = v_item.menu_item_id),
    ''
  )));
  v_station := coalesce(v_station, 'cashier');

  insert into public.print_jobs (order_id, kind, station, payload)
  values (v_order.id, 'void', v_station, jsonb_build_object('item_id', p_item_id, 'reason', v_reason));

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
$$;
revoke all on function public.void_order_item(bigint, text, text) from public, anon;
grant execute on function public.void_order_item(bigint, text, text) to authenticated;

-- ── 11. Guards: money only changes through the RPCs above ────────────────

create or replace function public.fuhao_guard_orders()
returns trigger language plpgsql set search_path = public as $$
begin
  if public.fuhao_trusted_writer() then
    return new;
  end if;
  if (new.subtotal, new.service_charge, new.tax, new.rounding, new.discount, new.total,
      new.discount_reason, new.discounted_by, new.discounted_at,
      new.payment_method, new.paid_at, new.receipt_no,
      new.refunded_at, new.refund_reason, new.refunded_by,
      new.sst_pct, new.service_charge_pct,
      new.order_type, new.order_no, new.takeaway_no, new.created_at)
     is distinct from
     (old.subtotal, old.service_charge, old.tax, old.rounding, old.discount, old.total,
      old.discount_reason, old.discounted_by, old.discounted_at,
      old.payment_method, old.paid_at, old.receipt_no,
      old.refunded_at, old.refund_reason, old.refunded_by,
      old.sst_pct, old.service_charge_pct,
      old.order_type, old.order_no, old.takeaway_no, old.created_at)
  then
    raise exception 'Bill amounts and payments can only be changed from the Cashier screen';
  end if;
  if new.status is distinct from old.status then
    if new.status in ('paid', 'refunded') or old.status in ('paid', 'refunded') then
      raise exception 'Payment status can only be changed by taking payment or refunding';
    end if;
    if new.status = 'void' and exists (
      select 1 from public.payments where order_id = old.id and status = 'succeeded'
    ) then
      raise exception 'This order already has a payment recorded. Refund it instead of removing it.';
    end if;
  end if;
  return new;
end;
$$;
drop trigger if exists orders_guard on public.orders;
create trigger orders_guard before update on public.orders
  for each row execute function public.fuhao_guard_orders();

create or replace function public.fuhao_guard_order_items()
returns trigger language plpgsql set search_path = public as $$
begin
  if public.fuhao_trusted_writer() then
    return new;
  end if;
  if tg_op = 'INSERT' then
    raise exception 'Order lines can only be added by sending an order from the POS';
  end if;
  if (new.order_id, new.menu_item_id, new.name_snapshot, new.price_at_time, new.qty,
      new.voided_at, new.void_reason, new.voided_by, new.is_custom, new.takeaway, new.created_at)
     is distinct from
     (old.order_id, old.menu_item_id, old.name_snapshot, old.price_at_time, old.qty,
      old.voided_at, old.void_reason, old.voided_by, old.is_custom, old.takeaway, old.created_at)
  then
    raise exception 'Order lines can only be changed with Remove item on the Cashier screen';
  end if;
  return new;
end;
$$;
drop trigger if exists order_items_guard on public.order_items;
create trigger order_items_guard before insert or update on public.order_items
  for each row execute function public.fuhao_guard_order_items();

-- ── 12. Menu: archive instead of delete, and log price changes ───────────

create or replace function public.fuhao_menu_items_audit()
returns trigger language plpgsql security definer set search_path = public as $$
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
$$;
drop trigger if exists menu_items_audit on public.menu_items;
create trigger menu_items_audit after insert or update on public.menu_items
  for each row execute function public.fuhao_menu_items_audit();
drop trigger if exists menu_items_no_delete_with_history on public.menu_items;
create trigger menu_items_no_delete_with_history before delete on public.menu_items
  for each row execute function public.fuhao_menu_items_audit();

-- Categories: archived items still belong to their category (old orders
-- point at it), so say so when a category can't be deleted.
create or replace function public.delete_menu_category(p_key text)
returns void
language plpgsql
set search_path = public
as $$
declare
  v_key text := lower(trim(coalesce(p_key, '')));
  v_count integer;
  v_archived integer;
begin
  if not public.is_admin() then
    raise exception 'Only admins can change categories';
  end if;
  select count(*), count(*) filter (where archived_at is not null)
    into v_count, v_archived
  from menu_items where lower(trim(category)) = v_key;
  if v_count > 0 then
    raise exception 'This category still has % menu item(s)%. Move them to another category first.',
      v_count, case when v_archived > 0 then ' (' || v_archived || ' archived)' else '' end;
  end if;
  delete from category_station_routing where category = v_key;
end;
$$;

-- ── 13. Settings: log tax / service charge / rounding / fee changes ──────

create or replace function public.fuhao_settings_audit()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_changes jsonb := '{}'::jsonb;
begin
  if new.sst_pct is distinct from old.sst_pct then
    v_changes := v_changes || jsonb_build_object('sst_pct', jsonb_build_object('from', old.sst_pct, 'to', new.sst_pct));
  end if;
  if new.service_charge_pct is distinct from old.service_charge_pct then
    v_changes := v_changes || jsonb_build_object('service_charge_pct', jsonb_build_object('from', old.service_charge_pct, 'to', new.service_charge_pct));
  end if;
  if new.round_to_5_sen is distinct from old.round_to_5_sen then
    v_changes := v_changes || jsonb_build_object('round_to_5_sen', jsonb_build_object('from', old.round_to_5_sen, 'to', new.round_to_5_sen));
  end if;
  if new.takeaway_drink_fee is distinct from old.takeaway_drink_fee then
    v_changes := v_changes || jsonb_build_object('takeaway_drink_fee', jsonb_build_object('from', old.takeaway_drink_fee, 'to', new.takeaway_drink_fee));
  end if;
  if new.tax_id is distinct from old.tax_id then
    v_changes := v_changes || jsonb_build_object('tax_id', jsonb_build_object('from', old.tax_id, 'to', new.tax_id));
  end if;
  if new.company_reg_no is distinct from old.company_reg_no then
    v_changes := v_changes || jsonb_build_object('company_reg_no', jsonb_build_object('from', old.company_reg_no, 'to', new.company_reg_no));
  end if;
  if v_changes <> '{}'::jsonb then
    insert into public.order_logs (action, reason, actor_email, actor_name, details)
    values ('settings_change',
            'Changed ' || (select string_agg(replace(k, '_', ' '), ', ') from jsonb_object_keys(v_changes) k),
            public.fuhao_actor_email(), public.fuhao_actor_name(),
            jsonb_build_object('changes', v_changes));
  end if;
  return new;
end;
$$;
drop trigger if exists shop_settings_audit on public.shop_settings;
create trigger shop_settings_audit after update on public.shop_settings
  for each row execute function public.fuhao_settings_audit();

-- ── 14. Permissions ──────────────────────────────────────────────────────

-- Nobody signed in to the app can delete sales history.
revoke delete on public.orders, public.order_items, public.payments, public.order_logs,
                 public.z_reports, public.shift_opens, public.print_jobs
  from anon, authenticated;
-- Payments are written only by record_payment / refund_order.
revoke insert, update on public.payments from anon, authenticated;
-- The audit log can be added to, never edited.
revoke update on public.order_logs from anon, authenticated;
revoke all on public.receipt_counter, public.request_keys from anon, authenticated;

-- Signed-out visitors (the public anon key) no longer read sales data.  The
-- printer service uses the service role key and is not affected.
drop policy if exists orders_read_anon on public.orders;
drop policy if exists oi_read_anon     on public.order_items;
drop policy if exists pay_read_anon    on public.payments;
drop policy if exists pj_read_any      on public.print_jobs;
drop policy if exists pj_update_any    on public.print_jobs;
drop policy if exists pj_read_auth on public.print_jobs;
create policy pj_read_auth   on public.print_jobs for select to authenticated using (true);
drop policy if exists pj_update_auth on public.print_jobs;
create policy pj_update_auth on public.print_jobs for update to authenticated using (true) with check (true);
drop policy if exists restock_read_any on public.restock_requests;
drop policy if exists restock_read_auth on public.restock_requests;
create policy restock_read_auth on public.restock_requests for select to authenticated using (true);
revoke insert, update, delete on public.orders, public.order_items, public.payments,
                                 public.print_jobs, public.restock_requests, public.order_logs,
                                 public.z_reports, public.shift_opens, public.expenses
  from anon;

-- Expenses (wages, rent, suppliers) are admin-only.
drop policy if exists expenses_all_auth on public.expenses;
drop policy if exists expenses_admin_all on public.expenses;
create policy expenses_admin_all on public.expenses for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

-- ── 15. Bring open (unpaid, no payment yet) orders onto the new rules ────
-- Their totals were rounded to 5 sen for every method; recompute them so
-- card / QR pay the exact amount and the tax rates are snapshotted.
select public.fuhao_recompute_order(o.id)
from public.orders o
where o.paid_at is null
  and o.status in ('open', 'closed')
  and not exists (select 1 from public.payments p where p.order_id = o.id);

commit;
