-- ════════════════════════════════════════════════════════════════════════
-- Drawer pay outs and a clearer shift close
-- ════════════════════════════════════════════════════════════════════════
--
-- 1. "Paid from drawer" expenses (pay outs).  Staff on shift can take cash
--    out of the drawer to buy ingredients.  It is saved as a normal expense
--    (same list, same categories) marked paid_from_drawer and linked to the
--    open shift.  Expected cash at close becomes:
--
--        opening float + cash sales − cash refunds − drawer pay outs
--
--    Staff can't touch the expenses table (admin only), so they record a pay
--    out through record_pay_out(), which only ever writes a drawer pay out
--    for the shift that is open now.
--
-- 2. Shift close is worked out by the database.  When a shift is closed the
--    database fills in cash sales, refunds, pay outs, expected and variance
--    itself, so every screen (and an older app version still open on a
--    tablet) gets the same numbers.
--
-- 3. Only admins can change a shift's opening float, through
--    correct_shift_float(), which needs a reason and is logged in Order Logs
--    as "Float corrected".  A closed shift's expected and variance are moved
--    by the same amount.
--
-- 4. Order Logs gets two new actions: pay_out and float_correction.
--
-- Safe to run more than once.  Run the whole file in one go.
-- ════════════════════════════════════════════════════════════════════════

begin;

-- ── 1. Columns ───────────────────────────────────────────────────────────

alter table public.expenses
  add column if not exists paid_from_drawer boolean not null default false,
  add column if not exists shift_id bigint references public.shift_opens(id) on delete set null,
  add column if not exists client_ref text;

create unique index if not exists expenses_client_ref_uniq
  on public.expenses (client_ref) where client_ref is not null;
create index if not exists expenses_shift_drawer_idx
  on public.expenses (shift_id) where paid_from_drawer;

-- Kept on the shift at close so the record never changes afterwards.
alter table public.shift_opens
  add column if not exists cash_sales numeric(10,2),
  add column if not exists cash_refunds numeric(10,2),
  add column if not exists pay_outs numeric(10,2);

-- ── 2. Log actions ───────────────────────────────────────────────────────

alter table public.order_logs drop constraint if exists order_logs_action_check;
alter table public.order_logs add constraint order_logs_action_check
  check (action in (
    'remove_order', 'change_table', 'remove_item', 'custom_item',
    'discount', 'refund', 'menu_change', 'settings_change',
    'shift_open', 'shift_close', 'shift_change', 'expense', 'reprint',
    'staff_change', 'login', 'logout',
    'pay_out', 'float_correction'
  ));

-- ── 3. Cash for a shift ──────────────────────────────────────────────────
-- Cash payments (5 sen rounding included) and cash refunds from the moment
-- the shift opened until it closed (or now), plus drawer pay outs linked to
-- the shift.

create or replace function public.fuhao_shift_cash(p_shift_id bigint, p_until timestamptz)
returns table (cash_sales numeric, cash_refunds numeric, pay_outs numeric)
language sql stable security definer set search_path = public as $$
  select
    coalesce((select sum(p.amount) from public.payments p, public.shift_opens s
               where s.id = p_shift_id and p.method = 'cash' and p.amount > 0
                 and p.created_at >= s.opened_at and p.created_at < p_until), 0)::numeric(10,2),
    coalesce((select -sum(p.amount) from public.payments p, public.shift_opens s
               where s.id = p_shift_id and p.method = 'cash' and p.amount < 0
                 and p.created_at >= s.opened_at and p.created_at < p_until), 0)::numeric(10,2),
    coalesce((select sum(e.amount) from public.expenses e
               where e.shift_id = p_shift_id and e.paid_from_drawer), 0)::numeric(10,2);
$$;
revoke all on function public.fuhao_shift_cash(bigint, timestamptz) from public, anon, authenticated;

-- What the Cashier screen and the Z-Report show for one shift.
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

-- ── 4. Drawer pay outs on expenses ───────────────────────────────────────
-- A drawer pay out is always cash, dated today, and linked to the shift
-- that is open when it is saved.  It can't be saved with no shift open.

