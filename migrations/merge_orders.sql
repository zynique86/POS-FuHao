-- ════════════════════════════════════════════════════════════════════════
--  Combine orders on the same table
-- ════════════════════════════════════════════════════════════════════════
--
--  Problem: a waiter sends an order to the wrong table (e.g. table 1), the
--  cashier moves it to the right table (11) with "Change table", but table
--  11 already has an open bill.  The table then shows two separate bills.
--
--  This migration adds:
--
--   1) orders.merged_into: the order a combined order was folded into.
--
--   2) move_order_to_table(order, table, reason): what "Change table" now
--      calls.  If the new table is free, the order just moves (as before).
--      If the new table already has an open dine-in bill, the moved order is
--      combined INTO that bill in the same transaction.
--
--   3) merge_orders(from, into, reason): combine two open bills that are
--      already on the same table (the Cashier's "Combine" button).
--
--  What "combine" does, all in one transaction:
--   • every line of the moved order (incl. removed lines, for history) moves
--     to the kept order with its kitchen status unchanged.  NO new kitchen
--     or bar tickets are made, so nothing already sent prints again;
--   • tickets still waiting to print follow the lines to the kept order, so
--     they print with the right table / order number;
--   • a discount on the moved order is added to the kept order's discount;
--   • both bills are recomputed from their lines with the existing
--     fuhao_recompute_order() (service charge, SST, discount cap);
--   • the moved order is closed as status 'void' with reason
--     "Combined into D-007" and merged_into set, so it drops off every
--     open list and is left out of sales reports exactly like a removed
--     order (its lines are now counted once, on the kept order);
--   • one 'change_table' log line is written with merged details.
--  Its daily number (e.g. D-015) stays used; numbers are never reused.
--
--  Refused (nothing changes) when either bill is paid, removed, refunded,
--  or already has a payment recorded (a split bill in progress), or is not
--  a dine-in order.
--
--  Safe to run more than once.  No existing rows are changed by running it.

alter table public.orders
  add column if not exists merged_into bigint references public.orders(id);

-- ── 1. Core: fold one order into another (internal) ──────────────────────

create or replace function public.fuhao_merge_orders(
  p_from        bigint,
  p_into        bigint,
  p_reason      text,
  p_from_table  integer,
  p_to_table    integer
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_from        public.orders;
  v_into        public.orders;
  v_from_code   text;
  v_into_code   text;
  v_moved       integer;
  v_actor_email text := public.fuhao_actor_email();
  v_actor_name  text := public.fuhao_actor_name();
  v_reason      text := nullif(trim(coalesce(p_reason, '')), '');
begin
  if p_from is null or p_into is null or p_from = p_into then
    raise exception 'Pick two different orders to combine.';
  end if;

  -- Lock both rows in id order so two tills can't deadlock each other.
  perform 1 from public.orders where id in (p_from, p_into) order by id for update;
  select * into v_from from public.orders where id = p_from;
  select * into v_into from public.orders where id = p_into;

  if v_from.id is null or v_into.id is null then
    raise exception 'Order not found.';
  end if;
  if v_from.order_type <> 'dine_in' or v_into.order_type <> 'dine_in' then
    raise exception 'Only dine-in table orders can be combined.';
  end if;
  if v_from.paid_at is not null or v_from.status not in ('open', 'closed')
     or v_into.paid_at is not null or v_into.status not in ('open', 'closed') then
    raise exception 'One of these orders is already paid or removed. Refresh and try again.';
  end if;
  if exists (select 1 from public.payments
             where order_id in (p_from, p_into) and status = 'succeeded') then
    raise exception 'One of these orders already has a payment recorded (split bill). Finish or refund that payment first.';
  end if;

  v_from_code := case when v_from.order_no is not null
                      then 'D-' || lpad(v_from.order_no::text, 3, '0') else '#' || v_from.id end;
  v_into_code := case when v_into.order_no is not null
                      then 'D-' || lpad(v_into.order_no::text, 3, '0') else '#' || v_into.id end;

  -- Lines move with their kitchen status; no new print jobs are created.
  update public.order_items set order_id = p_into where order_id = p_from;
  get diagnostics v_moved = row_count;

  -- Tickets not yet printed follow the lines (right table on the paper).
  update public.print_jobs set order_id = p_into
  where order_id = p_from and printed_at is null;

  -- Kept order: carry the moved order's discount, stay open if either was.
  update public.orders
  set discount        = round(coalesce(v_into.discount, 0) + coalesce(v_from.discount, 0), 2),
      discount_reason = case
                          when coalesce(v_from.discount, 0) > 0 and coalesce(v_into.discount, 0) > 0
                            then concat_ws(' + ', v_into.discount_reason, v_from.discount_reason)
                          when coalesce(v_from.discount, 0) > 0 then v_from.discount_reason
                          else v_into.discount_reason
                        end,
      status          = case when v_from.status = 'open' or v_into.status = 'open'
                             then 'open' else v_into.status end
  where id = p_into;

  -- Moved order: closed off, pointing at the kept order.
  update public.orders
  set status      = 'void',
      voided_at   = now(),
      void_reason = 'Combined into ' || v_into_code,
      voided_by   = v_actor_email,
      merged_into = p_into,
      discount    = 0
  where id = p_from;

  perform public.fuhao_recompute_order(p_from);
  v_into := public.fuhao_recompute_order(p_into);

  insert into public.order_logs (
    order_id, table_number, action, reason, actor_email, actor_name, details
  ) values (
    p_from, coalesce(p_to_table, v_into.table_number), 'change_table',
    coalesce(v_reason, 'Combined with ' || v_into_code),
    v_actor_email, v_actor_name,
    jsonb_build_object(
      'from_table',      coalesce(p_from_table, v_from.table_number),
      'to_table',        coalesce(p_to_table, v_into.table_number),
      'merged',          true,
      'from_order_id',   p_from,
      'from_code',       v_from_code,
      'into_order_id',   p_into,
      'into_code',       v_into_code,
      'lines_moved',     v_moved,
      'from_total',      v_from.total,
      'new_total',       v_into.total
    )
  );

  return jsonb_build_object(
    'merged',     true,
    'order_id',   p_into,
    'from_id',    p_from,
    'from_code',  v_from_code,
    'into_code',  v_into_code,
    'total',      v_into.total
  );
end;
$$;
revoke all on function public.fuhao_merge_orders(bigint, bigint, text, integer, integer)
  from public, anon, authenticated;

-- ── 2. Change table (combines when the new table is taken) ───────────────

create or replace function public.move_order_to_table(
  p_order_id bigint,
  p_to_table integer,
  p_reason   text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order  public.orders;
  v_target bigint;
  v_reason text := nullif(trim(coalesce(p_reason, '')), '');
begin
  if auth.uid() is null and not public.fuhao_trusted_writer() then
    raise exception 'Please sign in again.';
  end if;
  if v_reason is null then
    raise exception 'A reason is required to change the table.';
  end if;
  if p_to_table is null or p_to_table < 1 then
    raise exception 'Enter a valid table number.';
  end if;

  select * into v_order from public.orders where id = p_order_id for update;
  if v_order.id is null then
    raise exception 'Order not found.';
  end if;
  if v_order.order_type <> 'dine_in' then
    raise exception 'Only dine-in orders have a table.';
  end if;
  if v_order.paid_at is not null or v_order.status not in ('open', 'closed') then
    raise exception 'This order is already paid or removed.';
  end if;
  if v_order.table_number = p_to_table then
    raise exception 'That is already this order''s table.';
  end if;

  -- The bill already open on the new table (the oldest one, if several).
  select id into v_target
  from public.orders
  where table_number = p_to_table
    and order_type = 'dine_in'
    and paid_at is null
    and status in ('open', 'closed')
    and id <> p_order_id
  order by created_at asc
  limit 1;

  if v_target is not null then
    return public.fuhao_merge_orders(p_order_id, v_target, v_reason, v_order.table_number, p_to_table);
  end if;

  update public.orders set table_number = p_to_table where id = p_order_id;

  insert into public.order_logs (
    order_id, table_number, action, reason, actor_email, actor_name, details
  ) values (
    p_order_id, p_to_table, 'change_table', v_reason,
    public.fuhao_actor_email(), public.fuhao_actor_name(),
    jsonb_build_object('from_table', v_order.table_number, 'to_table', p_to_table)
  );

  return jsonb_build_object('merged', false, 'order_id', p_order_id);
end;
$$;
revoke all on function public.move_order_to_table(bigint, integer, text) from public, anon;
grant execute on function public.move_order_to_table(bigint, integer, text) to authenticated;

-- ── 3. Combine two bills already on the same table ───────────────────────

create or replace function public.merge_orders(
  p_from   bigint,
  p_into   bigint,
  p_reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_from_table integer;
  v_into_table integer;
begin
  if auth.uid() is null and not public.fuhao_trusted_writer() then
    raise exception 'Please sign in again.';
  end if;
  select table_number into v_from_table from public.orders where id = p_from;
  select table_number into v_into_table from public.orders where id = p_into;
  if v_from_table is distinct from v_into_table then
    raise exception 'These orders are on different tables. Use Change table instead.';
  end if;
  return public.fuhao_merge_orders(p_from, p_into, p_reason, v_from_table, v_into_table);
end;
$$;
revoke all on function public.merge_orders(bigint, bigint, text) from public, anon;
grant execute on function public.merge_orders(bigint, bigint, text) to authenticated;

notify pgrst, 'reload schema';
