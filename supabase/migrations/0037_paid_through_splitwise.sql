-- 0037: Support planned payments made through Splitwise.
-- Configure splitwise_payable explicitly in seed data or per-item setup; no vendor names are inferred.

alter table planned_transactions
  add column if not exists splitwise_payable boolean not null default false;

comment on column planned_transactions.splitwise_payable is
  'The sheet offers "On Splitwise" when posting this row or paying into it. Scope only: '
  'it decides which items ask the question, not what a Splitwise posting means [0037].';

create or replace view v_planned_progress with (security_invoker = true) as
  select p.id,
         p.name,
         p.expected_on,
         p.amount_minor,
         coalesce(paid.minor, 0)                                        as drawn_minor,
         greatest(p.amount_minor - coalesce(paid.minor, 0), 0)           as left_minor,
         greatest(coalesce(paid.minor, 0) - p.amount_minor, 0)           as over_minor,
         coalesce(paid.n, 0)                                             as draw_count,
         coalesce(paid.last_on, null)                                    as last_drawn_on,
         p.is_pot,
         p.splitwise_payable
  from planned_transactions p
  left join lateral (
    select coalesce(sum(x.amount_minor), 0) as minor,
           count(*)::int                    as n,
           max((x.occurred_at at time zone 'Asia/Kolkata')::date) as last_on
    from transactions x
    where x.planned_transaction_id = p.id and x.direction = 'debit'
  ) paid on true
  where not p.posted and p.direction = 'debit';

drop function if exists change_planned_amount(uuid, numeric, timestamptz, boolean, boolean);

create or replace function change_planned_amount(
  p_id             uuid,
  p_rupees         numeric,
  p_post_at        timestamptz default null,
  p_move_baseline  boolean     default false,
  p_following      boolean     default false,
  p_on_splitwise   boolean     default false
)
returns table (
  old_minor            bigint,
  new_minor            bigint,
  rows_changed         int,
  delta_in_horizon_minor bigint,
  baseline_moved       boolean,
  old_baseline_minor   bigint,
  new_baseline_minor   bigint,
  transaction_id       uuid
)
language plpgsql security invoker set search_path = public as $$
declare
  p          planned_transactions%rowtype;
  g          goals%rowtype;
  new_m      bigint;
  batch      uuid := gen_random_uuid();
  r          record;
  delta_h    bigint := 0;
  n_changed  int := 0;
  rem_days   int;
  old_b      bigint;
  new_b      bigint;
  moved      boolean := false;
  txn_id     uuid;
begin
  select * into p from planned_transactions where id = p_id for update;
  if not found then raise exception 'No such scheduled item'; end if;
  if p.posted then raise exception 'Already posted'; end if;
  if p.is_pot then
    raise exception 'A pot is paid as you go, not changed here';
  end if;
  if p.direction <> 'debit' then raise exception 'Only a debit can be changed here'; end if;

  if p_on_splitwise then
    if p_post_at is null then
      raise exception 'On Splitwise only means something when it is posted';
    end if;
    if not p.splitwise_payable then
      raise exception 'This item is not paid through Splitwise';
    end if;
  end if;

  if p_rupees is null or p_rupees <= 0 then raise exception 'Not a valid amount'; end if;
  if p_rupees * 100 <> round(p_rupees * 100) then
    raise exception 'Rupees and paise only';
  end if;
  new_m := round(p_rupees * 100)::bigint;

  select * into g from goals where is_primary;

  old_minor := p.amount_minor;

  for r in
    select x.id, x.name, x.expected_on, x.amount_minor, 0 as ord
    from planned_transactions x where x.id = p_id
    union all
    select s.id, s.name, s.expected_on, s.amount_minor, 1
    from planned_siblings(p_id) s where p_following
    order by ord, expected_on
  loop
    if r.amount_minor = new_m then continue; end if;

    insert into committed_amount_changes
      (planned_transaction_id, name, expected_on, old_minor, new_minor, batch_id)
    values (r.id, r.name, r.expected_on, r.amount_minor, new_m, batch);

    update planned_transactions set amount_minor = new_m where id = r.id;
    n_changed := n_changed + 1;
    if r.expected_on <= g.target_date then
      delta_h := delta_h + (new_m - r.amount_minor);
    end if;
  end loop;

  old_b := g.baseline_weekly_minor;
  new_b := old_b;
  select remaining_days into rem_days from v_goal_state;

  if p_move_baseline and delta_h <> 0 and coalesce(rem_days, 0) >= 1 then
    new_b := old_b - round(delta_h * 7.0 / rem_days)::bigint;

    insert into goal_changes
      (goal_id, old_target_minor, new_target_minor, old_target_date, new_target_date,
       old_baseline_weekly_minor, new_baseline_weekly_minor, reason, effective_at, applied)
    values
      (g.id, g.target_minor, g.target_minor, g.target_date, g.target_date,
       old_b, new_b,
       format('Scheduled amount changed: "%s" %s -> %s%s',
              p.name,
              to_char(p.amount_minor / 100.0, 'FM999999990.00'),
              to_char(new_m / 100.0, 'FM999999990.00'),
              case when n_changed > 1
                   then format(' (and %s later) -- %s in the horizon', n_changed - 1,
                               to_char(delta_h / 100.0, 'FM999999990.00'))
                   else '' end),
       clock_timestamp(), true);

    update goals set baseline_weekly_minor = new_b where id = g.id;
    moved := true;

    update committed_amount_changes
       set baseline_moved = true, old_baseline_minor = old_b, new_baseline_minor = new_b
     where batch_id = batch and expected_on <= g.target_date;
  end if;

  if p_post_at is not null then
    insert into transactions
      (occurred_at, posted_at, amount_minor, my_share_minor, direction,
       account_id, category_id, source, planned_transaction_id, affects_balance)
    values
      (p_post_at, (now() at time zone 'Asia/Kolkata')::date, new_m, new_m, 'debit',
       p.account_id, p.category_id, 'app', p.id, not p_on_splitwise)
    returning id into txn_id;

    update planned_transactions set posted = true where id = p.id;
    update committed_amount_changes set posted_with_change = true
     where batch_id = batch and planned_transaction_id = p.id;
  end if;

  new_minor := new_m;
  rows_changed := n_changed;
  delta_in_horizon_minor := delta_h;
  baseline_moved := moved;
  old_baseline_minor := old_b;
  new_baseline_minor := new_b;
  transaction_id := txn_id;
  return next;
end $$;

create or replace function planned_baseline_held(p_id uuid)
returns bigint language sql stable security invoker set search_path = public as $$
  select p.amount_minor - coalesce((
    select sum(c.new_minor - c.old_minor)
    from committed_amount_changes c, goals g
    where c.planned_transaction_id = p.id
      and not c.baseline_moved
      and g.is_primary and c.expected_on <= g.target_date), 0)
  from planned_transactions p where p.id = p_id
$$;

comment on function planned_baseline_held(uuid) is
  'The amount the weekly baseline is currently holding for a pending scheduled row: its '
  'amount less every in-horizon change that was logged without moving the baseline [0036].';

comment on function change_planned_amount(uuid, numeric, timestamptz, boolean, boolean, boolean) is
  'Redecide a pending scheduled one-off''s amount, log it, optionally post it at the '
  'new amount (on Splitwise, if it is a shareable item) and optionally move the '
  'baseline -- one transaction [0036, 0037].';

revoke all on function change_planned_amount(uuid, numeric, timestamptz, boolean, boolean, boolean)
  from public, anon;
grant execute on function change_planned_amount(uuid, numeric, timestamptz, boolean, boolean, boolean)
  to authenticated, service_role;