create or replace function public.fuhao_expense_drawer()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_shift public.shift_opens;
begin
  if not new.paid_from_drawer then
    new.shift_id := null;
    return new;
  end if;

  new.payment_method := 'cash';

  if tg_op = 'UPDATE' and old.paid_from_drawer and old.shift_id is not null then
    -- Stays on the shift it was paid out in.
    new.shift_id := old.shift_id;
    return new;
  end if;

  select * into v_shift from public.shift_opens
   where closed_at is null order by opened_at desc limit 1;
  if not found then
    raise exception 'No shift is open. Open a shift on the Cashier screen before paying out from the drawer.';
  end if;
  if new.business_date <> (now() at time zone 'Asia/Kuala_Lumpur')::date then
    raise exception 'A pay out from the drawer must be dated today.';
  end if;
  new.shift_id := v_shift.id;
  return new;
end;
$$;
drop trigger if exists expenses_drawer on public.expenses;
create trigger expenses_drawer before insert or update on public.expenses
  for each row execute function public.fuhao_expense_drawer();

-- Staff (and admins) pay out from the drawer through this.  p_client_ref
-- makes a double tap save once.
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
-- An earlier draft had fewer arguments.
drop function if exists public.record_pay_out(numeric, text, text, text, text, text, text, text);
revoke all on function public.record_pay_out(numeric, text, text, text, text, text, text, text, numeric, numeric, numeric, numeric) from public, anon;
grant execute on function public.record_pay_out(numeric, text, text, text, text, text, text, text, numeric, numeric, numeric, numeric) to authenticated;

-- ── 5. Shift guard: close worked out here, float admin-only ──────────────

create or replace function public.fuhao_shift_guard()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_cash record;
begin
  if new.opening_float is distinct from old.opening_float then
    -- App users must be admins.  The Supabase dashboard (no signed-in user)
    -- and the service role can still fix a float by hand.
    if coalesce(auth.jwt() ->> 'role', '') in ('anon', 'authenticated') and not public.is_admin() then
      raise exception 'Only an admin can change the opening float';
    end if;
    if new.opening_float < 0 then
      raise exception 'The opening float can''t be negative';
    end if;
  end if;

  if old.closed_at is null and new.closed_at is not null then
    -- Closing now: count the cash here so every screen agrees.
    new.closed_at := now();
    select * into v_cash from public.fuhao_shift_cash(new.id, new.closed_at);
    new.cash_sales := v_cash.cash_sales;
    new.cash_refunds := v_cash.cash_refunds;
    new.pay_outs := v_cash.pay_outs;
    new.expected_close := new.opening_float + v_cash.cash_sales - v_cash.cash_refunds - v_cash.pay_outs;
    new.variance := case when new.closing_count is null then null
                         else new.closing_count - new.expected_close end;
  elsif old.closed_at is not null and new.closed_at is not null
        and new.opening_float is distinct from old.opening_float
        and new.expected_close is not distinct from old.expected_close then
    -- A closed shift's float corrected: expected moves by the same amount.
    new.expected_close := old.expected_close + (new.opening_float - old.opening_float);
    new.variance := case when new.closing_count is null then null
                         else new.closing_count - new.expected_close end;
  end if;
  return new;
end;
$$;
drop trigger if exists shift_opens_guard on public.shift_opens;
create trigger shift_opens_guard before update on public.shift_opens
  for each row execute function public.fuhao_shift_guard();

-- Admins correct a wrong opening float here, with a reason.
create or replace function public.correct_shift_float(
  p_shift_id bigint,
  p_float numeric,
  p_reason text
) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then
    raise exception 'Only an admin can correct the opening float';
  end if;
  if p_float is null or p_float < 0 then
    raise exception 'Enter a valid float amount';
  end if;
  if coalesce(trim(p_reason), '') = '' then
    raise exception 'Give a reason for the correction';
  end if;
  perform 1 from public.shift_opens where id = p_shift_id for update;
  if not found then
    raise exception 'Shift not found';
  end if;
  perform set_config('fuhao.float_reason', trim(p_reason), true);
  update public.shift_opens set opening_float = round(p_float, 2) where id = p_shift_id;
  perform set_config('fuhao.float_reason', '', true);
end;
$$;
revoke all on function public.correct_shift_float(bigint, numeric, text) from public, anon;
grant execute on function public.correct_shift_float(bigint, numeric, text) to authenticated;

-- ── 6. Shift log: pay outs on close, float corrections ───────────────────

