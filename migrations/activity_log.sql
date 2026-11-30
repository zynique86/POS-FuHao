-- ════════════════════════════════════════════════════════════════════════
-- Activity log: more actions in Order Logs
-- ════════════════════════════════════════════════════════════════════════
--
-- Adds these to public.order_logs, all written by database triggers so
-- nothing can skip them (an old app version, a direct API call, or an edit
-- in the Supabase dashboard is logged the same way):
--
--   shift_open     a shift is opened, with the opening float
--   shift_close    a shift is closed: counted vs expected cash, difference
--   shift_change   a shift's numbers edited, a shift reopened or deleted
--   expense        an expense added, edited or deleted
--   reprint        a customer receipt or bill reprinted
--   staff_change   a staff login added, removed, renamed, blocked or
--                  unblocked, email or password changed (Supabase Auth)
--   login          someone signed in (any device)
--   logout         someone signed out
--
-- Staff accounts are managed in the Supabase dashboard (Authentication >
-- Users), so the staff trigger sits on auth.users.  Sign-ins and sign-outs
-- come from auth.sessions.  Those two triggers swallow every error: a
-- logging problem must never stop anyone signing in.
--
-- A row with no actor_email was made outside the app, normally in the
-- Supabase dashboard.  The Order Logs page shows it as "Supabase dashboard".
--
-- Safe to run more than once.
-- ════════════════════════════════════════════════════════════════════════

-- ── 1. New log actions ───────────────────────────────────────────────────

alter table public.order_logs drop constraint if exists order_logs_action_check;
alter table public.order_logs add constraint order_logs_action_check
  check (action in (
    'remove_order', 'change_table', 'remove_item', 'custom_item',
    'discount', 'refund', 'menu_change', 'settings_change',
    'shift_open', 'shift_close', 'shift_change', 'expense', 'reprint',
    'staff_change', 'login', 'logout'
  ));

create index if not exists order_logs_action_created_idx
  on public.order_logs (action, created_at desc);

-- ── 2. Helpers ───────────────────────────────────────────────────────────

-- Is this email on the admin list?  Asks is_admin() itself (pretending to
-- be that email for one call), so the admin list stays in one place.
create or replace function public.fuhao_is_admin_email(p_email text)
returns boolean language plpgsql set search_path = public as $$
declare
  v_old text := current_setting('request.jwt.claims', true);
  v_result boolean;
begin
  if coalesce(trim(p_email), '') = '' then
    return false;
  end if;
  perform set_config('request.jwt.claims', jsonb_build_object('email', lower(trim(p_email)))::text, true);
  v_result := public.is_admin();
  perform set_config('request.jwt.claims', coalesce(v_old, ''), true);
  return coalesce(v_result, false);
end;
$$;

create or replace function public.fuhao_rm(p numeric)
returns text language sql immutable as $$
  select 'RM ' || to_char(coalesce(p, 0), 'FM999999990.00');
$$;

-- ── 3. Shifts ────────────────────────────────────────────────────────────

create or replace function public.fuhao_shift_audit()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_row public.shift_opens;
  v_action text;
  v_reason text;
  v_changes jsonb := '{}'::jsonb;
  v_name text;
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
    v_action := 'shift_change';
    v_reason := case when new.closed_at is null and old.closed_at is not null
                     then 'Reopened a closed shift'
                     else 'Edited shift: ' || (select string_agg(replace(k, '_', ' '), ', ') from jsonb_object_keys(v_changes) k)
                end;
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
            'expected_close', v_row.expected_close,
            'variance', v_row.variance,
            'notes', v_row.notes
          ) || case when v_changes <> '{}'::jsonb then jsonb_build_object('changes', v_changes) else '{}'::jsonb end);

  return null;
end;
$$;
drop trigger if exists shift_opens_audit on public.shift_opens;
create trigger shift_opens_audit after insert or update or delete on public.shift_opens
  for each row execute function public.fuhao_shift_audit();

-- ── 4. Expenses ──────────────────────────────────────────────────────────

create or replace function public.fuhao_expense_audit()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_row public.expenses;
  v_what text;
  v_reason text;
  v_changes jsonb := '{}'::jsonb;
  v_col text;
