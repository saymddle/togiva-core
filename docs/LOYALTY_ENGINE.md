# Loyalty engine

Owner: loyalty module (`apps/api/src/modules/loyalty/`). Schema: migrations `0006_loyalty.sql` and `0010_loyalty_engine.sql`.

## Principles

- **Configuration, not code.** Earning rates, bonuses, tiers, rounding, eligible spend, refund window and reward costs are rows in `loyalty_program_versions`, `loyalty_earning_rules`, `loyalty_tiers` and `rewards`. The engine has no business defaults: with no rules it awards nothing.
- **Points only from confirmed sales.** A connection code or association never awards points. The `loyalty.process_association` job runs only after association reconciliation has matched the sale in the POS data.
- **Append-only ledger.** `loyalty_ledger` rejects UPDATE and DELETE. Every correction is a new compensating entry that references the entry it reverses. Balances are sums over the ledger; `loyalty_balance_projections` is a rebuildable cache.
- **Idempotent.** Every ledger write carries an idempotency key (`earn:<sale>`, `bonus:<sale>`, `reversal:<sale>:<status>:<refunded>`, `redeem:<redemption>`, `redeem-reversal:<redemption>`, `adjustment:<request>`). Replaying any job is a no-op.
- **Versioned rules.** A purchase earns under the published version in effect at the time of purchase (retired versions still apply to their window). Reversals use the version and member terms captured on the original entry, so a later rule change never alters a refund.

## Earning

`evaluateEarning()` in `engine.ts` is a pure function:

1. Eligible spend = configured components (`subtotal`, minus `discount`, plus optional `tax`, `tip`, `service_charge`, `fee`), minus excluded products or categories, reduced in proportion to any refunded share of the sale. Voided sales have none.
2. Base points: the single highest-priority matching `base_rate` rule, `points_per_unit` × eligible major units × the member's tier multiplier.
3. Bonuses, each matching rule separately: `multiplier` (base × (m − 1)), `fixed_bonus`, `spend_threshold_bonus` (`conditions.minEligibleMinor`), `product_bonus` (per matching item quantity or spend), `visit_bonus` (every Nth qualifying visit in the period).
4. Rule conditions (`EarningRuleConditions`): `locationIds`, `regionIds` (cross-location rules), `tierRanks`, `productRefs`, `categories`, `minEligibleMinor`, `daysOfWeek` (location time zone), plus `starts_at`/`ends_at` and `status`.
5. Each line is rounded with the version's `rounding`.

The job writes an `earn` entry (base) and a `bonus` entry (sum of bonuses, with rule ids), records qualifying spend and one visit, sets `available_at = purchase + pendingPeriodSeconds`, and promotes the member's tier if the period's progress now meets a higher threshold.

Not earned, and logged to `integration_errors` (source `loyalty`): no active program, no version in effect at purchase time, or a sale currency different from the program's.

## Refunds and voids

A trigger on `pos_transactions` queues `loyalty.process_transaction_change` when a credited sale becomes partially refunded, refunded or voided. The job re-evaluates the sale in its new state under the original terms and appends a `refund_reversal` or `void_reversal` for the difference (points, qualifying spend and visit). If the original points were still pending, the reversal takes effect at the same time so the pending amount shrinks instead.

If the member already spent the points, the balance goes negative and future earning repays it. The wallet shows 0 available.

## Wallet and activity

- `availablePoints`: ledger sum of entries whose `available_at` has passed. `pendingPoints`: entries still in the refund window.
- Tier, next tier and progress use the qualification metric and period of the version in effect now (`calendar_year`, `rolling_12_months`, `lifetime`).
- `dataStatus` is `pending_updates` while one of the member's purchases awaits POS confirmation or the earning job.
- Activity merges a sale's earn and bonus rows into one item and adds unconfirmed purchases as `purchase_pending` with 0 points.

## The order: rewards and deals on the four-digit code

The member adds rewards and deals to their order in the app; the cashier applies them after identifying the member with the four-digit connection code. There is no other redemption credential (the 16-character token was retired in migration 0011).

