# Track Forge cloud progression (feature preview)

This module is disabled by default. Do not enable on the production API yet.

## Configuration (development only)
- TRACKFORGE_ENABLED=true
- TRACKFORGE_GOOGLE_CLIENT_ID: dedicated Google OAuth web/server client ID, not the WhatFees OAuth audience. The Android app uses this ID when requesting a credential.
- TRACKFORGE_COSMOS_DATABASE_ID: separate database in the existing Cosmos account (e.g. trackforge-dev). Provision the players container with partition key /userId. Do not configure TTL on player documents.
- ALLOWED_ORIGINS: include the actual Track Forge Capacitor origin only when testing. Keep existing production origin restrictions.

The existing Azure Functions deployment, Cosmos account, retry/error patterns and Google identity provider are reused. The current dedicated routes accept only a verified bearer Google ID token of the Track Forge audience; they ignore WhatFees cookies. A production deployment should replace the existing tokeninfo verification pattern with local Google signature/issuer/expiry verification using an official library, and scope Cosmos access via managed identity.

## Contracts
GET /api/trackforge/inventory returns { userId, progress: null | { ledger, ownedOutfits, legacyImported, revision } }.
POST /api/trackforge/initialize accepts { legacy: version3Ledger } or {} for a new player. The first successful create wins; subsequent calls return the existing account, never add balances. The source is legacy client data, not proof of play. All 16 balances and grandfathered paints survive; unclaimed quest progress is not imported. Cross-account replay of an old local save cannot be reliably prevented because the original save was unsigned and installation-local. Do not use imported value as premium eligibility.
POST /api/trackforge/claim accepts { period, periodId, reward }. Server time, current completion, claim uniqueness, and cryptographic random color selection determine the result.
POST /api/trackforge/paint accepts { car, choice }. The server applies the existing palette and matching-color cost.
All writes except first creation are conditional on the Cosmos ETag. No public route accepts a balance, purchase, outfit entitlement or completed race claim after initialization.

The current quest rules are ported from Track Forge's version 3 domain; keep the two copies in parity until a shared versioned contract is introduced. Only trusted server code may call commitVerifiedActivity. A future verifier must supply an immutable activity ID and the verified receipt's period, and prevent replay across periods. No client activity verification is implemented here. Outfit ownership is reserved storage only.

## Before rollout
- Set up the database, OAuth client and Android signing fingerprint in a dev environment.
- Run API typecheck/tests, emulator integration tests for first-create races and ETag retries, and smoke the native login.
- Implement server receipt/replay verification and account deletion/export. Wire the normal game to cloud mode with account-specific cache, explicit reconciliation and no silent local fallback or duplicate import.
- Retain the existing offline game and never erase a local inventory automatically.
- Review Play billing separately; no payment endpoints are added in this slice.