create or replace function public.fuhao_shift_audit()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_row public.shift_opens;
  v_action text;
  v_reason text;
  v_changes jsonb := '{}'::jsonb;
  v_name text;
  v_float_reason text := nullif(current_setting('fuhao.float_reason', true), '');
begin
  if tg_op = 'DELETE' then v_row := old; else v_row := new; end if;

  if tg_op = 'INSERT' then
    v_action := 'shift_open';
    v_reason := 'Opened shift with ' || fuhao_rm(new.opening_float) || ' float';
    v_name := coalesce(fuhao_actor_name(), new.opened_by);

  elsif tg_op = 'UPDATE' and old.closed_at is null and new.closed_at is not null then
    v_action := 'shift_close';
    v_reason := 'Closed shift: counted ' || fuhao_rm(new.closing_count)
      || ', expected ' || fuhao_rm(new.expected_close)
      || case when coalesce(new.pay_outs, 0) > 0
              then ' (after ' || fuhao_rm(new.pay_outs) || ' paid out)' else '' end
      || case
           when coalesce(new.variance, 0) = 0 then ', exact'
           when new.variance < 0 then ', SHORT ' || fuhao_rm(-new.variance)
           else ', OVER ' || fuhao_rm(new.variance)
         end;
    v_name := coalesce(fuhao_actor_name(), new.closed_by);

  elsif tg_op = 'UPDATE' then
    if new.opening_float is distinct from old.opening_float then
      v_changes := v_changes || jsonb_build_object('opening_float', jsonb_build_object('from', old.opening_float, 'to', new.opening_float));
    end if;
    if new.closing_count is distinct from old.closing_count then
      v_changes := v_changes || jsonb_build_object('closing_count', jsonb_build_object('from', old.closing_count, 'to', new.closing_count));
    end if;
    if new.expected_close is distinct from old.expected_close then
      v_changes := v_changes || jsonb_build_object('expected_close', jsonb_build_object('from', old.expected_close, 'to', new.expected_close));
    end if;
    if new.variance is distinct from old.variance then
      v_changes := v_changes || jsonb_build_object('variance', jsonb_build_object('from', old.variance, 'to', new.variance));
    end if;
    if new.closed_at is distinct from old.closed_at then
      v_changes := v_changes || jsonb_build_object('closed_at', jsonb_build_object('from', old.closed_at, 'to', new.closed_at));
    end if;
    if v_changes = '{}'::jsonb then
      return null;
    end if;
    if v_float_reason is not null and v_changes ? 'opening_float' then
      v_action := 'float_correction';
      v_reason := 'Corrected opening float ' || fuhao_rm(old.opening_float) || ' → ' || fuhao_rm(new.opening_float)
        || ' (shift opened ' || to_char(new.opened_at at time zone 'Asia/Kuala_Lumpur', 'DD Mon HH12:MI AM') || ')'
        || case when new.variance is not null
                then '. Difference now '
                     || case when new.variance = 0 then 'exact'
                             when new.variance < 0 then 'SHORT ' || fuhao_rm(-new.variance)
                             else 'OVER ' || fuhao_rm(new.variance) end
                else '' end
        || '. Reason: ' || v_float_reason;
    else
      v_action := 'shift_change';
      v_reason := case when new.closed_at is null and old.closed_at is not null
                       then 'Reopened a closed shift'
                       else 'Edited shift: ' || (select string_agg(replace(k, '_', ' '), ', ') from jsonb_object_keys(v_changes) k)
                  end;
    end if;
    v_name := fuhao_actor_name();

  else -- DELETE
    v_action := 'shift_change';
    v_reason := 'Deleted shift opened ' || to_char(old.opened_at at time zone 'Asia/Kuala_Lumpur', 'DD Mon HH12:MI AM')
      || ' (float ' || fuhao_rm(old.opening_float) || ')';
    v_name := fuhao_actor_name();
  end if;

  insert into public.order_logs (action, reason, actor_email, actor_name, details)
  values (v_action, v_reason, fuhao_actor_email(), v_name,
          jsonb_build_object(
            'shift_id', v_row.id,
            'business_date', v_row.business_date,
            'opened_at', v_row.opened_at,
            'opened_by', v_row.opened_by,
            'opening_float', v_row.opening_float,
            'closed_at', v_row.closed_at,
            'closed_by', v_row.closed_by,
            'closing_count', v_row.closing_count,
            'cash_sales', v_row.cash_sales,
            'cash_refunds', v_row.cash_refunds,
            'pay_outs', v_row.pay_outs,
            'expected_close', v_row.expected_close,
            'variance', v_row.variance,
            'notes', v_row.notes
          )
          || case when v_changes <> '{}'::jsonb then jsonb_build_object('changes', v_changes) else '{}'::jsonb end
          || case when v_action = 'float_correction' then jsonb_build_object('correction_reason', v_float_reason) else '{}'::jsonb end);

  return null;
