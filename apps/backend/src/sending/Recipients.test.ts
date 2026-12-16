import { describe, expect, it } from "@effect/vitest";
import type * as Schemas from "@emailer/api/Schemas";
import { Effect, Layer } from "effect";

import { standings } from "./Recipients.ts";
import { AudienceStore } from "../storage/Audience.ts";
import { unusedAudience } from "../storage/Testing.ts";

import type { AddressState } from "../storage/Addresses.ts";

const listId = "0195f0a0-1111-4222-8333-44444444109e";

const updatesList = "0195f0a0-1111-4222-8333-44444444a2b1";

const member = (index: number, attributes: Readonly<Record<string, string>> = {}) => ({
  id: `0195f0a0-1111-4222-8333-44444444c00${index}`,
  email: `member${index}@example.com`,
  attributes,
  createdAt: "2026-09-11T09:00:00.000Z",
});

const mailable: AddressState = {
  optOuts: [],
  leftAllLists: false,
  rejoined: [],
  mailbox: "mailable",
};

/** Decides each member's standing, with every member on the updates list and the state given. */
const standingsOf = (
  audience: Parameters<typeof standings>[0],
  states: ReadonlyArray<readonly [Schemas.Contact, AddressState]>,
) =>
  Effect.gen(function* () {
    const addressReads: Array<string> = [];
    const stateOf = new Map(states.map(([contact, state]) => [contact.email, state]));

    const layer = Layer.succeed(AudienceStore)({
      ...unusedAudience,
      memberships: (contactIds, lists) =>
        Effect.succeed(
          new Map(contactIds.map((id) => [id, lists.filter((list) => list === updatesList)])),
        ),
      addressState: (email) =>
        Effect.sync(() => {
          addressReads.push(email);

          return stateOf.get(email) ?? mailable;
        }),
    });

    const members = states.map(([contact]) => contact);
    const standingOf = yield* standings(audience, members).pipe(Effect.provide(layer));

    const answers = yield* Effect.forEach(members, (one) =>
      standingOf(one).pipe(Effect.provide(layer)),
    );

    return { answers, addressReads };
  });

describe("standings", () => {
  it.effect("excludes a member on an excluded list, whatever their mailbox", () =>
    Effect.gen(function* () {
      const { answers } = yield* standingsOf({ listId, excludeLists: [updatesList] }, [
        [member(1), mailable],
        [member(2), { ...mailable, mailbox: "suppressed" }],
      ]);

      expect(answers).toStrictEqual(["excluded", "excluded"]);
    }),
  );

  it.effect(
    "keeps a member who left the excluded list, one by one or with every list, and decides their status on the campaign's list",
    () =>
      Effect.gen(function* () {
        const { answers } = yield* standingsOf({ listId, excludeLists: [updatesList] }, [
          [member(1), { ...mailable, optOuts: [updatesList] }],
          [member(2), { ...mailable, leftAllLists: true, rejoined: [listId] }],
          [member(3), { ...mailable, optOuts: [updatesList, listId] }],
          [member(4), { ...mailable, optOuts: [updatesList], mailbox: "bouncing" }],
        ]);

        expect(answers).toStrictEqual(["mailable", "mailable", "unsubscribed", "bouncing"]);
      }),
  );

  it.effect("filters before it excludes, reading no address for a filtered member", () =>
    Effect.gen(function* () {
      const kept = member(1, { plan: "pro" });
      const filtered = member(2, { plan: "free" });

      const { answers, addressReads } = yield* standingsOf(
        { listId, filter: { plan: "pro" }, excludeLists: [updatesList] },
        [
          [kept, mailable],
          [filtered, mailable],
        ],
      );

      expect(answers).toStrictEqual(["excluded", "filtered"]);
      expect(addressReads).toStrictEqual([kept.email]);
    }),
  );

  it.effect("answers the status on the campaign's list when no list is excluded", () =>
    Effect.gen(function* () {
      const { answers } = yield* standingsOf({ listId }, [
        [member(1), mailable],
        [member(2), { ...mailable, optOuts: [listId] }],
      ]);

      expect(answers).toStrictEqual(["mailable", "unsubscribed"]);
    }),
  );
});
