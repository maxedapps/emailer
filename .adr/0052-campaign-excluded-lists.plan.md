# Plan: a campaign can leave out the people another list reaches (ADR-0052)

Task 7410. [ADR-0052](0052-campaign-excluded-lists.md) holds the design and its cost.

## Goal

- A campaign takes up to five excluded lists; a member on one who has not opted out of it gets no mail, no row and no count.
- `campaigns check` counts them as `excluded`; `get` and `list` show the lists.
- Live on prod well before the December send (~26 Dec).

## Non-goals

- Excluding earlier campaigns' recipients, audience expressions, guarding list deletion, exclusion in test sends or previews.

## Tasks

1. **Schema** (`packages/api/src/Schemas.ts`): `DistinctListIds` shared with API keys' `lists`; `maxExcludedLists = 5`; `excludeLists` on `CampaignSummary`, `CreateCampaignPayload`, `UpdateCampaignPayload` (nullable); `excluded` on `CheckPage`. Unit: `Schemas.test.ts`.
2. **Storage**: `memberships(contactIds, listIds)`, one range query per list over the page's contact IDs (`Membership.ts`); `addressState(email)` beside `addressStatus` (`Addresses.ts`); `excludeLists` stored on `META` and returned by `beginRun`, written and cleared by `updateDraft` (`Campaigns.ts`). Unit: the storage suites.
3. **Decision** (`sending/Recipients.ts`): `standings(audience, members)` answers each member's standing (`filtered`, `excluded`, `mailable`, or the reason to skip), reading the batch once and the address per member. Used by `Dispatching.runSlice` and `Checks.checkPage`. Unit: `Recipients.test.ts`, `Dispatching.test.ts`, `Checks.test.ts`.
4. **Service** (`campaigns/Campaigns.ts`): create and update read each excluded list (404). Unit: `Campaigns.test.ts`.
5. **CLI** (`apps/cli/src/commands/Campaigns.ts`): `--exclude-list` (create, update), `--clear-exclude-lists`, `excluded` in the check summary. Unit: `Campaigns.test.ts`.
6. **Docs**: README (features, commands, campaign shape, check output, targeting notes), ADR-0011 note.
7. **Live** (`api` group): a campaign excluding a second list sends only to the member not reached by it.
8. **Hand check** on a fresh test stage through the CLI with simulator addresses; then destroy the stage.
9. **Land** (gate), **deploy to prod**, verify the deployed API answers with `excludeLists` on a read-only `campaigns list`.

## Evidence

- CLI output of create/get/check/send on the test stage; key files and snippets.

## Open questions

- None blocking; whole live suite asked for under AGENTS.md (reach: all).

## Status

- Hand check done on a test stage (since destroyed) through the CLI with SES simulator addresses. A missing excluded list answered 404 and a repeated one was refused. `check` counted `excluded: 1` (3 after clearing the exclusion). The send completed with 2 accepted: the member only on the campaign's list and the one who opted out of the excluded list each got a send row; the member on both did not.

## Settled findings

- medium simplification: the per-key `BatchGetItem` of memberships charged a read unit per absent key, about 23,300 for the December send — fixed: one strongly consistent range query per excluded list over the page's contact IDs (about 470 read units), the `readItems` 100-key split removed again, the alternative recorded in ADR-0052.
