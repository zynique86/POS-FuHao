-- Hide the cash drawer money from staff.
--
-- Staff (anyone not on the admin list, see public.is_admin()) can still open
-- a shift, pay out from the drawer and close the shift, but they can no
-- longer read the opening float, cash sales, pay outs, the expected cash or
-- the difference.  Closing is a blind count: staff enter what they counted
-- and the admin sees the difference in the Z-Report and Order Logs.
--
-- What changes:
--   1. shift_opens: only admins read or write the table directly.
--      Everyone goes through three new functions:
--        current_shift()  the open shift, without any money for staff
--        open_shift()     open a shift with a float
--        close_shift()    close with the counted cash
--   2. shift_cash_summary() (float, cash sales, pay outs, expected) is
--      admin-only.
--   3. order_logs: only admins read the log (it holds shift open/close
--      amounts and pay outs).  Staff screens still write to it.
--   4. z_reports: admin-only (the app does not use this table any more).
--
-- Safe to run more than once.  Run it in the Supabase SQL editor BEFORE the
-- app update goes live (the new app falls back to the old way until then).

begin;

-- ── 1. shift_opens ───────────────────────────────────────────────────────

drop policy if exists shifts_all_auth on public.shift_opens;
drop policy if exists shifts_admin_all on public.shift_opens;
create policy shifts_admin_all on public.shift_opens for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

-- The open shift.  Admins get the whole row, staff only when and by whom
-- it was opened.  Null when no shift is open.
create or replace function public.current_shift()
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_shift public.shift_opens;
begin
  if auth.uid() is null then
    raise exception 'Please sign in again';
  end if;
  select * into v_shift from public.shift_opens
   where closed_at is null
   order by opened_at desc
   limit 1;
  if not found then
    return null;
  end if;
  if public.is_admin() then
    return to_jsonb(v_shift);
  end if;
  return jsonb_build_object(
    'id', v_shift.id,
    'business_date', v_shift.business_date,
    'opened_at', v_shift.opened_at,
    'opened_by', v_shift.opened_by,
    'closed_at', null
  );
end;
$$;
revoke all on function public.current_shift() from public, anon;
grant execute on function public.current_shift() to authenticated;

-- Open a shift.  A second open shift on the same day still fails with the
-- unique index (code 23505), which the Cashier treats as "already open".
create or replace function public.open_shift(p_float numeric)
returns bigint language plpgsql security definer set search_path = public as $$
declare
  v_id bigint;
begin
  if auth.uid() is null then
    raise exception 'Please sign in again';
  end if;
  if p_float is null or p_float < 0 then
    raise exception 'Enter a valid float amount';
  end if;
  if p_float > 100000 then
    raise exception 'That float is too large';
  end if;
  insert into public.shift_opens (business_date, opening_float, opened_by)
  values ((now() at time zone 'Asia/Kuala_Lumpur')::date, round(p_float, 2),
          coalesce(public.fuhao_actor_email(), 'staff'))
  returning id into v_id;
  return v_id;
end;
$$;
revoke all on function public.open_shift(numeric) from public, anon;
grant execute on function public.open_shift(numeric) to authenticated;

-- Close the open shift with the counted cash.  The shift_opens_guard
-- trigger works out cash sales, pay outs, expected and the difference.
-- Staff get back only that it closed; admins get the numbers.
create or replace function public.close_shift(
  p_shift_id bigint,
  p_count numeric,
  p_notes text default null
) returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_shift public.shift_opens;
begin
  if auth.uid() is null then
    raise exception 'Please sign in again';
  end if;
  if p_count is null or p_count < 0 then
    raise exception 'Enter a valid amount';
  end if;
  if p_count > 100000 then
    raise exception 'That amount is too large';
  end if;
  update public.shift_opens
     set closed_at = now(),
         closed_by = coalesce(public.fuhao_actor_email(), 'staff'),
         closing_count = round(p_count, 2),
         notes = nullif(trim(p_notes), '')
   where id = p_shift_id and closed_at is null
  returning * into v_shift;
  if not found then
    raise exception 'This shift was already closed on another device.';
  end if;
  if public.is_admin() then
    return to_jsonb(v_shift);
  end if;
  return jsonb_build_object('id', v_shift.id, 'closed', true);
end;
$$;
revoke all on function public.close_shift(bigint, numeric, text) from public, anon;
grant execute on function public.close_shift(bigint, numeric, text) to authenticated;

-- ── 2. Drawer summary: admins only ───────────────────────────────────────

create or replace function public.shift_cash_summary(p_shift_id bigint)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_shift public.shift_opens;
  v_cash record;
  v_pay_outs jsonb;
begin
  if auth.uid() is null then
    raise exception 'Please sign in again';
  end if;
  if not public.is_admin() then
    raise exception 'Only an admin can see the drawer total';
  end if;
  select * into v_shift from public.shift_opens where id = p_shift_id;
  if not found then
    raise exception 'Shift not found';
  end if;
  select * into v_cash from public.fuhao_shift_cash(p_shift_id, coalesce(v_shift.closed_at, now()));

  select coalesce(jsonb_agg(jsonb_build_object(
           'id', e.id, 'amount', e.amount, 'kind', e.kind,
           'description', coalesce(nullif(trim(e.description), ''), nullif(trim(e.supplier), ''), nullif(trim(e.staff_name), '')),
           'note', e.note, 'created_by', e.created_by, 'created_at', e.created_at
         ) order by e.created_at), '[]'::jsonb)
    into v_pay_outs
    from public.expenses e
   where e.shift_id = p_shift_id and e.paid_from_drawer;

  return jsonb_build_object(
    'shift_id', v_shift.id,
    'opening_float', v_shift.opening_float,
    'cash_sales', v_cash.cash_sales,
    'cash_refunds', v_cash.cash_refunds,
    'pay_outs', v_cash.pay_outs,
    'pay_out_list', v_pay_outs,
    'expected', v_shift.opening_float + v_cash.cash_sales - v_cash.cash_refunds - v_cash.pay_outs,
    'closed', v_shift.closed_at is not null
  );
end;
$$;
revoke all on function public.shift_cash_summary(bigint) from public, anon;
grant execute on function public.shift_cash_summary(bigint) to authenticated;

-- ── 3. Order Logs: admins read, everyone still writes ────────────────────

drop policy if exists order_logs_select on public.order_logs;
create policy order_logs_select on public.order_logs for select to authenticated
  using (public.is_admin());

-- ── 4. Z-Reports table: admins only ──────────────────────────────────────

drop policy if exists zr_all_auth on public.z_reports;
drop policy if exists zr_admin_all on public.z_reports;
create policy zr_admin_all on public.z_reports for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

commit;
