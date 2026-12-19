# Whatnot live sales and inventory design

## Intent
A Whatnot order must become a WhatFees sale and consume the corresponding physical inventory. For an unknown or ambiguous product, the seller selects one or more lots or specific singles, quantities, and optionally remembers the recipe for that exact product variant. The review cannot interrupt a live show and remains available after a reload.

## Approaches
- Poll only: simpler but slower and wastes API calls.
- Modify inventory counts directly: incompatible with the sale-derived inventory and profitability ledger; retries would corrupt counts.
- **Selected:** signed REST v2 order events, durable Cosmos receipts and line allocations, projection through the existing sale repository, periodic catch-up with durable checkpoint; one mobile-first review queue separate from historical imports. Reuse the existing Function App, encrypted OAuth connection, and scope authorization; no new services or direct stock mutations.

## Decisions and constraints
- The same seller must resolve to exactly one active authorized WhatFees scope. Never trust caller-supplied scope or inventory IDs from Whatnot. Missing/multiple connections fail closed. New REST app access and webhook registration must be verified in the seller/developer dashboard before enabling; server secret from environment, no committed secrets.
- Subscribe to `orders.created` and `orders.updated`, verify Standard Webhooks raw bytes, timestamp and signature, durably receive before acknowledging. REST v2 retrieves the latest order state and all items, respecting pagination. Do not store buyer/PII.
- Pending/unknown order states do not decrement inventory. Confirmed cancellation/failure reverses only allocations created by this integration; manual/legacy entries aren't auto-deleted. Retries and out-of-order events use latest state and deterministic per-allocation sale IDs.
- A recipe represents units per sold item, identifies sealed box, pack, or a specific singles purchase. A unique explicit inventory SKU can identify a sealed-box lot or specific singles purchase; an exact user-remembered product/variant recipe takes priority. No fuzzy title deduction, and a recipe may be reused only when the seller opts in. Mixed bundles can consume any explicitly chosen units. Quantity must be positive integer; server stock validation is authoritative. Reject invalid or unavailable stock; do not force overselling. Persist immutable allocation plan before creating sales so partial progress is recoverable and cancellation is reversible.
- Report gross line selling value using integer cents, splitting the total exactly across inventory allocations. Show currency; mixed currencies cannot be silently converted. Fees/shipping/discount reconciliation and partial refunds are not in this increment unless provider supplies an unambiguous allocation. Whatnot payout CSV remains the accounting evidence.
- A shared, durable first-writer claim protects historical import vs live sale paths (scope/order/item); preexisting legacy mappings prevent a new live sale. IDs that cannot be correlated safely require review; a persistent activation cutoff blocks potentially overlapping legacy rows, including the preceding date-only day, even after disconnect. No guessing.
- Existing personal/workspace data, sync, legacy import, Shopify inventory and pricing are preserved. Existing Shopify bound inventory will reconcile from the same sales.
- Persistent review, scope-safe refresh, EN/FR, mobile/desktop and light/dark. No new billing/entitlements.
- Initial implementation must be held in one PR against main; no production secret/activation or merge without review.

## Sources
- https://developers.whatnot.com/getting-started/webhooks
- https://developers.whatnot.com/whatnot-seller-api/tag/orders/get/orders/order_id/items
- https://developers.whatnot.com/getting-started/authentication
- https://blog.teamwhatnot.com/canada-blog/whatnot-seller-api
