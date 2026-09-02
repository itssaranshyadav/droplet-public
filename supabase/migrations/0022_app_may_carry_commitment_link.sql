-- [0012] blocked ANY app-or-shortcut transaction from carrying a commitment
-- link, on the reasoning "both are discretionary by construction" -- true at
-- the time, because nothing in the app could post a committed transaction at
-- all. The Commitments feature is the first thing that legitimately does,
-- both directions: "post it now" writes a debit linked to its
-- planned_transactions row, and linking a received stipend to its recurring
-- rule writes the same shape on a credit. Both were rejected by this trigger
-- the first time they ran for real.
--
-- Shortcut still can never carry a link -- it has no way to know these
-- internal IDs, and nothing about that changed. Only the app's restriction
-- narrows: a row that already carries a commitment link is committed by
-- definition [invariant 2], so the committed-only-category check is skipped
-- for it rather than second-guessing a legitimate linked post. The check
-- still applies in full to any UNLINKED debit from either source, which is
-- the actual hole this guard exists to close.
create or replace function trg_guard_shortcut_category() returns trigger
language plpgsql as $$
declare allowed boolean;
begin
  if new.source not in ('shortcut', 'app') then return new; end if;

  if new.source = 'shortcut'
     and (new.recurring_rule_id is not null or new.planned_transaction_id is not null) then
    raise exception 'shortcut transactions must not carry a commitment link';
  end if;

  if new.recurring_rule_id is null and new.planned_transaction_id is null then
    select c.discretionary_allowed into allowed from categories c where c.id = new.category_id;
    if allowed is not true then
      raise exception 'category is committed-only and cannot be logged via the Shortcut';
    end if;
  end if;

  return new;
end $$;
alter function trg_guard_shortcut_category() set search_path = public;
