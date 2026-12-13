-- A random walk over the Splitwise position. Not part of regression.sql: it is long, it is
-- randomised, and it answers one question the hand-written cases cannot.
--
--   npx supabase db query --linked -f supabase/tests/position-walk.sql
--
-- The question: after ANY sequence of inserts (some dated in the future), edits, deletes,
-- restores of a deleted row (original id, original or fresh created_at, same or different
-- values) and readings saved the way the app saves them, does the position still equal
-- "a constant plus the sum of every existing counted row's delta"? If it does, no row was
-- ever counted twice or lost, whatever the order things happened in. That is invariant (b)
-- of [0040]-[0042]; deleting a counted row lowering the position by exactly its delta is
-- invariant (a), checked at every delete.
--
-- Needs migrations through 0042 (it saves readings through save_splitwise_reading). It
-- changes the seed's nothing: the whole file runs in one transaction and rolls back.
--
-- Last line of output is the summary: `violations=0`. On the schema as it stood before
-- [0040] the same walk reports well over a hundred, which is how it was checked to be able
-- to see the bugs at all. A violation line names the step and the operation that caused it.
-- To explore, change the seed (setseed) or the step count below.

begin;

create temp table _v (seq serial primary key, line text);
create temp table _own (id uuid primary key);
create temp table _gone as select * from transactions where false;

-- Clean slate inside this rolled-back transaction: no pre-existing future-dated rows, so the
-- oracle is exact. (Edits only occurred_at, so no adjustment is logged.)
update transactions set occurred_at = now() - interval '2 days'
 where occurred_at > now() - interval '1 hour';

do $$
declare
  acct  uuid := (select id from accounts where role = 'spending' and is_active);
  cat   uuid := (select id from categories where name = 'Misc');
  asset uuid := (select id from assets where name = 'Splitwise');
  rid uuid; op int; kind int; a bigint; s bigint; steps int := 600;
  e0 bigint; e1 bigint; k0 bigint; k bigint; d bigint; r transactions%rowtype;
  viol int := 0; nins int := 0; ned int := 0; ndel int := 0; nsnap int := 0; nres int := 0;
  sumd bigint; fresh boolean;
