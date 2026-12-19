# Whatnot live sales implementation plan

> **For agentic workers:** Implement task-by-task with isolated Terra 6.1 agents and senior integration review; one PR to main.

**Goal:** Whatnot order events safely record WhatFees sales, auto-deduct remembered inventory, and queue unresolved orders for manual multi-item matching.

**Architecture:** Standard Webhooks + REST v2 client -> durable scope/seller receipts -> immutable order line allocation plans -> existing sale repository; recurring reconciliation; independent review UI. Shared first-writer ownership prevents legacy import and live projection from racing.

**Tech Stack:** Azure Functions, Cosmos DB, TypeScript, Vue/Vuetify, Vitest.

**Spec:** docs/superpowers/specs/2026-12-19-whatnot-live-sales-design.md

## Global constraints / task checklist
- [x] Capture user approval: auto record selling price, deduction, unmatched multi-item, phases, Terra 6.1, one PR.
- [x] Read AGENTS, coding standard, repository organization and relevant existing files; Graphify index at main SHA 3ead7e6f confirmed sale repository, inventory validation, Shopify and Whatnot confirmation dependencies.
- [x] Phase 1 security and REST contract: signed exact bytes, freshness, pagination, strict validation, no buyer info; dependency setup and unit tests.
- [x] Phase 1 receipt/line/recipe storage: unique scoped records, ETag CAS, seller isolation, shared ownership; storage tests.
- [x] Phase 2 projection: deterministic sale identity, price allocation, box/pack/specific singles, stock guard, cancellation; projection tests.
- [x] Phase 2 service: durable intake, current order state, opt-in mapping, retry, periodic restoration, authenticated queue and resolve; orchestration and route tests.
- [x] Phase 3 UI implementation and component tests: separate persistent queue, manual multiple allocations, remember checkbox, scope-safe refresh with existing sync, EN/FR; four component scenarios pass.
- [ ] Phase 3 browser visual verification (Chromium unavailable in this environment).
- [x] Phase 4 historical import and live coexistence: durable ownership, stale batches, historical mappings, no duplicate; focused tests.
- [ ] Phase 4 all required verification: npm run verify:api, npm run verify, code review, test failure triage (no weakened checks), final evidence; production prerequisites documented.
- [ ] Commit scoped increments, open exactly one PR targeting main, verify CI; do not merge.

## Verification notes
- Independent Terra review and corrections covered cancellation fencing, rollback recovery, retry starvation, date validation and import cutoff.
- Final API: 800 unit tests and 8 runtime protocol tests passed; coverage passed at 80.22% statements, 71.68% branches, 87.10% functions, 85.04% lines. API/web test typechecks and lint (zero errors) passed.
- CI secret scan prompted replacing a hardcoded synthetic signature fixture with deterministic runtime bytes (no scanner exclusions).
- Web unit suite: 1,980 tests passed. Existing inventory-volume component test timed out under full parallel load; focused inventory and new review suite passed (10 tests). No test timeouts or assertions were weakened.
- Pilot setup, limitations and required dashboard/API access are documented in docs/whatnot-live-setup.md.

## Review focus
- Duplicate/replayed webhook and wrong seller / shared workspace ambiguity: no writes to unrelated scopes.
- Cancellation arrives first, while apply is underway, or after replay; only live-created sales reversed.
- Inventory changes between allocation and write; failures visible, no bypass, replay idempotent.
- Multi-lot unit prices and cent splits; no money duplication.
- Historical import and live workers race; atomic ownership decides; never erase existing sales.

## Task contracts
1. `liveRest.ts`, `liveWebhookSignature.ts`, config and tests (Terra): verifyAndParseWhatnotEvent, fetchLiveOrder, classifyLiveOrderStatus, listRecentLiveOrderIds. Test wrong signatures, stale timestamps and invalid item inputs before implementation.
2. `liveTypes.ts`, `whatnotLiveRepository.ts` and tests (Terra): receipts, lines, recipes, atomic import/live claims; create-only IDs and CAS. Test duplicate, stale version, scope and ambiguous seller.
3. `liveProjection.ts` and tests (Terra): buildLiveAllocations -> immutable plan; projectLiveAllocations -> sale repository. Test exact price allocation, typed quantity, duplicate and reversal; enforce inventory.
4. `liveService.ts`, `functions/whatnotLive.ts`, index and tests (senior): receipt processing, order and recipe state machine, authorized queue, resolve, reconciliation and errors.
5. Existing Whatnot shell/dialog UI integration and tests (Terra): review endpoints, only active scope, multi-part allocation, remember and refresh, translations.
6. Legacy import safeguards + tests (Terra): check first-writer ownership; reject stale/duplicate lines, preserve old imports.
7. Senior review/verification; one PR.
