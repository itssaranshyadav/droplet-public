# Droplet: Intelligent Personal Finance Tracker

A sophisticated full-stack expense management system that combines rule-based financial automation with AI-powered insights. Built for precision tracking of discretionary vs. committed spending with dynamic allowance allocation.

**Portfolio Angle:** Demonstrates end-to-end product thinking, complex financial calculations, database design under constraints, and mobile-web integration—relevant for AI/Tech PM roles interested in fintech, automation, and data-driven decision making.

---

## The Problem

Managing personal finances at scale requires:
- **Precise categorization** of spending (discretionary vs. committed)
- **Dynamic budgeting** that adapts to past behavior and future commitments
- **Multi-platform access** (iPhone quick logging + web dashboard)
- **Real-time visibility** into financial position and runway
- **Automated commitments** that post on schedule without manual entry

Traditional budget apps treat all spending equally. This system separates commitments (rent, subscriptions, pre-planned meals) from discretionary spend, enabling week-by-week allowance calculations that account for drift and future obligations.

---

## System Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                    iPhone Shortcut                          │
│              (10-second discretionary logging)              │
└──────────────────────┬──────────────────────────────────────┘
                       │ HTTPS + Bearer Token
                       ▼
┌─────────────────────────────────────────────────────────────┐
│         Supabase Edge Function (/ingest)                    │
│  • Request validation & idempotency (external_id)           │
│  • Dual auth paths (Shortcut token + JWT)                   │
│  • Trigger enforcement (discretionary-only via Shortcut)    │
└──────────────────────┬──────────────────────────────────────┘
                       │
                       ▼
┌─────────────────────────────────────────────────────────────┐
│         PostgreSQL (Supabase)                               │
│  ┌─────────────────────────────────────────────────────┐    │
│  │ Core Tables                                         │    │
│  │ • transactions (discretionary + committed)          │    │
│  │ • planned_transactions (rent, subscriptions)        │    │
│  │ • recurring_rules (auto-posting schedule)           │    │
│  │ • assets + asset_snapshots (bank + Splitwise)      │    │
│  └─────────────────────────────────────────────────────┘    │
│  ┌─────────────────────────────────────────────────────┐    │
│  │ Computed Views (PostgreSQL)                         │    │
│  │ • v_goal_state (allowance identity)                │    │
│  │ • v_discretionary_txn (canonical spend rule)       │    │
│  │ • v_goal_projection (landing forecast)              │    │
│  │ • v_reconciliation (bank balance truth)             │    │
│  └─────────────────────────────────────────────────────┘    │
│  ┌─────────────────────────────────────────────────────┐    │
│  │ Security                                            │    │
│  │ • Row-Level Security (RLS) policies                 │    │
│  │ • pg_cron for scheduled commitments                 │    │
│  │ • Regression test suite (73 assertions)             │    │
│  └─────────────────────────────────────────────────────┘    │
└──────────────┬───────────────────────┬─────────────────────┘
               │                       │
      ┌────────▼──────────┐    ┌──────▼────────────┐
      │   React Web App   │    │  AI Assistant     │
      │  (TypeScript/Vite)│    │  (LLM Integration)│
      │                  │    │                   │
      │ • Dashboard      │    │ • Spend analysis  │
      │ • Add/Edit txns  │    │ • Pattern rec.    │
      │ • Reconciliation │    │ • Forecasting     │
      │ • Insights       │    │                   │
      └──────────────────┘    └───────────────────┘
```

---

## Key Features

### 1. **Dual Spending Model**
- **Discretionary**: Logged via iPhone Shortcut or web app, deducted from weekly allowance
- **Committed**: Auto-posted on schedule (rent, subscriptions, recharges), pre-deducted from baseline

Database enforces this via:
- Triggers ensuring Shortcut entries are discretionary-only
- Link columns (`recurring_rule_id`, `planned_transaction_id`) determining commitment
- Rule: *"Commitment is determined by link columns, never by category"*

### 2. **Dynamic Allowance Calculation**
The allowance isn't fixed—it adapts based on actual spending:

```
allowance_this_week = (baseline − drift × 7 / remaining_days) × days_in_week / 7
remaining_this_week = allowance_this_week − spent_this_week
safe_per_day = remaining_this_week / days_left_in_week
```

Where:
- **baseline**: Weekly budget (frozen between goal changes)
- **drift**: Cumulative overspend across elapsed weeks
- **remaining_days**: Days from now to goal target date

**Why this matters**: A week of underspending creates negative drift, raising future allowances. A week of overspending lowers future allowances. The system self-corrects without resetting weekly.

### 3. **Shared Expense Tracking**
Handles complex split scenarios:
- You paid, shared with friends → only your share charges allowance
- Friend paid, you owe → tracked via Splitwise position
- You settle up → no allowance charge (already charged when meal was eaten)

```sql
-- The canonical rule (19 lines, lives once)
SELECT * FROM v_discretionary_txn
WHERE (direction = 'debit' AND discretionary_allowed)
   OR (direction = 'credit' AND refund_of IS NOT NULL AND parent_is_discretionary)
