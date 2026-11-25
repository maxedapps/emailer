import * as Schemas from "@emailer/api/Schemas";
import { Data, DateTime, Effect, Option, Predicate, Record, Schema } from "effect";

import {
  itemReader,
  itemWriter,
  num,
  recordVersion,
  str,
  strMap,
  strSet,
  tableLogicalId,
} from "./Items.ts";

import { topicReads } from "./Lists.ts";

import type { OptOutScope } from "./Lists.ts";
import type { Action, QueryPrimitives, ReadPrimitives, UpdatePrimitives } from "./Primitives.ts";

/**
 * What is known about a mailbox independently of any contact, and outliving one: the topics its
 * owner opted out of (every list, for an opt-out from before ADR-0045; all marketing, when they
 * chose so), that the mail system reported it undeliverable, and its recent transient bounces. One item holds all three, so the status before each send is one read. It is keyed by
 * mailbox rather than by contact, so deleting and re-creating a contact escapes none of it. The
 * `EMAIL#` reservation is keyed by address too, but it is contact identity and belongs to
 * `Contacts.ts`.
 */
export const addressKey = (email: string) => ({
  pk: str(`ADDRESS#${Schemas.mailboxKey(email)}`),
  sk: str("ADDRESS"),
});

/**
 * A sign-up waiting for confirmation, one per address and list: a newer request replaces an older
 * one, and its link with it. DynamoDB's TTL deletes it once `ttl` has passed.
 */
export const pendingKey = (email: string, listId: string) => ({
  pk: addressKey(email).pk,
  sk: str(`PENDING#${listId}`),
});

/**
 * The evidence of one opt-in, keyed by when the subscriber joined. Append-only: each opt-in adds its
 * own, so a later sign-up can never overwrite the evidence of an earlier one.
 */
export const consentKey = (email: string, listId: string, joinedAt: string) => ({
  pk: addressKey(email).pk,
  sk: str(`CONSENT#${listId}#${joinedAt}`),
});

/**
 * A pending sign-up: whom to add and how, the consent evidence so far, and the hash of its link's
 * secret. `ttl` is in epoch seconds, as DynamoDB's TTL reads it.
 */
export const PendingSubscription = Schema.Struct({
  email: Schemas.NormalizedEmailAddress,
  listId: Schemas.EntityId,
  name: Schema.optional(Schemas.EntityName),
  attributes: Schema.optional(Schemas.ContactAttributes),
  source: Schemas.EntityName,
  wording: Schemas.ConsentWording,
  ip: Schema.optional(Schemas.IpAddress),
  requestedAt: Schemas.Timestamp,
  secretHash: Schema.String,
  ttl: Schema.Int,
});

export type PendingSubscription = typeof PendingSubscription.Type;

export const readPending = itemReader(PendingSubscription);

export const writeConsent = itemWriter(Schemas.ConsentRecord);

/**
 * The record of a member who joined at once, on the basis the caller named: a sign-up through a
 * single opt-in key, or an import with evidence. `ip` is the one the caller saw, if any. A consent
 * record names no basis, as every consent record did before the others existed.
 */
export const joinedAtOnce = (
  listId: string,
  consent: Schemas.LegalBasis,
  ip: string | undefined,
  subscribedAt: string,
): Schemas.ConsentRecord =>
  consent.basis === "consent"
    ? { listId, source: consent.source, wording: consent.wording, ip, subscribedAt }
    : { ...consent, listId, ip, subscribedAt };

const readConsent = itemReader(Schemas.ConsentRecord);

/**
 * Whichever write creates the item, it stamps the version and the mailbox: each write is an update
 * that may be the item's first.
 */
const stamped = (email: string) => ({
  expression: "v = if_not_exists(v, :v), email = if_not_exists(email, :email)",
  values: { ":v": num(recordVersion), ":email": str(Schemas.mailboxKey(email)) },
});

const transientWindow = { occurrences: 3, days: 30 } as const;

export interface AddressSuppression {
  readonly email: string;
  readonly reason: Schemas.SuppressionReason;
  readonly messageId: string;
  readonly feedbackId: string;
  readonly bounceSubType?: string | undefined;
  readonly complaintFeedbackType?: string | undefined;
  readonly complaintSubType?: string | undefined;
  readonly suppressedAt: string;
}

/** An opt-out from the mail of the list a link or a site names. */
export interface AddressOptOut {
  readonly email: string;
  readonly listId: string;
}

/**
 * The status reads a suppression by its presence alone, so one that is malformed still keeps its
 * recipient from being mailed; the opt-outs and the transient window are decoded.
 */