end;
$$;
drop trigger if exists shift_opens_audit on public.shift_opens;
create trigger shift_opens_audit after insert or update or delete on public.shift_opens
  for each row execute function public.fuhao_shift_audit();

-- ── 7. Expense log: drawer pay outs get their own action ─────────────────

create or replace function public.fuhao_expense_audit()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_row public.expenses;
  v_what text;
  v_reason text;
  v_changes jsonb := '{}'::jsonb;
  v_col text;
  v_drawer boolean;
  v_kind_label text;
begin
  if tg_op = 'DELETE' then v_row := old; else v_row := new; end if;
  v_drawer := coalesce(v_row.paid_from_drawer, false)
              or (tg_op = 'UPDATE' and coalesce(old.paid_from_drawer, false));
  v_kind_label := case v_row.kind
    when 'wages' then 'Staff wages' when 'meal' then 'Staff meal'
    when 'purchase' then 'Daily purchase' when 'other' then 'Other expense'
    when 'rent' then 'Rent' when 'utility' then 'Utility' else coalesce(v_row.kind, 'expense') end;

  if v_drawer then
    v_what := fuhao_rm(v_row.amount) || ' from the drawer'
      || coalesce(' · ' || nullif(trim(coalesce(v_row.description, v_row.supplier, v_row.staff_name, '')), ''), '')
      || ' (' || v_kind_label || ')';
  else
    v_what := fuhao_rm(v_row.amount)
      || coalesce(' · ' || nullif(trim(coalesce(v_row.staff_name, v_row.supplier, v_row.description, '')), ''), '')
      || ' (' || coalesce(v_row.kind, 'expense')
      || coalesce(', ' || nullif(replace(v_row.payment_method, '_', ' '), ''), '') || ')';
  end if;

  if tg_op = 'INSERT' then
    v_reason := case when v_drawer then 'Paid out ' else 'Added expense ' end || v_what;
  elsif tg_op = 'DELETE' then
    v_reason := case when v_drawer then 'Deleted pay out ' else 'Deleted expense ' end || v_what;
  else
    foreach v_col in array array['kind', 'business_date', 'amount', 'payment_method', 'description',
                                 'supplier', 'staff_name', 'hours', 'normal_wage', 'ot_amount',
                                 'other_amount', 'note', 'receipt_url', 'paid_from_drawer'] loop
      if (to_jsonb(new) -> v_col) is distinct from (to_jsonb(old) -> v_col) then
        v_changes := v_changes || jsonb_build_object(v_col, jsonb_build_object('from', to_jsonb(old) -> v_col, 'to', to_jsonb(new) -> v_col));
      end if;
    end loop;
    if v_changes = '{}'::jsonb then
      return null;
    end if;
    v_reason := case when v_drawer then 'Edited pay out ' else 'Edited expense ' end || v_what
      || case when v_changes ? 'amount' then ' (was ' || fuhao_rm(old.amount) || ')' else '' end;
  end if;

  insert into public.order_logs (action, reason, actor_email, actor_name, details)
  values (case when v_drawer then 'pay_out' else 'expense' end,
          v_reason, fuhao_actor_email(), fuhao_actor_name(),
          jsonb_build_object(
            'change', lower(tg_op),
            'expense_id', v_row.id,
            'kind', v_row.kind,
            'business_date', v_row.business_date,
            'amount', v_row.amount,
            'payment_method', v_row.payment_method,
            'paid_from_drawer', v_row.paid_from_drawer,
            'shift_id', v_row.shift_id,
            'created_by', v_row.created_by
          ) || case when v_changes <> '{}'::jsonb then jsonb_build_object('changes', v_changes) else '{}'::jsonb end);
  return null;
end;
$$;
drop trigger if exists expenses_audit on public.expenses;
create trigger expenses_audit after insert or update or delete on public.expenses
  for each row execute function public.fuhao_expense_audit();

commit;
