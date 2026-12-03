-- Partial refund: give back part of a paid order instead of the whole bill.
--
-- Two ways, can be combined in one refund:
--   * items  : [{"item_id": 123, "qty": 1}, ...]  the refunded lines are
--              voided (a line with qty 3 refunding 1 is split: 2 stay, 1 is
--              voided), so item rankings and the Z report drop them.
--   * amount : a typed amount (e.g. RM 1 for a wrong charge).  It is added
--              to the order's discount with the reason "Refund: ...", so the
--              order total drops by exactly that much.
--
-- The order total is recomputed, the money going back is old total - new
-- total, and one negative payment row (status 'refunded') is written on the
-- chosen method.  Cash refunds therefore lower the drawer's expected cash
-- (fuhao_shift_cash counts negative cash rows as refunds), exactly like
-- refund_order().  A refund slip prints at the counter and Order Logs gets a
-- "refund" row with details.partial = true.
--
-- Safe to run more than once.

create or replace function public.refund_partial(
  p_order_id bigint,
  p_items    jsonb   default '[]'::jsonb,
  p_amount   numeric default 0,
  p_method   text    default null,
  p_reason   text    default null
)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_order     public.orders;
  v_new       public.orders;
  v_reason    text := nullif(trim(coalesce(p_reason, '')), '');
  v_by        text := public.fuhao_actor_email();
  v_amount    numeric := round(coalesce(p_amount, 0), 2);
  v_method    text;
  v_paid      numeric;
  v_refund    numeric;
  v_entry     jsonb;
  v_line      public.order_items;
  v_qty       integer;
  v_items_log jsonb := '[]'::jsonb;
begin
  if auth.uid() is null and not public.fuhao_trusted_writer() then
    raise exception 'Please sign in again.';
  end if;
  if v_reason is null then
    raise exception 'A reason is required.';
  end if;
  if v_amount < 0 then
    raise exception 'The refund amount can''t be negative.';
  end if;
  if coalesce(jsonb_array_length(coalesce(p_items, '[]'::jsonb)), 0) = 0 and v_amount = 0 then
    raise exception 'Pick the items to refund or type an amount.';
  end if;

  select * into v_order from public.orders where id = p_order_id for update;
  if v_order.id is null then
    raise exception 'Order not found.';
  end if;
  if v_order.paid_at is null or v_order.status <> 'paid' then
    raise exception 'Only a paid order can be refunded (this one is %).', v_order.status;
  end if;

  -- Which method the money goes back on: the one asked for, else the
  -- order's own method, else whichever has the most paid on it.
  v_method := nullif(trim(coalesce(p_method, '')), '');
  if v_method is null and exists (select 1 from public.payments
                                  where order_id = p_order_id and method = v_order.payment_method) then
    v_method := v_order.payment_method;
  end if;
  if v_method is null then
    select method into v_method from public.payments
    where order_id = p_order_id
    group by method order by sum(amount) desc limit 1;
  end if;

  select coalesce(sum(amount), 0) into v_paid
  from public.payments
  where order_id = p_order_id and method = v_method;
  if v_paid <= 0 then
    raise exception 'Nothing was paid by % on this order.', v_method;
  end if;

  -- Items: void the refunded quantity of each line.
  for v_entry in select * from jsonb_array_elements(coalesce(p_items, '[]'::jsonb)) loop
    v_qty := (v_entry->>'qty')::integer;
    select * into v_line from public.order_items
    where id = (v_entry->>'item_id')::bigint and order_id = p_order_id and voided_at is null
    for update;
    if v_line.id is null then
      raise exception 'Item % is not on this order (or already refunded).', v_entry->>'item_id';
    end if;
    if v_qty is null or v_qty < 1 or v_qty > v_line.qty then
      raise exception 'Refund quantity for % must be 1 to %.', v_line.name_snapshot, v_line.qty;
    end if;

    if v_qty = v_line.qty then
      update public.order_items
      set voided_at = now(), void_reason = 'Refunded: ' || v_reason, voided_by = v_by
      where id = v_line.id;
    else
      update public.order_items set qty = qty - v_qty where id = v_line.id;
      v_line.id := nextval(pg_get_serial_sequence('public.order_items', 'id'));
      v_line.qty := v_qty;
      v_line.voided_at := now();
      v_line.void_reason := 'Refunded: ' || v_reason;
      v_line.voided_by := v_by;
      insert into public.order_items select (v_line).*;
    end if;

    v_items_log := v_items_log || jsonb_build_object(
      'item_id', (v_entry->>'item_id')::bigint, 'item_name', v_line.name_snapshot,
      'qty', v_qty, 'price', v_line.price_at_time);
  end loop;

  -- Typed amount: lower the bill through the discount.
  if v_amount > 0 then
    update public.orders
    set discount        = round(coalesce(discount, 0) + v_amount, 2),
        discount_reason = concat_ws(' + ', nullif(discount_reason, ''),
                                    'Refund RM ' || to_char(v_amount, 'FM999990.00') || ': ' || v_reason),
        discounted_by   = coalesce(discounted_by, v_by),
        discounted_at   = coalesce(discounted_at, now())
    where id = p_order_id;
  end if;

  v_new := public.fuhao_recompute_order(p_order_id);
  v_refund := round(v_order.total - v_new.total, 2);

  if v_refund <= 0 then
    raise exception 'This refund doesn''t change the bill.';
  end if;
  if v_refund > v_paid then
    raise exception 'Can''t refund RM % by % — only RM % was paid that way.',
      to_char(v_refund, 'FM999990.00'), v_method, to_char(v_paid, 'FM999990.00');
  end if;

  insert into public.payments (order_id, method, amount, received, change_given, status, rounding, recorded_by)
  values (p_order_id, v_method, -v_refund, -v_refund, 0, 'refunded', 0, v_by);

  -- Everything given back: same end state as a full refund.
  if v_new.total <= 0 then
    update public.orders
    set status = 'refunded', refunded_at = now(), refund_reason = v_reason, refunded_by = v_by
    where id = p_order_id;
  end if;

  insert into public.print_jobs (order_id, kind, station, payload)
  values (p_order_id, 'refund', 'cashier',
          jsonb_build_object('reason', v_reason, 'by', v_by, 'amount', v_refund, 'partial', true));

  insert into public.order_logs (order_id, table_number, action, reason, actor_email, actor_name, details)
  values (
    p_order_id, v_order.table_number, 'refund', v_reason, v_by, public.fuhao_actor_name(),
    jsonb_build_object(
      'amount', v_refund, 'partial', true, 'method', v_method,
      'receipt_no', v_order.receipt_no, 'items', v_items_log, 'typed_amount', v_amount,
      'old_total', v_order.total, 'new_total', v_new.total)
  );

  return jsonb_build_object('order_id', p_order_id, 'amount', v_refund, 'method', v_method, 'total', v_new.total);
