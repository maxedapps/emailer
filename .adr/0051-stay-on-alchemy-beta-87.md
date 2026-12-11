# ADR-0051: Stay on Alchemy beta.87 for now

- Status: Accepted
- Date: 2026-12-11
- Authority: Task 6763. On 2026-12-11 the operator decided that emailer stays on Alchemy 2.0.0-beta.87 for now. The upgrade to beta.88 stays on a branch for later.

## Context

- **The shared Cloudflare state store moved to schema v9.** On 2026-12-11 another project's beta.88 deploy migrated it. beta.87 refuses every state command against a v9 Cloudflare store. That refusal is part of the Cloudflare store only (`@alchemy.run/cloudflare` `StateStore/State.ts`).
- **emailer keeps its state in S3** (`AWS.state({ backend: "s3" })`, [ADR-0040](0040-alchemy-beta-87-and-effect-4-1.md)). The S3 store has no such check, so beta.87 can still deploy, plan and destroy emailer's stages.
- **beta.88 always encrypts S3 state with a customer-managed KMS key.** The key is `alias/alchemy-state`, and beta.88 creates it on first use if it's missing (`@alchemy.run/aws` `StateStore/State.ts`, `Key.ts`). The only way around it is to pass another KMS key. Each `Redacted` value in state (the unsubscribe and preview secrets, for example) is encrypted with a data key from it, and the state bucket moves to SSE-KMS. The key costs at least $1/month, plus KMS requests on every deploy. That breaks the cost rule ([ADR-0032](0032-low-running-cost-is-a-hard-constraint.md)). The move is also one-way: beta.87 cannot read encrypted state back.
- **beta.88 moves each Lambda's secret env into SSM.** Every `Redacted` env value goes into one SSM SecureString parameter per function (`/alchemy/lambda/<function>`), which the bootstrap reads on each cold start. That stays within the free tier but makes init slightly longer.

## Decision

emailer stays on `alchemy` and `@alchemy.run/*` 2.0.0-beta.87 with Effect 4.1. The upgrade is kept, unmerged, on branch `task-6763-alchemy-beta-88` (c2c7094). That branch holds:

- `alchemy` and `@alchemy.run/*` at 2.0.0-beta.88; `effect`, `@effect/platform-node` and `@effect/vitest` at 4.2.1; `@distilled.cloud/aws` at 1.0.0-rc.23.
- A scoped pnpm override, `"@distilled.cloud/*@1.0.0-rc.23>effect:peer": ~4.2.0`, because rc.23 still declares effect ~4.1.7.
- The fix for beta.88's runtime `CreateSchedule` binding, which now binds to the target queue and passes the stack's `SchedulerRole`. ADR-0050 records why; it lives on that branch, not on main.
- A green `pnpm check`. No test stage and no `pnpm gate` have run on it yet.

## Alternatives

- **Land beta.88 now and accept the KMS key:** it would add a recurring cost and a one-way state change, and emailer gets nothing from it now because it isn't blocked.
- **Move emailer's state to the shared Cloudflare store:** it would need a prod state migration and would couple emailer to other projects' Alchemy versions, which is the coupling that caused the v9 break.

## Consequences

- Nothing changes in prod or in cost.
- Landing the branch later needs these steps:
  1. Check whether `alias/alchemy-state` already exists in emailer's account and region. If it does, the extra cost is close to zero.
  2. The operator's AWS SSO login.
  3. Rebase the branch, `pnpm stages up` of a fresh stage, then `pnpm stages down`, then `pnpm gate`.
  4. Write an ADR amending ADR-0040 that records the KMS encryption and the SSM secret env, with their cost.