- **One reward and one deal per order.** Enforced by unique partial indexes on held rows (`reward_redemptions_one_held`, `deal_redemptions_one_held`) and a per-member row lock; a second add returns `order_slot_taken`.
- **Rewards.** Eligibility (`insufficient_points`, `tier_required`, `not_available_at_location`, `limit_reached`, `out_of_stock`, `not_yet_available`, `expired`) is computed server-side. Holding debits the points at once (`redeem`) and reserves inventory, so the balance shown is what can really be spent. The hold lasts the reward's `redemption_ttl_seconds`.
- **Deals** (`deals`) cost no points: `free_item`, `fixed_price`, `amount_off` or `percent_off`, an optional minimum purchase, store eligibility, a per-member limit and a running window. `all_members` deals are open to every member; `new_members` deals are the sign-up gift: granted at enrollment (`member_deals`) and usable for `valid_days_after_join` days.
- **At the counter.** After `lookupConnectionCode`, `getCheckoutOrder` shows the cashier the items held for their store; `applyOrderItem` marks one applied exactly once (row lock). Only the cashier holding the reservation can do this, while it is live or up to 30 minutes after the order was linked. Items held for another store are not shown and cannot be applied there.
- **Release.** The member can remove an item (`removeOrderItem`). `loyalty.redemptions.sweep` (every minute) ends lapsed holds: a reward's points come back with a `redeem_reversal` and inventory is released. Unused sign-up gifts expire after their window.

## Points expiry after inactivity

When the version in effect sets `inactivityExpiryMonths`, the daily `loyalty.points.expire_inactive` job expires the whole available balance of a member whose last purchase (or account opening, with none) is older than that: one `expiration` entry, idempotent per account and last activity. Pending points are untouched.

## Adjustments

A request (`loyalty.adjust.request`, at a location or organization-wide) changes nothing. A different person with `loyalty.adjust.approve` approves it, which appends an `adjustment` entry; a deduction may not take the available balance below zero. Rejections and approvals are audited.

## At the store: member lookup, activity, missing points

- `GET /v1/organizations/{id}/locations/{locationId}/loyalty/members/{membershipNumber}` (`customer.read_membership`): the member's balance, last visit and the last 20 things they did at this store. Staff see the first name and last initial only, never contact details. Every lookup is audited (`customer.membership_viewed`).
- `GET .../locations/{locationId}/loyalty/activity` (`loyalty.read`, so managers rather than cashiers): orders linked at the counter (with the points they earned, or "waiting for the register"), rewards and deals applied, and points requests with their status. Newest first, paged.
- `POST .../locations/{locationId}/loyalty/missing-points` (`loyalty.adjust.request`): the store enters the membership number, order number, receipt date and food-and-drink amount before tax and tip. The service works out the points with the base earning rate of the program version in effect at the end of the receipt day at the store, or now for today's receipts (bonus rules are not applied; receipts from before the program started are refused) and files a `missing_purchase` adjustment request for corporate to approve. Receipts up to 30 days old and not before the member joined. One live claim per order per store (unique index, any letter case); an order already linked at the counter can't be claimed, and once claimed it can't be linked at the counter either.

## Program administration (corporate)

- `GET/PUT /v1/organizations/{id}/loyalty/program`: the settings an organization edits (name, points per currency unit, rounding, which amounts count, refund window, inactivity expiry, per-earn expiry). The first save creates the program. Every save publishes a new immutable version effective at once; the previous version is retired at the same instant, so late POS reports still earn under the rules that applied then. Tiers and every rule other than the unconditional base rate carry over. Permission: `loyalty.read` to read, `loyalty.configure` to save.
- `GET/POST /v1/organizations/{id}/loyalty/rewards`, `PATCH .../rewards/{rewardId}`: the reward menu (points cost, category, status, stores, POS discount reference, availability window, per-member limit, how long it stays on an order). Rewards already on an order keep the points they were added for.
- `GET/POST /v1/organizations/{id}/deals`, `PATCH .../deals/{dealId}`: deals and sign-up gifts (`audience: new_members` with `validDaysAfterJoin`). Each deal type's required terms are checked on create and again on update after merging with the stored deal.
- Reward and deal changes need `rewards.manage` (`rewards.read` to list), organization-wide. Every change is written to the audit log.

## Reconciliation

`loyalty.reconcile` (hourly) recomputes every account from the ledger, records an integration error where the cached projection's time-independent totals had drifted, and rebuilds all projections.

## Open business questions

These need a decision from the organization before they can be configured:

- Tier downgrade: when a tier lapses (end of period, grace period, never).
- Per-entry points expiry: `pointsExpireAfterMonths` is recorded per entry but not enforced; inactivity expiry is.
- Whether a refund after points were spent should claw back into a negative balance (current behaviour) or be absorbed.
- Reversing a completed redemption when its order is refunded.
