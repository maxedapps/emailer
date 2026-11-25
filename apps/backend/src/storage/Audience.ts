import { Context, Effect, Layer } from "effect";
import { SecureRandom } from "effect/crypto";

import { addressReads, addressWrites, optOutWrites } from "./Addresses.ts";
import { contactOperations } from "./Contacts.ts";
import { listOperations } from "./Lists.ts";
import { membershipOperations } from "./Membership.ts";
import { allPrimitives } from "./Primitives.ts";
import { subscriptionOperations } from "./Subscriptions.ts";

import type { TransactionTokens } from "./Primitives.ts";
import { AllTableOperationsHttp, allTableOperations } from "./Table.ts";

import type { TableOperations } from "./Items.ts";

/**
 * Everything the API does to the audience: contacts, lists, membership, imports, sign-ups and
 * opt-outs, plus the mailability question the send path asks about an address. These share
 * transactions —
 * creating a contact writes its address reservation, importing writes members and reservations
 * together — so splitting them further would fragment a transaction across services without
 * narrowing a single permission.
 *
 * AudienceStore and CampaignStore both use all six operations.
 */
export const audienceOperations = (operations: TableOperations, tokens: TransactionTokens) => {
  const primitives = allPrimitives(operations, tokens);

  return {
    ...contactOperations(primitives),
    ...listOperations(primitives),
    ...membershipOperations(primitives),
    ...addressReads(primitives),
    ...addressWrites(primitives),
    // The opt-out from all marketing is the unsubscribe page's alone (ADR-0048).
    optOut: optOutWrites(primitives).optOut,
    ...subscriptionOperations(primitives),
  } as const;
};

export type AudienceOperations = ReturnType<typeof audienceOperations>;

export class AudienceStore extends Context.Service<AudienceStore, AudienceOperations>()(
  "emailer/backend/AudienceStore",
) {
  static readonly layer = Layer.effect(AudienceStore)(
    Effect.gen(function* () {
      const operations = yield* allTableOperations;
      const random = yield* SecureRandom.SecureRandom;

      return AudienceStore.of(audienceOperations(operations, random.uuidV4()));
    }),
  ).pipe(Layer.provide(AllTableOperationsHttp));
}
