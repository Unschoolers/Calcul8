# Whatnot live sales: pilot setup and recovery

This integration uses the **REST v2** Seller API, not the legacy GraphQL import API. It receives `orders.created` and `orders.updated`, reads the authoritative order and paginates its items. The existing WhatFees OAuth connection must be installed with `read:orders` and able to call `GET /seller-api/rest/v2/users/me` and the orders APIs. REST seller IDs are verified separately from legacy GraphQL account IDs.

## Enable, deliberately

1. Confirm the WhatFees application is eligible for Seller API OAuth/webhooks in Whatnot Seller Hub / developer dashboard. Whatnot's public launch is primarily for sellers building integrations for their own business; third-party app access must be confirmed. Do not share personal access tokens or secrets in chat, source code or the PR.
2. Choose a single inventory scope for the pilot. Finish/resolve existing historical imports, then choose an ISO 8601 UTC cutover **after** already recorded orders. Stop manually logging Whatnot orders that will be handled by live sales. Do not backdate the cutoff over previously imported orders.
3. In the developer dashboard, register the HTTPS URL `https://<api-host>/api/integrations/whatnot/webhooks/orders` for both topics. Store the dashboard's signing secret as an Azure Function application setting, never as a checked-in value.
4. Set the following Function App settings and restart:
   - `WHATNOT_WEBHOOK_SECRET` — signing secret (the documented `wn_wh_` prefix is supported).
   - `WHATNOT_LIVE_START_AT` — explicit UTC ISO timestamp for the cutover.
   - `WHATNOT_LIVE_SCOPE_KEY` — **recommended for initial pilot**, exact existing personal/workspace partition key. Omit only after reviewing multi-seller rollout; an ambiguous seller connection fails closed.
   - Existing Whatnot OAuth settings (`WHATNOT_CLIENT_ID`, client secret, redirect URI, token encryption secret etc.) remain unchanged; reconnect if the installed token lacks REST access.
5. Open WhatFees and connect Whatnot in the chosen scope. Confirm the notification queue loads. Use a controlled test order for a known unique SKU or map the first unknown line; check its exact stock and sales values in WhatFees, then replay a duplicate and cancel the order. Confirm Shopify reconciliation (if linked) and personal/workspace isolation.

Live feature is off when there is no secret or valid start date. The route accepts only signed events, stores a receipt before processing, and recovers pending work every minute. Five-minute reconciliation overlaps the last successful provider scan and revisits older known orders until completed. A missing provider timestamp cannot safely determine the cutover/sale date and is retained for operational review rather than inventing a date. Provider rate limits, large initial backfills and ambiguous seller credentials can delay processing, with recoverable errors logged.

## Inventory matching

- A unique existing exact SKU matches a sealed bulk lot or specific singles purchase entry; a bulk lot's SKU means a **box**. A confirmed exact variant/product recipe takes priority and can express packs, boxes, singles and mixed bundles. No matching by fuzzy title.
- Unmatched or unavailable inventory is in the notification review queue. Select one or several inventory entries with quantities and optionally split the gross selling value; the server validates stock and currency. A remembered recipe requires whole physical units per purchased item.
- A bundle's allocation plan is durable. Failed partial allocation attempts are fenced and rolled back before a new mapping can be selected. Cancellations only reverse sales owned by this live integration. Legacy/manual sales cannot be automatically reversed.
- The app refreshes normal cloud sync when the live queue sees a new sales revision. Shopify's existing periodic inventory reconciliation observes those same sales.

## Accounting boundaries

Line selling value uses the provider's unit price times purchased quantity. It excludes separate order-level discounts, shipping/fee allocation, and payout reconciliation; Whatnot taxes may be included in some unit prices as indicated by its API. Cross-currency lot assignments are rejected, not converted. Partial returns/refunds and already completed historical order changes require explicit reconciliation; the integration does not infer restocking from shipment changes.

The historical CSV/GraphQL import remains available for pre-cutover orders. Different ID formats are not proven equivalent, so activation-day and preceding local-date-only rows cannot be newly confirmed through the historical import, even after disconnect/disable. Use the live queue for those sales. The durable cutoff exists to prevent recording the same sale twice. A manually created sale with no Whatnot ID cannot be reliably identified automatically; do not manually enter sales that the webhook is processing.

## References
- https://developers.whatnot.com/getting-started/webhooks
- https://developers.whatnot.com/getting-started/authentication
- https://developers.whatnot.com/whatnot-seller-api/tag/orders/get/orders/order_id/items
- https://developers.whatnot.com/api-reference/tag/users/get/users/me
