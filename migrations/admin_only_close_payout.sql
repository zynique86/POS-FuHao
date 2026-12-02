-- Only admins pay out from the drawer and close the shift.
--
-- Staff can still open a shift and take payments.  Pay out and Close shift
-- are hidden from staff on the Cashier screen, and the database refuses
-- them here too:
--   record_pay_out()  admins only (expenses were already admin-only)
--   close_shift()     admins only (shift_opens was already admin-only)
--
-- Safe to run more than once.  Needs hide_drawer_from_staff.sql first
-- (already applied 2026-12-02).

begin;

create or replace function public.record_pay_out(
  p_amount numeric,
  p_kind text,
  p_description text default null,
  p_supplier text default null,
  p_staff_name text default null,
  p_note text default null,
  p_receipt_url text default null,
  p_client_ref text default null,
  p_hours numeric default null,
  p_normal_wage numeric default null,
  p_ot_amount numeric default null,
  p_other_amount numeric default null
) returns bigint
language plpgsql security definer set search_path = public as $$
declare
  v_id bigint;
begin
  if auth.uid() is null then
    raise exception 'Please sign in again';
  end if;
  if not public.is_admin() then
    raise exception 'Only an admin can pay out from the drawer';
  end if;
  if p_amount is null or p_amount <= 0 then
    raise exception 'Enter an amount greater than 0';
  end if;
  if p_amount > 5000 then
    raise exception 'A pay out over RM 5000 is not allowed from the drawer';
  end if;
  if p_kind is null or p_kind not in ('wages', 'meal', 'purchase', 'other', 'rent', 'utility') then
    raise exception 'Pick a category';
  end if;
  if coalesce(trim(p_description), '') = '' and coalesce(trim(p_supplier), '') = ''
     and coalesce(trim(p_staff_name), '') = '' then
    raise exception 'Say what the money is for';
  end if;

  if p_client_ref is not null then
    select id into v_id from public.expenses where client_ref = p_client_ref;
    if found then
      return v_id;
    end if;
  end if;

  insert into public.expenses (kind, business_date, amount, payment_method, description,
                               supplier, staff_name, note, receipt_url, created_by,
                               paid_from_drawer, client_ref,
                               hours, normal_wage, ot_amount, other_amount)
  values (p_kind, (now() at time zone 'Asia/Kuala_Lumpur')::date, round(p_amount, 2), 'cash',
          nullif(trim(p_description), ''), nullif(trim(p_supplier), ''),
          nullif(trim(p_staff_name), ''), nullif(trim(p_note), ''), p_receipt_url,
          fuhao_actor_email(), true, p_client_ref,
          case when p_kind = 'wages' then p_hours end,
          case when p_kind = 'wages' then p_normal_wage end,
          case when p_kind = 'wages' then p_ot_amount end,
          case when p_kind = 'wages' then p_other_amount end)
  returning id into v_id;
  return v_id;
end;
$$;
revoke all on function public.record_pay_out(numeric, text, text, text, text, text, text, text, numeric, numeric, numeric, numeric) from public, anon;
grant execute on function public.record_pay_out(numeric, text, text, text, text, text, text, text, numeric, numeric, numeric, numeric) to authenticated;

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
  if not public.is_admin() then
    raise exception 'Only an admin can close the shift';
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

commit;