begin
  if tg_op = 'DELETE' then v_row := old; else v_row := new; end if;
  v_what := fuhao_rm(v_row.amount)
    || coalesce(' · ' || nullif(trim(coalesce(v_row.staff_name, v_row.supplier, v_row.description, '')), ''), '')
    || ' (' || coalesce(v_row.kind, 'expense')
    || coalesce(', ' || nullif(replace(v_row.payment_method, '_', ' '), ''), '') || ')';

  if tg_op = 'INSERT' then
    v_reason := 'Added expense ' || v_what;
  elsif tg_op = 'DELETE' then
    v_reason := 'Deleted expense ' || v_what;
  else
    foreach v_col in array array['kind', 'business_date', 'amount', 'payment_method', 'description',
                                 'supplier', 'staff_name', 'hours', 'normal_wage', 'ot_amount',
                                 'other_amount', 'note', 'receipt_url'] loop
      if (to_jsonb(new) -> v_col) is distinct from (to_jsonb(old) -> v_col) then
        v_changes := v_changes || jsonb_build_object(v_col, jsonb_build_object('from', to_jsonb(old) -> v_col, 'to', to_jsonb(new) -> v_col));
      end if;
    end loop;
    if v_changes = '{}'::jsonb then
      return null;
    end if;
    v_reason := 'Edited expense ' || v_what
      || case when v_changes ? 'amount' then ' (was ' || fuhao_rm(old.amount) || ')' else '' end;
  end if;

  insert into public.order_logs (action, reason, actor_email, actor_name, details)
  values ('expense', v_reason, fuhao_actor_email(), fuhao_actor_name(),
          jsonb_build_object(
            'change', lower(tg_op),
            'expense_id', v_row.id,
            'kind', v_row.kind,
            'business_date', v_row.business_date,
            'amount', v_row.amount,
            'payment_method', v_row.payment_method,
            'created_by', v_row.created_by
          ) || case when v_changes <> '{}'::jsonb then jsonb_build_object('changes', v_changes) else '{}'::jsonb end);
  return null;
end;
$$;
drop trigger if exists expenses_audit on public.expenses;
create trigger expenses_audit after insert or update or delete on public.expenses
  for each row execute function public.fuhao_expense_audit();

-- ── 5. Receipt reprints ──────────────────────────────────────────────────
-- The cashier's Reprint button queues a receipt print job marked reprint.

create or replace function public.fuhao_reprint_audit()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_order public.orders;
begin
  if new.kind <> 'receipt' or coalesce(new.payload ->> 'reprint', 'false') <> 'true' then
    return null;
  end if;
  select * into v_order from public.orders where id = new.order_id;

  insert into public.order_logs (order_id, table_number, action, reason, actor_email, actor_name, details)
  values (new.order_id, v_order.table_number, 'reprint',
          case when v_order.paid_at is null then 'Reprinted bill (not paid yet)'
               else 'Reprinted receipt' || coalesce(' #' || lpad(v_order.receipt_no::text, 6, '0'), '') end,
          fuhao_actor_email(), fuhao_actor_name(),
          jsonb_build_object(
            'print_job_id', new.id,
            'order_type', v_order.order_type,
            'receipt_no', v_order.receipt_no,
            'paid', v_order.paid_at is not null,
            'amount', v_order.total
          ));
  return null;
end;
$$;
drop trigger if exists print_jobs_reprint_audit on public.print_jobs;
create trigger print_jobs_reprint_audit after insert on public.print_jobs
  for each row execute function public.fuhao_reprint_audit();

-- ── 6. Staff logins (Supabase Auth users) ────────────────────────────────

create or replace function public.fuhao_staff_label(p_email text, p_meta jsonb)
returns text language sql immutable as $$
  select coalesce(nullif(trim(p_meta ->> 'name'), ''), nullif(split_part(coalesce(p_email, ''), '@', 1), ''), 'unknown')
         || coalesce(' (' || p_email || ')', '');
$$;

create or replace function public.fuhao_staff_audit()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_reason text;
  v_changes jsonb := '{}'::jsonb;
  v_id uuid;
  v_email text;
  v_meta jsonb;
  v_parts text[] := '{}';
begin
  begin
    if tg_op = 'DELETE' then
      v_id := old.id; v_email := old.email; v_meta := old.raw_user_meta_data;
    else
      v_id := new.id; v_email := new.email; v_meta := new.raw_user_meta_data;
    end if;

    if tg_op = 'INSERT' then
      v_reason := 'Staff login added: ' || fuhao_staff_label(v_email, v_meta)
        || case when fuhao_is_admin_email(v_email) then ' · admin' else ' · staff' end;
    elsif tg_op = 'DELETE' then
      v_reason := 'Staff login removed: ' || fuhao_staff_label(v_email, v_meta);
    else
      if new.email is distinct from old.email then
        v_changes := v_changes || jsonb_build_object('email', jsonb_build_object('from', old.email, 'to', new.email));
        v_parts := v_parts || ('email ' || coalesce(old.email, '—') || ' → ' || coalesce(new.email, '—'));
      end if;
      if (new.raw_user_meta_data ->> 'name') is distinct from (old.raw_user_meta_data ->> 'name') then
        v_changes := v_changes || jsonb_build_object('name', jsonb_build_object('from', old.raw_user_meta_data ->> 'name', 'to', new.raw_user_meta_data ->> 'name'));
        v_parts := v_parts || ('name ' || coalesce(old.raw_user_meta_data ->> 'name', '—') || ' → ' || coalesce(new.raw_user_meta_data ->> 'name', '—'));
      end if;
      if new.encrypted_password is distinct from old.encrypted_password then
        v_changes := v_changes || jsonb_build_object('password', 'changed');
        v_parts := v_parts || 'password changed'::text;
      end if;
      if (coalesce(new.banned_until > now(), false)) is distinct from (coalesce(old.banned_until > now(), false)) then
        v_changes := v_changes || jsonb_build_object('blocked', jsonb_build_object('from', old.banned_until, 'to', new.banned_until));
        v_parts := v_parts || case when coalesce(new.banned_until > now(), false) then 'blocked' else 'unblocked' end;
      end if;
      if new.deleted_at is distinct from old.deleted_at then
        v_changes := v_changes || jsonb_build_object('deleted_at', jsonb_build_object('from', old.deleted_at, 'to', new.deleted_at));
        v_parts := v_parts || case when new.deleted_at is not null then 'removed' else 'restored' end;
      end if;
      if new.email_confirmed_at is not null and old.email_confirmed_at is null then
        v_changes := v_changes || jsonb_build_object('email_confirmed', true);
        v_parts := v_parts || 'email confirmed'::text;
      end if;
      if v_changes = '{}'::jsonb then
        return null;
      end if;
      v_reason := 'Staff login ' || fuhao_staff_label(new.email, new.raw_user_meta_data) || ': ' || array_to_string(v_parts, ', ');
    end if;

    insert into public.order_logs (action, reason, actor_email, actor_name, details)
    values ('staff_change', v_reason, fuhao_actor_email(), fuhao_actor_name(),
            jsonb_build_object(
              'change', lower(tg_op),
              'user_id', v_id,
              'email', v_email,
              'name', v_meta ->> 'name',
              'admin', fuhao_is_admin_email(v_email)
            ) || case when v_changes <> '{}'::jsonb then jsonb_build_object('changes', v_changes) else '{}'::jsonb end);
  exception when others then
    raise warning 'fuhao_staff_audit skipped: %', sqlerrm;
  end;
  return null;
