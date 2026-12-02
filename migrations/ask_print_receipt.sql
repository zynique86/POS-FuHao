-- Ask before printing the receipt (2026-12-02)
--
-- record_payment() used to queue the customer receipt every time a bill was
-- fully paid.  The cashier now asks "Print receipt? Yes / No" after the
-- payment is recorded, so record_payment gets one new argument:
--
--   p_print_receipt boolean default true
--
-- true (or left out) = exactly the old behaviour: the receipt is queued in
-- the same transaction.  The new Cashier screen passes false and, if the
-- cashier taps Yes, queues the receipt itself (print_jobs kind 'receipt',
-- payload {reprint:false}, the same job this function used to insert).
-- Nothing else changes: payment, rounding, change, receipt number, paid_at
-- and status are recorded the same way whatever the answer.
--
-- The result gains 'receipt_queued' (true/false) on a paid bill.
--
-- Safe in either order with the app: the old app does not send the new
-- argument (default true, prints as before); the new app falls back to the
-- old call, and skips the question, if this SQL has not been run yet.
--
-- Undo: run the record_payment section of data_foundations.sql again after
-- dropping the 7-argument version.

begin;

drop function if exists public.record_payment(bigint, text, numeric, numeric, numeric, uuid);

create or replace function public.record_payment(
  p_order_id     bigint,
  p_method       text,
  p_amount       numeric,           -- part of the bill this payment settles (exact sen)
  p_received     numeric,           -- cash handed over (cash only)
  p_change_given numeric default null, -- ignored: the database works out change
  p_client_ref   uuid    default null,
  p_print_receipt boolean default true -- false: the cashier asks first and queues it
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

    if coalesce(p_print_receipt, true) then
      insert into public.print_jobs (order_id, kind, station, payload)
      values (p_order_id, 'receipt', 'cashier', jsonb_build_object('reprint', false));
    end if;

    v_result := jsonb_build_object(
      'paid', true, 'remaining', 0, 'amount', v_charge, 'rounding', v_rounding,
      'change', v_change, 'receipt_no', v_receipt_no,
      'receipt_queued', coalesce(p_print_receipt, true)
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
revoke all on function public.record_payment(bigint, text, numeric, numeric, numeric, uuid, boolean) from public, anon;
grant execute on function public.record_payment(bigint, text, numeric, numeric, numeric, uuid, boolean) to authenticated;

commit;

-- Ask PostgREST to pick up the new argument straight away.
notify pgrst, 'reload schema';
