-- 0028: Give changes to one goal distinct effective timestamps for deterministic baseline history.

create unique index if not exists goal_changes_goal_instant_idx
  on goal_changes (goal_id, effective_at);

comment on index goal_changes_goal_instant_idx is
  'Two changes to one goal may not share an instant: v_goal_baseline_history orders '
  'same-day rows by effective_at and a tie makes the replay arbitrary [0028].';