end;
$function$;

revoke all on function public.refund_partial(bigint, jsonb, numeric, text, text) from public, anon;
grant execute on function public.refund_partial(bigint, jsonb, numeric, text, text) to authenticated;


-- ---------------------------------------------------------------------------
-- refund_order (whole order): same as live, except the amount given back now
-- nets off any partial refunds already made (status 'refunded' rows), so a
-- full refund after a partial one returns only what is left, not the
-- original amount again.
-- ---------------------------------------------------------------------------
create or replace function public.refund_order(p_order_id bigint, p_reason text, p_by text)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_order  public.orders;
  v_reason text := nullif(trim(coalesce(p_reason, '')), '');
  v_by     text := coalesce(public.fuhao_actor_email(), p_by);
  v_left   numeric;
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

  select coalesce(sum(amount), 0) into v_left
  from public.payments
  where order_id = p_order_id and status in ('succeeded', 'refunded');

  -- One negative row per original method, netting what is still held on it.
  insert into public.payments (order_id, method, amount, received, change_given, status, rounding, recorded_by)
  select p_order_id, method, -sum(amount), -sum(amount), 0, 'refunded', -sum(rounding), v_by
  from public.payments
  where order_id = p_order_id and status in ('succeeded', 'refunded')
  group by method
  having sum(amount) <> 0;

  insert into public.print_jobs (order_id, kind, station, payload)
  values (p_order_id, 'refund', 'cashier', jsonb_build_object('reason', v_reason, 'by', v_by, 'amount', v_left));

  insert into public.order_logs (order_id, table_number, action, reason, actor_email, actor_name, details)
  values (
    p_order_id, v_order.table_number, 'refund', v_reason, v_by, public.fuhao_actor_name(),
    jsonb_build_object('amount', v_left, 'receipt_no', v_order.receipt_no)
  );

  return jsonb_build_object('order_id', p_order_id, 'amount', v_left, 'method', v_order.payment_method);
end;
$function$;