begin
  perform setseed(0.37);
  delete from asset_snapshots where asset_id = asset;
  insert into asset_snapshots (asset_id, as_of, value_minor, derived_minor, taken_at)
    values (asset, (now() at time zone 'Asia/Kolkata')::date, 500000, 500000, clock_timestamp());

  select coalesce(sum(splitwise_delta(t)), 0) into sumd
    from transactions t where not t.is_transfer and t.recurring_rule_id is null;
  select expected_minor into e0 from v_splitwise_position;
  k0 := e0 - sumd;

  for i in 1..steps loop
    perform pg_sleep(0.001);
    op := floor(random() * 11)::int;

    if op <= 3 or (select count(*) from _own) = 0 then               -- insert
      kind := floor(random() * 5)::int;
      a := 100 + floor(random() * 200000)::bigint;
      s := case kind when 0 then floor(random() * a)::bigint when 1 then a else 0 end;
      insert into transactions (occurred_at, created_at, amount_minor, my_share_minor, direction, source,
                                account_id, category_id, affects_balance, settles_split)
      values (case when random() < 0.3 then clock_timestamp() + interval '5 days'
                   else clock_timestamp() end,
              clock_timestamp(), a, s,
              case when kind in (2, 3) then 'credit'::txn_direction else 'debit'::txn_direction end,
              'manual', acct, cat, kind <> 1, kind = 2)
      returning id into rid;
      insert into _own values (rid); nins := nins + 1;

    elsif op <= 5 then                                              -- edit
      select * into r from transactions where id = (select id from _own order by random() limit 1);
      if r.id is not null then
        if r.direction = 'debit' and r.affects_balance then
          update transactions set my_share_minor = floor(random() * (amount_minor + 1))::bigint where id = r.id;
        elsif r.direction = 'debit' then
          a := 100 + floor(random() * 200000)::bigint;
          update transactions set amount_minor = a, my_share_minor = a where id = r.id;
        else
          update transactions set amount_minor = 100 + floor(random() * 200000)::bigint where id = r.id;
        end if;
        ned := ned + 1;
      end if;

    elsif op <= 7 then                                              -- delete
      select * into r from transactions where id = (select id from _own order by random() limit 1);
      if r.id is not null then
        d := splitwise_delta(r);
        select expected_minor into e0 from v_splitwise_position;
        insert into _gone select * from transactions where id = r.id;
        delete from transactions where id = r.id;
        delete from _own where id = r.id;
        select expected_minor into e1 from v_splitwise_position;
        ndel := ndel + 1;
        if e1 <> e0 - d then
          viol := viol + 1;
          insert into _v (line) values ('step ' || i || ' DELETE: expected moved ' || (e1 - e0) || ', wanted ' || (-d));
        end if;
      end if;

    elsif op = 8 then                                               -- a new reading, the app's way
      select expected_minor into e0 from v_splitwise_position;
      perform save_splitwise_reading(round((e0 + floor(random() * 2000)::bigint) / 100.0, 2)::text);
      nsnap := nsnap + 1;
      select expected_minor into e1 from v_splitwise_position;
      if e1 <> e0 then
        viol := viol + 1;
        insert into _v (line) values ('step ' || i || ' READING: saving the derived figure moved it by ' || (e1 - e0));
      end if;

    else                                                            -- put a deleted row back
      select * into r from _gone order by random() limit 1;
      if r.id is not null then
        fresh := random() < 0.5;
        select expected_minor into e0 from v_splitwise_position;
        if fresh then update _gone set created_at = clock_timestamp() where id = r.id; end if;
        if random() < 0.5 then                                      -- a stale copy: different values
          if r.direction = 'debit' and r.affects_balance then
            update _gone set my_share_minor = floor(random() * (amount_minor + 1))::bigint where id = r.id;
          elsif r.direction = 'debit' then
            a := 100 + floor(random() * 200000)::bigint;
            update _gone set amount_minor = a, my_share_minor = a where id = r.id;
          else
            update _gone set amount_minor = 100 + floor(random() * 200000)::bigint where id = r.id;
          end if;
        end if;
        insert into transactions select * from _gone where id = r.id;
        select splitwise_delta(t) into d from transactions t where t.id = r.id;
        delete from _gone where id = r.id;
        insert into _own values (r.id) on conflict do nothing;
        select expected_minor into e1 from v_splitwise_position;
        nres := nres + 1;
        -- A restored row counts for exactly its delta, whichever way it comes back.
        if e1 <> e0 + d then
          viol := viol + 1;
          insert into _v (line) values ('step ' || i || ' RESTORE(' || case when fresh then 'fresh' else 'original' end
                                       || '): expected moved ' || (e1 - e0) || ', wanted ' || d);
        end if;
      end if;
    end if;

    -- Oracle: whatever happened, expected = (constant) + sum of current deltas of existing counted rows.
    select coalesce(sum(splitwise_delta(t)), 0) into sumd
      from transactions t where not t.is_transfer and t.recurring_rule_id is null;
    select expected_minor into e1 from v_splitwise_position;
    k := e1 - sumd;
    if k <> k0 then
      viol := viol + 1;
      insert into _v (line) values ('step ' || i || ' (op ' || op || ') ORACLE: constant drifted by ' || (k - k0));
      k0 := k;   -- re-baseline so one defect is reported once, not at every later step
    end if;
  end loop;

  insert into _v (line) values ('SUMMARY steps=' || steps || ' inserts=' || nins || ' edits=' || ned
                                || ' deletes=' || ndel || ' readings=' || nsnap || ' restores=' || nres
                                || ' violations=' || viol);
end $$;

select line from (select seq, line from _v order by seq desc limit 12) x order by seq;
rollback;
