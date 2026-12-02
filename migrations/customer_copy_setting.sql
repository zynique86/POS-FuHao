-- Customer copy on/off (Admin > Settings)
-- ---------------------------------------------------------------------------
-- Every time an order is sent, send_order() queues a "CUSTOMER COPY / 顧客聯"
-- slip (print_jobs.kind = 'order_summary') at the cashier printer. The shop
-- wants it off to save paper, with a switch to turn it back on.
--
-- This adds shop_settings.print_customer_copy (default OFF) and a BEFORE
-- INSERT trigger on print_jobs that drops 'order_summary' jobs while it is
-- off. send_order() itself is not changed, so kitchen / bar / front kitchen
-- tickets, VOID slips, bills and receipts are untouched.
--
-- Running this file stops the customer copy straight away.
-- To undo: tick "Print customer copy" in Admin > Settings, or run the
-- REVERT block at the bottom.
-- Safe to run more than once.

alter table public.shop_settings
  add column if not exists print_customer_copy boolean not null default false;

create or replace function public.fuhao_skip_customer_copy()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  if new.kind = 'order_summary'
     and not coalesce((select print_customer_copy from public.shop_settings where id = 1), false) then
    return null;  -- skip the insert: no customer copy is printed
  end if;
  return new;
end;
$$;

drop trigger if exists print_jobs_skip_customer_copy on public.print_jobs;
create trigger print_jobs_skip_customer_copy
  before insert on public.print_jobs
  for each row execute function public.fuhao_skip_customer_copy();

-- Log the switch in Order logs like the other settings.
create or replace function public.fuhao_settings_audit()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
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
  if new.print_customer_copy is distinct from old.print_customer_copy then
    v_changes := v_changes || jsonb_build_object('print_customer_copy', jsonb_build_object('from', old.print_customer_copy, 'to', new.print_customer_copy));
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
$function$;

-- Check (should show print_customer_copy = false and the trigger):
-- select print_customer_copy from public.shop_settings where id = 1;
-- select tgname from pg_trigger where tgname = 'print_jobs_skip_customer_copy';

-- REVERT (customer copy prints on every send again):
-- drop trigger if exists print_jobs_skip_customer_copy on public.print_jobs;
-- drop function if exists public.fuhao_skip_customer_copy();