const readStatus = itemReader(
  Schema.Struct({
    optOuts: Schema.optionalKey(Schema.Array(Schema.String)),
    leftAllLists: Schema.optionalKey(Schema.Boolean),
    rejoined: Schema.optionalKey(Schema.Array(Schema.String)),
    leftAllMarketing: Schema.optionalKey(Schema.Boolean),
    rejoinedMarketing: Schema.optionalKey(Schema.Array(Schema.String)),
    suppression: Schema.optionalKey(Schema.Unknown),
    transientBounces: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
);

/** The whole item, as `addresses status` reports it. */
const AddressItem = Schema.Struct({
  optOuts: Schema.optionalKey(Schemas.AddressRecord.fields.optOuts),
  leftAllLists: Schema.optionalKey(Schemas.AddressRecord.fields.leftAllLists),
  rejoined: Schema.optionalKey(Schemas.AddressRecord.fields.rejoined),
  leftAllMarketing: Schema.optionalKey(Schemas.AddressRecord.fields.leftAllMarketing),
  rejoinedMarketing: Schema.optionalKey(Schemas.AddressRecord.fields.rejoinedMarketing),
  suppression: Schemas.AddressRecord.fields.suppression,
  transientBounces: Schema.optionalKey(Schema.Array(Schema.String)),
});

const readRecord = itemReader(AddressItem);

/**
 * An occurrence is `<bounce timestamp>#<feedbackId>` (ADR-0030); one that does not parse is outside
 * the window. Entries from before ADR-0030 hold the processing time instead, in the same form.
 */
const occurredSince = (occurrence: string, windowStart: DateTime.Utc): boolean => {
  const separator = occurrence.indexOf("#");

  return (
    separator > 0 &&
    Option.exists(DateTime.make(occurrence.slice(0, separator)), (occurredAt) =>
      DateTime.isGreaterThanOrEqualTo(occurredAt, windowStart),
    )
  );
};

/** Whether the mailbox takes mail at all, whichever list it is sent from. */
const mailboxStatusOf = (
  stored: { readonly suppression?: unknown; readonly transientBounces?: ReadonlyArray<string> },
  now: DateTime.Utc,
): Schemas.MailboxStatus => {
  if (stored.suppression !== undefined) {
    return "suppressed";
  }

  const windowStart = DateTime.subtract(now, { days: transientWindow.days });

  const inWindow = (stored.transientBounces ?? []).filter((occurrence) =>
    occurredSince(occurrence, windowStart),
  );

  return inWindow.length >= transientWindow.occurrences ? "bouncing" : "mailable";
};

/** The suppression's fields as a string map, leaving out those the event did not carry. */
const suppressionMap = (suppression: AddressSuppression) =>
  strMap(
    Record.filter(
      {
        reason: suppression.reason,
        messageId: suppression.messageId,
        feedbackId: suppression.feedbackId,
        suppressedAt: suppression.suppressedAt,
        bounceSubType: suppression.bounceSubType,
        complaintFeedbackType: suppression.complaintFeedbackType,
        complaintSubType: suppression.complaintSubType,
      },
      Predicate.isNotUndefined,
    ),
  );

/** A transient bounce, as one event reported it. */
export interface TransientBounce {
  readonly email: string;
  /** When the bounce happened, as a canonical ISO timestamp. */
  readonly occurredAt: string;
  readonly feedbackId: string;
}

/**
 * What a feedback event does to a mailbox, for every mail this service sends. The first suppression
 * stands: a later event for the same mailbox changes nothing. A transient bounce adds its event's
 * entry to the window, so a redelivered event adds nothing new.
 */
export const mailboxFeedbackWrites = (primitives: Pick<UpdatePrimitives, "update">) => {
  const { update } = primitives;

  const suppressAddress = Effect.fn("Storage.suppressAddress")((
    suppression: AddressSuppression,
  ) => {
    const stamp = stamped(suppression.email);

    return update("suppressAddress", {
      Key: addressKey(suppression.email),
      UpdateExpression: `SET ${stamp.expression}, suppression = if_not_exists(suppression, :s)`,
      ExpressionAttributeValues: { ...stamp.values, ":s": suppressionMap(suppression) },
    });
  });

  const addTransientBounce = Effect.fn("Storage.addTransientBounce")((bounce: TransientBounce) => {
    const stamp = stamped(bounce.email);

    return update("addTransientBounce", {
      Key: addressKey(bounce.email),
      UpdateExpression: `SET ${stamp.expression} ADD transientBounces :bounce`,
      ExpressionAttributeValues: {
        ...stamp.values,
        ":bounce": strSet([`${bounce.occurredAt}#${bounce.feedbackId}`]),
      },
    });
  });

  return { suppressAddress, addTransientBounce } as const;
};

/**
 * The opt-outs: the public unsubscribe function's whole persistence need, split from suppression
 * so the one unauthenticated surface in the system can read nothing but a list's topic and cannot
 * query or delete anything (ADR-0004, ADR-0048). The API's opt-out on a site's behalf makes the
 * same writes (ADR-0037).
 */
export const optOutWrites = (
  primitives: Pick<ReadPrimitives, "readAttributes"> & Pick<UpdatePrimitives, "update">,
) => {
  const { update } = primitives;
  const { topicOf } = topicReads(primitives);

  /**
   * Adds the topic of the named list to the mailbox's opt-outs, which leaves that topic and every
   * segment of it (ADR-0048). A set adds idempotently.
   */
  const optOut = Effect.fn("Storage.optOut")(function* (request: AddressOptOut) {
    const topicId = yield* topicOf(request.listId);
    const stamp = stamped(request.email);

    yield* update("optOut", {
      Key: addressKey(request.email),
      UpdateExpression: `SET ${stamp.expression} ADD optOuts :topic`,
      ExpressionAttributeValues: { ...stamp.values, ":topic": strSet([topicId]) },
    });
  });

  /**
   * Leaves the named list's topic, as {@link optOut} does, and every marketing topic, present and
   * future, including any it joined again since it last left them all (ADR-0048). One write, so
   * the broader choice never lands without the narrower one. Repeating it changes nothing.
   */
  const optOutOfMarketing = Effect.fn("Storage.optOutOfMarketing")(function* (
    request: AddressOptOut,
  ) {
    const topicId = yield* topicOf(request.listId);
    const stamp = stamped(request.email);

    yield* update("optOutOfMarketing", {
      Key: addressKey(request.email),
      UpdateExpression: `SET ${stamp.expression}, leftAllMarketing = :left REMOVE rejoinedMarketing ADD optOuts :topic`,
      ExpressionAttributeValues: {
        ...stamp.values,
        ":left": { BOOL: true },
        ":topic": strSet([topicId]),
      },
    });
  });

  return { optOut, optOutOfMarketing } as const;
};

/**
 * What an address left: the topics it opted out of one by one, every list (ADR-0047) and all
 * marketing (ADR-0048).
 */
export interface OptOutState {
  readonly optOuts: ReadonlyArray<string>;
  /** It opted out while an opt-out still covered every list, existing and future. */
  readonly leftAllLists: boolean;
  /** The topics it joined again on consent since it left all lists. */
  readonly rejoined: ReadonlyArray<string>;
  /** It left every marketing topic, existing and future. */
  readonly leftAllMarketing: boolean;
  /** The marketing topics it joined again on consent since it last left all marketing. */
  readonly rejoinedMarketing: ReadonlyArray<string>;
}

/** The address item as a send or a sign-up decides on it: what it left, and its mailbox. */
export interface AddressState extends OptOutState {
  readonly mailbox: Schemas.MailboxStatus;
}

/** A mailbox nothing was ever recorded for. */
const unrecorded: AddressState = {
  optOuts: [],
  leftAllLists: false,
  rejoined: [],
  leftAllMarketing: false,
  rejoinedMarketing: [],
  mailbox: "mailable",
};

/** Whether leaving all marketing keeps the address off this list (ADR-0048). */
const leftItsMarketing = (state: OptOutState, scope: OptOutScope): boolean =>
  scope.category === "marketing" &&
  state.leftAllMarketing &&
  !state.rejoinedMarketing.includes(scope.topicId);

/**
 * An opt-out keeps the address off its topic, every segment of it, and no other topic (ADR-0045,
 * ADR-0048); one from before ADR-0045 keeps it off every topic it has not joined again on consent
 * since (ADR-0047); leaving all marketing keeps it off every marketing topic it has not joined
 * again since. Sends, test sends, sign-ups and the status read all decide by this.
 */
export const optedOutOf = (state: OptOutState, scope: OptOutScope): boolean =>
  state.optOuts.includes(scope.topicId) ||
  (state.leftAllLists && !state.rejoined.includes(scope.topicId)) ||
  leftItsMarketing(state, scope);

/**
 * Brings an address back onto a topic it left: the topic leaves its opt-outs and joins the topics
 * it rejoined after leaving all lists or all marketing, whichever it did. Only a consent does this,
 * inside its join transaction (ADR-0045, ADR-0047, ADR-0048).
 */
export const rejoinAction = (
  email: string,
  scope: OptOutScope,
  state: OptOutState,
): Action<never> => {
  const rejoins = [
    ...(state.leftAllLists ? ["rejoined :topic"] : []),
    ...(leftItsMarketing(state, scope) ? ["rejoinedMarketing :topic"] : []),
  ];

  return {
    Update: {
      Table: tableLogicalId,
      Key: addressKey(email),
      UpdateExpression:
        rejoins.length === 0
          ? "DELETE optOuts :topic"
          : `DELETE optOuts :topic ADD ${rejoins.join(", ")}`,
      ExpressionAttributeValues: { ":topic": strSet([scope.topicId]) },
    },
  };
};

/** The lists an address left, and whether its mailbox takes mail at all: one strongly consistent read. */
export const readAddressState = Effect.fnUntraced(function* (
  primitives: ReadPrimitives,
  operation: string,
  email: string,
) {
  const { Item } = yield* primitives.readItem(operation, addressKey(email));

  if (Item === undefined) {
    return unrecorded;
  }

  const stored = yield* readStatus(operation, Item);

  return {
    optOuts: stored.optOuts ?? [],
    leftAllLists: stored.leftAllLists ?? false,
    rejoined: stored.rejoined ?? [],
    leftAllMarketing: stored.leftAllMarketing ?? false,
    rejoinedMarketing: stored.rejoinedMarketing ?? [],
    mailbox: mailboxStatusOf(stored, yield* DateTime.now),
  } satisfies AddressState;
});

/** The Unix time `ttl` holds, as the timestamp it is. */
const expiryOf = (ttl: number): string => DateTime.formatIso(DateTime.makeUnsafe(ttl * 1000));

export const addressReads = (primitives: ReadPrimitives & QueryPrimitives) => {
  const { runQuery } = primitives;

  /** An opt-out is the human's decision and answers ahead of the mail system's. */
  const addressStatus = Effect.fn("Storage.addressStatus")(function* (
    email: string,
    scope: OptOutScope,
  ) {
    const state = yield* readAddressState(primitives, "addressStatus", email);

    return optedOutOf(state, scope) ? ("unsubscribed" as const) : state.mailbox;
  });

  /**
   * The address's whole partition in one strongly consistent query: its item, its consent records
   * and its pending sign-ups.
   */
  const addressRecord = Effect.fn("Storage.addressRecord")(function* (email: string) {
    const key = addressKey(email);

    const partition = yield* runQuery("addressRecord", "base-table", {
      KeyConditionExpression: "pk = :pk",
      ExpressionAttributeValues: { ":pk": key.pk },
    });

    let stored: typeof AddressItem.Type = {};
    const consents: Array<Schemas.ConsentRecord> = [];
    const pending: Array<Schemas.PendingConfirmation> = [];

    for (const item of partition.Items ?? []) {
      const sk = item.sk?.S ?? "";

      if (sk === key.sk.S) {
        stored = yield* readRecord("addressRecord", item);
      } else if (sk.startsWith("CONSENT#")) {
        consents.push(yield* readConsent("addressRecord", item));
      } else if (sk.startsWith("PENDING#")) {
        const { listId, requestedAt, ttl } = yield* readPending("addressRecord", item);

        pending.push({ listId, requestedAt, expiresAt: expiryOf(ttl) });
      }
    }

    const record = {
      email,
      status: mailboxStatusOf(stored, yield* DateTime.now),
      optOuts: stored.optOuts ?? [],
      leftAllLists: stored.leftAllLists ?? false,
      rejoined: stored.rejoined ?? [],
      leftAllMarketing: stored.leftAllMarketing ?? false,
      rejoinedMarketing: stored.rejoinedMarketing ?? [],
      transientBounces: stored.transientBounces ?? [],
      consents,
      pending,
      accountSuppression: null,
    };

    return (
      stored.suppression === undefined ? record : { ...record, suppression: stored.suppression }
    ) satisfies Schemas.AddressRecord;
  });

  return { addressStatus, addressRecord } as const;
};

/** No address item: there is nothing to clear. */
class NothingStored extends Data.TaggedError("NothingStored") {}

export const addressWrites = (primitives: Pick<UpdatePrimitives, "updateIf">) => {
  const { updateIf } = primitives;

  /**
   * Clears the suppression and the transient window. Opt-outs stay: they are the recipient's
   * decisions, not delivery faults. Conditioned on the item existing, so a mailbox with nothing
   * recorded does not gain an empty item.
   */
  const unsuppress = Effect.fn("Storage.unsuppress")((email: string) =>
    updateIf(
      "unsuppress",
      {
        Key: addressKey(email),
        UpdateExpression: "REMOVE suppression, transientBounces",
        ConditionExpression: "attribute_exists(pk)",
      },
      () => new NothingStored(),
    ).pipe(
      Effect.asVoid,
      Effect.catchTag("NothingStored", () => Effect.void),
    ),
  );

  return { unsuppress } as const;
};
