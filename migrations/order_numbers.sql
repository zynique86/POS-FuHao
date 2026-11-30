-- ============================================================================
--  FUHAO POS — Readable order numbers
--
--  Every order and restock request gets a short number staff can call out.
--  A letter says what it is, the number restarts every business day
--  (Malaysia time) and each letter counts on its own:
--
--    D-012   dine-in      (shown with the table: "D-012 · Table 5")
--    T-005   take away    (same number as the take away #5 from takeaway.sql)
--    P-003   phone order  (letter reserved; no phone order type yet)
--    R-003   restock request
--
--  Numbers are padded to 3 digits and keep growing past 999 (D-1000).
--  The letter and padding are added by the app and printer service; the
--  database stores only the number.
--
--  1) orders.order_no             daily number per order type.
--  2) restock_requests.restock_no daily restock number.
--  3) Triggers hand the numbers out on insert.  A per-type lock means two
--     tablets sending at the same moment get D-004 and D-005, never two
--     D-004s, and a unique index backs that up.  Nothing that inserts
--     orders (send_order, the app) has to change.
--  4) Existing orders and restock requests are numbered too, day by day in
--     the order they were made, so old orders show a number as well.
--     Take away orders keep their existing take away number.
--
--  Safe to re-run.
-- ============================================================================

alter table public.orders           add column if not exists order_no   integer;
alter table public.restock_requests add column if not exists restock_no integer;

-- ---------------------------------------------------------------------------
-- Number existing rows (only rows that have no number yet).
-- ---------------------------------------------------------------------------
update public.orders o
set order_no = o.takeaway_no
where o.order_no is null
  and o.order_type = 'takeaway'
  and o.takeaway_no is not null;

with ranked as (
  select id,
         row_number() over (
           partition by timezone('Asia/Kuala_Lumpur', created_at)::date, order_type
           order by created_at, id
         ) as rn,
         timezone('Asia/Kuala_Lumpur', created_at)::date as d,
         order_type
  from public.orders
  where order_no is null
),
base as (
  select timezone('Asia/Kuala_Lumpur', created_at)::date as d, order_type,
         max(order_no) as top
  from public.orders
  where order_no is not null
  group by 1, 2
)
update public.orders o
set order_no = coalesce(b.top, 0) + r.rn
from ranked r
left join base b on b.d = r.d and b.order_type = r.order_type
where o.id = r.id;

with ranked as (
  select id,
         row_number() over (
           partition by timezone('Asia/Kuala_Lumpur', requested_at)::date
           order by requested_at, id
         ) as rn,
         timezone('Asia/Kuala_Lumpur', requested_at)::date as d
  from public.restock_requests
  where restock_no is null
),
base as (
  select timezone('Asia/Kuala_Lumpur', requested_at)::date as d, max(restock_no) as top
  from public.restock_requests
  where restock_no is not null
  group by 1
)
update public.restock_requests r
set restock_no = coalesce(b.top, 0) + x.rn
from ranked x
left join base b on b.d = x.d
where r.id = x.id;

-- One number per type per business day.
create unique index if not exists orders_order_no_per_day
  on public.orders ((timezone('Asia/Kuala_Lumpur', created_at)::date), order_type, order_no)
  where order_no is not null;

create unique index if not exists restock_requests_restock_no_per_day
  on public.restock_requests ((timezone('Asia/Kuala_Lumpur', requested_at)::date), restock_no)
  where restock_no is not null;

-- ---------------------------------------------------------------------------
-- Hand out numbers on insert.
-- SECURITY DEFINER so the "highest number today" lookup sees every row even
-- if row-level security on the table ever hides some rows from staff.  It
-- only reads numbers and writes the new row's own number.
-- ---------------------------------------------------------------------------
create or replace function public.assign_order_no()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_type text := coalesce(new.order_type, 'dine_in');
  v_day  date := timezone('Asia/Kuala_Lumpur', coalesce(new.created_at, now()))::date;
begin
  if new.order_no is not null then
    return new;
  end if;

  -- Take away orders already get a daily number from send_order(); use it
  -- so "#5" and "T-005" are the same order.
  if v_type = 'takeaway' and new.takeaway_no is not null then
    new.order_no := new.takeaway_no;
    return new;
  end if;

  perform pg_advisory_xact_lock(hashtext('fuhao_order_no:' || v_type));
  select coalesce(max(order_no), 0) + 1 into new.order_no
  from public.orders
  where order_type = v_type
    and order_no is not null
    and timezone('Asia/Kuala_Lumpur', created_at)::date = v_day;

  if v_type = 'takeaway' and new.takeaway_no is null then
    new.takeaway_no := new.order_no;
  end if;
  return new;
end;
$$;

drop trigger if exists orders_assign_order_no on public.orders;
create trigger orders_assign_order_no
  before insert on public.orders
  for each row execute function public.assign_order_no();

create or replace function public.assign_restock_no()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_day date := timezone('Asia/Kuala_Lumpur', coalesce(new.requested_at, now()))::date;
begin
  if new.restock_no is not null then
    return new;
  end if;
  perform pg_advisory_xact_lock(hashtext('fuhao_restock_no'));
  select coalesce(max(restock_no), 0) + 1 into new.restock_no
  from public.restock_requests
  where restock_no is not null
    and timezone('Asia/Kuala_Lumpur', requested_at)::date = v_day;
  return new;
end;
$$;

drop trigger if exists restock_requests_assign_restock_no on public.restock_requests;
create trigger restock_requests_assign_restock_no
  before insert on public.restock_requests
  for each row execute function public.assign_restock_no();

-- Trigger functions are not meant to be called directly.
revoke execute on function public.assign_order_no()   from public, anon, authenticated;
revoke execute on function public.assign_restock_no() from public, anon, authenticated;

notify pgrst, 'reload schema';