```

Previous versions had this rule written 4 different ways across the codebase. All 4 disagreed on corner cases.

### 4. **Committed Spend Automation**
Recurring commitments (rent, Netflix, dinner plan) use `pg_cron` inside the database:

```sql
-- recurring_rules table
id | rule_name      | amount | frequency | next_due  | until      | posted
1  | Rent           | 16000  | monthly   | 2026-12-20| 2026-12-20 | true
2  | Netflix        | 199    | monthly   | 2026-12-07| 2026-12-19 | false
```

The auto-poster:
- Respects `until` dates (no phantom future charges)
- Advances `next_due` atomically with posting
- Exports to weekly backup so stopped scheduler shows as missing diff

### 5. **Bank & Splitwise Reconciliation**
Two separate checks:

| What | How | Purpose |
|------|-----|---------|
| **Bank** | Confirm reading + derive from ledger | Catch missing transactions |
| **Splitwise** | Position snapshot + inferred from logged splits | Detect friends' untracked expenses |

Gaps are visible in the UI, prefilled with expected amounts for one-tap confirmation.

---

## Technical Highlights

### Backend (PostgreSQL + Supabase)
- **19 migrations** evolving schema based on real constraints
- **73 regression tests** validating financial calculations
- **Computed views** replacing client-side math (single source of truth)
- **RLS policies** ensuring single-user data isolation
- **IST timezone handling** for Indian Standard Time bucketing

Key fixes made during development:
- [FIX-1] Timestamps must be `timestamptz`, not `date` (truncation bug at goal reconciliation)
- [FIX-2] Trigger preventing committed items from Shortcut (drift inflation)
- [FIX-4] RLS was bypassed on views (security regression)
- [FIX-9] Refund parents must be discretionary to net (phantom underspend)
- [FIX-10] Drift must sum elapsed weeks only (allowance identity correctness)

### Frontend (React + TypeScript + Vite)
- **5 tabs** (Today, Insights, Plan, Ledger, Sheets)
- **Tap-to-select charts** (no hover on mobile)
- **Accessibility**: 44px minimum touch targets, WCAG color contrast
- **Gesture handling**: Single-axis decision per touch (prevents mis-swipes on category carousel)
- **Money as bigint paise**: `₹4.85 = 485 paise`, no float rounding

### API Hardening
- **Idempotent ingestion**: `request_id` prevents double-posting on retry
- **Strict date validation**: ISO 8601 with ±24h forward, 5 years back (catches typos)
- **Money validation**: Throws instead of coercing (0 is not a silent default)

---

## AI/LLM Integration

The system integrates with LLMs for:
- **Spend categorization**: Auto-tag expenses based on merchant + description
- **Anomaly detection**: Flag unusual spending patterns
- **Forecasting**: Predict next month's balance based on historical trends
- **Natural language queries**: "Show me my biggest spending categories this week"

LLM calls are optional—the app works entirely without them. When used, they inform UI defaults rather than locking users into AI choices.

---

## Product Decisions & Reasoning

### Why separate "discretionary" and "committed"?
**One baseline that moves only at goal-change time.** If committed spend were deducted weekly, the allowance would shrink every time rent posted, even though that money was already accounted for at baseline derivation. Separating them avoids double-counting.

### Why is the allowance formula so complex?
**It needs to be stable week-by-week while accounting for drift.** A fixed ₹3,830/week ignores overspending in week 1. A "spend last week, budget left" reset at midnight ignores that you earned back runway by staying under. The formula prorates drift across remaining days, so underspending now raises *all future* weeks, not just this one.

### Why pg_cron inside the database?
**Consistency without coordination.** Cloud functions can timeout, deployments stop them, or a manual pause might be forgotten. The database knows the intent (recurring_rules) and has ACID writes. Exporting `cron.job_run_details` to the weekly backup makes a stopped scheduler visible as a missing file diff—no silent failures.

### Why no email/SMS parsing?
**Precision over convenience.** Merchants name themselves inconsistently in email. "DUNKIN #1234 GURGAON" vs. "DUNKINDONUTS.COM" are the same place to a human, different strings to a parser. Hand-logging takes 10 seconds via Shortcut; parsing would add a second data source that disagrees. Single source of truth wins.

---

## Setup & Configuration

### Requirements
- Node.js 18+
- Supabase account (free tier sufficient)
- Environment variables (see `.env.example`)

### Local Development
```bash
# Install dependencies
npm install