end;
$$;
drop trigger if exists fuhao_staff_audit on auth.users;
create trigger fuhao_staff_audit after insert or update or delete on auth.users
  for each row execute function public.fuhao_staff_audit();

-- ── 7. Sign in / sign out ────────────────────────────────────────────────
-- A sign-in creates a row in auth.sessions; signing out deletes it.  Token
-- refreshes only update the row, so they are not logged.

create or replace function public.fuhao_session_audit()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_user_id uuid;
  v_session_id uuid;
  v_started timestamptz;
  v_agent text;
  v_ip text;
  v_email text;
  v_meta jsonb;
  v_name text;
  v_minutes integer;
begin
  begin
    if tg_op = 'DELETE' then
      v_user_id := old.user_id; v_session_id := old.id; v_started := old.created_at;
      v_agent := old.user_agent; v_ip := host(old.ip);
    else
      v_user_id := new.user_id; v_session_id := new.id; v_started := new.created_at;
      v_agent := new.user_agent; v_ip := host(new.ip);
    end if;
    select u.email, u.raw_user_meta_data into v_email, v_meta from auth.users u where u.id = v_user_id;
    v_name := coalesce(nullif(trim(v_meta ->> 'name'), ''), nullif(split_part(coalesce(v_email, ''), '@', 1), ''));
    -- When a staff login is removed its sessions go with it, after the user
    -- row is gone: take the name from that session's sign-in entry.
    if v_email is null and tg_op = 'DELETE' then
      select l.actor_email, l.actor_name into v_email, v_name
      from public.order_logs l
      where l.action = 'login' and l.details ->> 'session_id' = v_session_id::text
      order by l.id desc limit 1;
    end if;

    if tg_op = 'DELETE' then
      v_minutes := greatest(0, floor(extract(epoch from (now() - coalesce(v_started, now()))) / 60))::integer;
    end if;

    insert into public.order_logs (action, reason, actor_email, actor_name, details)
    values (case when tg_op = 'INSERT' then 'login' else 'logout' end,
            case when tg_op = 'INSERT' then 'Signed in'
                 when not exists (select 1 from auth.users u where u.id = v_user_id) then 'Signed out (login removed)'
                 else 'Signed out after ' ||
                      case when v_minutes < 60 then v_minutes || ' min'
                           else (v_minutes / 60) || ' h ' || (v_minutes % 60) || ' min' end
            end,
            lower(v_email), v_name,
            jsonb_build_object(
              'session_id', v_session_id,
              'user_id', v_user_id,
              'signed_in_at', v_started,
              'user_agent', left(v_agent, 300),
              'ip', v_ip,
              'admin', fuhao_is_admin_email(v_email)
            ));
  exception when others then
    raise warning 'fuhao_session_audit skipped: %', sqlerrm;
  end;
  return null;
end;
$$;
drop trigger if exists fuhao_session_audit on auth.sessions;
create trigger fuhao_session_audit after insert or delete on auth.sessions
  for each row execute function public.fuhao_session_audit();

-- ── 8. Permissions ───────────────────────────────────────────────────────
-- Trigger functions are never called directly.

revoke execute on function public.fuhao_shift_audit() from public, anon, authenticated;
revoke execute on function public.fuhao_expense_audit() from public, anon, authenticated;
revoke execute on function public.fuhao_reprint_audit() from public, anon, authenticated;
revoke execute on function public.fuhao_staff_audit() from public, anon, authenticated;
revoke execute on function public.fuhao_session_audit() from public, anon, authenticated;
