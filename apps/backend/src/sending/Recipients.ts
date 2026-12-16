import type * as Schemas from "@emailer/api/Schemas";
import { Effect } from "effect";

import { matchesAttributes } from "./Variants.ts";
import { optedOutOf, statusOn } from "../storage/Addresses.ts";
import { AudienceStore } from "../storage/Audience.ts";

/** Who a campaign is for: its list, narrowed by its filter and its excluded lists. */
export interface Audience {
  readonly listId: string;
  readonly filter?: Schemas.ContactAttributes | undefined;
  readonly excludeLists?: Schemas.ExcludedLists | undefined;
}

/**
 * Where a member of the campaign's list stands: left out of the audience by the filter or an
 * excluded list, so not a recipient at all, or a recipient the campaign mails or skips.
 */
type Standing = "filtered" | "excluded" | Schemas.AddressStatus;

/**
 * How a page of the list's members stands, decided in order (ADR-0052): the filter, which reads
 * nothing; then the excluded lists, a member being excluded while on one it has not opted out of;
 * then the address's status on the campaign's list. The memberships of the members the filter
 * keeps are read once, here, one range query per excluded list; each answer then reads the
 * member's address item, the one read a send makes for its status anyway, and only when asked,
 * so a slice that stops early reads no address it did not reach.
 */
export const standings = Effect.fn("Recipients.standings")(function* (
  audience: Audience,
  members: ReadonlyArray<Schemas.Contact>,
) {
  const store = yield* AudienceStore;
  const { listId, filter, excludeLists } = audience;

  const kept = new Set(
    members.flatMap((member) =>
      filter === undefined || matchesAttributes(filter, member.attributes) ? [member.id] : [],
    ),
  );

  const onExcluded =
    excludeLists === undefined
      ? new Map<string, ReadonlyArray<string>>()
      : yield* store.memberships([...kept], excludeLists);

  return Effect.fnUntraced(function* (member: Schemas.Contact) {
    if (!kept.has(member.id)) {
      return "filtered" satisfies Standing;
    }

    const state = yield* store.addressState(member.email);
    const lists = onExcluded.get(member.id) ?? [];

    return lists.some((excluded) => !optedOutOf(state, excluded))
      ? ("excluded" satisfies Standing)
      : statusOn(state, listId);
  });
});