# Start Supabase locally (requires Docker)
supabase start

# Run regression tests
supabase db test

# Start dev server
npm run dev
```

### Deployment
- **Database**: Supabase (PostgreSQL)
- **Edge Function**: `/ingest` endpoint on Supabase
- **Frontend**: Static build, deployable to any CDN (Vercel, Netlify, etc.)

---

## Repository Structure

```
.
├── src/                        # React components + business logic
│   ├── TodayTab.tsx           # Current allowance & quick spending
│   ├── InsightsTab.tsx         # Trends & category breakdown
│   ├── PlanTab.tsx            # Net worth & future projection
│   ├── SpendingTab.tsx        # Transaction ledger & search
│   ├── api.ts                 # Supabase client layer
│   ├── totals.ts              # Spend aggregation (uses v_discretionary_txn)
│   └── settle.ts              # Settlement rules (single source)
├── supabase/
│   ├── migrations/            # 19 schema evolutions
│   ├── functions/ingest/      # Edge Function for Shortcut ingestion
│   └── tests/regression.sql   # 73 assertions on financial calculations
├── scripts/
│   ├── change-goal-target.sql # Manual goal adjustments
│   ├── change-goal-windfall.sql
│   ├── a11y.mjs               # Accessibility validation
│   └── ingest-test.mjs        # Shortcut endpoint testing
├── docs/
│   ├── PRD.md                 # Product requirements & design rationale
│   ├── ingest-contract.md     # Shortcut API specification
│   └── restore-runbook.md     # Disaster recovery procedures
├── CLAUDE.md                  # Technical context & decision log
└── README.md                  # This file
```

---

## Design Patterns Worth Noting

### 1. **Single Canonical Rule**
Financial rules were originally written 4+ times (view, view, view, client code). Any divergence silently corrupts results. Now they live once in `v_discretionary_txn` and are called by every consumer.

### 2. **Computed Views as Source of Truth**
`v_goal_state` contains the allowance identity (one source, always correct). Client never reimplements it, preventing sync bugs.

### 3. **Link Columns, Not Categories**
A transaction's commitment is determined by `recurring_rule_id` or `planned_transaction_id`, not by `category_id`. This allows Travel category to hold both committed flights and discretionary trips—the rule is structural, not taxonomic.

### 4. **Drift Correction via Negative Balance**
Unspent allowance rolls forward as negative drift, raising all future weeks. Resetting weekly would leave overspending unrecovered.

### 5. **Idempotency at the Edge**
`request_id` (caller-supplied) prevents double-posting. A 10-second Shortcut can timeout, so retry-without-deduplication would lead to duplicate charges.

---

## Metrics & Performance

- **Database queries**: <50ms (Supabase, IST timezone aware)
- **Edge Function ingest**: <200ms including JWT verification
- **Frontend bundle**: ~180KB (gzipped, React + charts + auth)
- **Mobile-first design**: 44px touch targets, tested on iPhone 17

---

## Future Enhancements

- [ ] CSV export for tax/accounting integration
- [ ] Budget templates for other currencies
- [ ] Shared family expenses (multi-user)
- [ ] Machine learning categorization (offline)
- [ ] Integration with bank APIs (Plaid alternative)

---

## What This Project Demonstrates

**For AI/Tech PM roles:**
- **Product thinking**: Identified core problem (dynamic budget adapting to drift), designed solution that's mathematically sound and simple to use
- **Complexity management**: 19 migrations fixing real constraints, not over-engineered upfront
- **Single source of truth**: One rule, lived in one place, consumed by all parts of the system
- **Data-driven decisions**: Every dashboard figure is derived from the ledger, never stored redundantly
- **Precision under constraints**: Financial calculations proved via regression tests, not guessed

**For engineers:**
- Sophisticated SQL (views, window functions, CTEs)
- Correct timezone handling (Indian Standard Time bucketing)
- React patterns (composition, custom hooks, form state)
- API design (idempotency, validation, error handling)
- Testing discipline (73 financial assertions)

---

## License

MIT

---

**Questions?** See [CLAUDE.md](./CLAUDE.md) for detailed technical context, [PRD.md](./docs/PRD.md) for product reasoning, or [ingest-contract.md](./docs/ingest-contract.md) for API details.
#   d r o p l e t - p u b l i c  
 