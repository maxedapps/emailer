import type * as dynamodb from "@distilled.cloud/aws/dynamodb";
import * as Errors from "@emailer/api/Errors";
import { DateTime, Effect } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "@effect/vitest";

import { addressReads, addressWrites, mailboxFeedbackWrites, optOutWrites } from "./Addresses.ts";
import {
  conditionFailed,
  createdAt,
  listId,
  primitivesFor,
  scriptedTable,
  serverError,
  succeeded,
} from "./Testing.ts";

import type { Table } from "./Testing.ts";

import type { AddressOptOut, AddressSuppression } from "./Addresses.ts";
import type { OptOutScope } from "./Lists.ts";

const operationsFor = (table: Table) => {
  const primitives = primitivesFor(table);

  return {
    ...mailboxFeedbackWrites(primitives),
    ...optOutWrites(primitives),
    ...addressReads(primitives),
    ...addressWrites(primitives),
  } as const;
};

const email = "user@example.com";

const key = { pk: { S: `ADDRESS#${email}` }, sk: { S: "ADDRESS" } };

/** What every write sets when it may be the item's first. */
const stampValues = { ":v": { N: "1" }, ":email": { S: email } };

const suppression: AddressSuppression = {
  email: "User@Example.com",
  reason: "bounce",
  messageId: "0100019",
  feedbackId: "0100019a-6c6f-4a39-8f12-0b2f9c3d4e5f",
  bounceSubType: "General",
  suppressedAt: createdAt,
};

const optOut: AddressOptOut = { email: "User@Example.com", listId };

const otherListId = "0195f0a0-1111-4222-8333-44444444209e";

const thirdListId = "0195f0a0-1111-4222-8333-44444444309e";

const marketing = (topicId: string): OptOutScope => ({ topicId, category: "marketing" });

const listKey = (id: string) => ({ pk: { S: `LIST#${id}` }, sk: { S: "META" } });

/** The one read an opt-out makes: the list's topic, eventually consistent (ADR-0048). */
const topicRead = (id: string) => ({
  Key: listKey(id),
  ProjectionExpression: "#a0, #a1",
  ExpressionAttributeNames: { "#a0": "v", "#a1": "topicId" },
});

const now = Date.parse("2026-09-15T00:00:00.000Z");

const day = 86_400_000;

const bounce = (millis: number, id: string) =>
  `${DateTime.formatIso(DateTime.makeUnsafe(millis))}#${id}`;

/** The address item with the facts a test gives it, as the writes above leave it. */
const stored = (facts: dynamodb.AttributeMap = {}): dynamodb.AttributeMap => ({
  ...key,
  v: { N: "1" },
  email: { S: email },
  ...facts,
});

const optedOut = { optOuts: { SS: [listId] } };

const suppressed = {
  suppression: {
    M: {
      reason: { S: "bounce" },
      messageId: { S: "0100019" },
      feedbackId: { S: "0100019a" },
      suppressedAt: { S: createdAt },
      bounceSubType: { S: "General" },
    },
  },
};

const bounces = (...occurrences: ReadonlyArray<string>) => ({
  transientBounces: { SS: [...occurrences] },
});

const holding = (item: dynamodb.AttributeMap) =>
  scriptedTable({ getItem: [Effect.succeed({ Item: item })] });

describe("suppressAddress", () => {
  it.effect(
    "records the first suppression on the mailbox's item, stamping version and mailbox",
    () =>
      Effect.gen(function* () {
        const table = scriptedTable({ updateItem: [succeeded] });

        yield* operationsFor(table).suppressAddress(suppression);

        expect(table.updateItemRequests).toStrictEqual([
          {
            Key: key,
            UpdateExpression:
              "SET v = if_not_exists(v, :v), email = if_not_exists(email, :email), suppression = if_not_exists(suppression, :s)",
            ExpressionAttributeValues: {
              ...stampValues,
              ":s": {
                M: {
                  reason: { S: "bounce" },
                  messageId: { S: "0100019" },
                  feedbackId: { S: "0100019a-6c6f-4a39-8f12-0b2f9c3d4e5f" },
                  suppressedAt: { S: createdAt },
                  bounceSubType: { S: "General" },
                },
              },
            },
          },
        ]);
      }),
  );
});

describe("addTransientBounce", () => {
  it.effect(
    "adds the event's bounce time and feedback id to the mailbox's window, stamping the item",
    () =>
      Effect.gen(function* () {
        const table = scriptedTable({ updateItem: [succeeded] });

        yield* operationsFor(table).addTransientBounce({
          email: "User@Example.com",
          occurredAt: createdAt,
          feedbackId: "0100019a-6c6f-4a39-8f12-0b2f9c3d4e5f",
        });

        expect(table.updateItemRequests).toStrictEqual([
          {
            Key: key,
            UpdateExpression:
              "SET v = if_not_exists(v, :v), email = if_not_exists(email, :email) ADD transientBounces :bounce",
            ExpressionAttributeValues: {
              ...stampValues,
              ":bounce": { SS: [`${createdAt}#0100019a-6c6f-4a39-8f12-0b2f9c3d4e5f`] },
            },
          },
        ]);
      }),
  );
});

describe("optOut", () => {
  it.effect("adds a topic to the mailbox's opt-outs in one update and names no contact", () =>
    Effect.gen(function* () {
      const table = scriptedTable({
        getItem: [Effect.succeed({ Item: { v: { N: "1" } } })],
        updateItem: [succeeded],
      });

      yield* operationsFor(table).optOut(optOut);

      expect(table.getItemRequests).toStrictEqual([topicRead(listId)]);
      expect(table.updateItemRequests).toStrictEqual([
        {
          Key: key,
          UpdateExpression:
            "SET v = if_not_exists(v, :v), email = if_not_exists(email, :email) ADD optOuts :topic",
          ExpressionAttributeValues: { ...stampValues, ":topic": { SS: [listId] } },
        },
      ]);
    }),
  );

  // ADR-0048: a segment is the operator's selection from its topic, so leaving it leaves the topic.
  it.effect("records an opt-out from a segment's mail on its topic", () =>
    Effect.gen(function* () {
      const table = scriptedTable({
        getItem: [Effect.succeed({ Item: { v: { N: "1" }, topicId: { S: listId } } })],
        updateItem: [succeeded],
      });

      yield* operationsFor(table).optOut({ ...optOut, listId: otherListId });

      expect(table.getItemRequests).toStrictEqual([topicRead(otherListId)]);
      expect(table.updateItemRequests[0]?.ExpressionAttributeValues).toMatchObject({
        ":topic": { SS: [listId] },
      });
    }),
  );

  // A link outlives its list: the opt-out still keeps the ID's campaigns away.
  it.effect("records an opt-out from a list since deleted on its own ID", () =>
    Effect.gen(function* () {
      const table = scriptedTable({ getItem: [succeeded], updateItem: [succeeded] });

      yield* operationsFor(table).optOut(optOut);

      expect(table.updateItemRequests[0]?.ExpressionAttributeValues).toMatchObject({
        ":topic": { SS: [listId] },
      });
    }),
  );

  it.effect("still reports a provider that is unavailable", () =>
    Effect.gen(function* () {
      const table = scriptedTable({ getItem: [succeeded], updateItem: [Effect.fail(serverError)] });

      const failure = yield* Effect.flip(operationsFor(table).optOut(optOut));

      expect(failure).toBeInstanceOf(Errors.StorageUnavailable);
      expect(failure).toMatchObject({ operation: "optOut" });
    }),
  );

  it.effect("writes nothing when the list's topic cannot be read", () =>
    Effect.gen(function* () {
      const table = scriptedTable({ getItem: [Effect.fail(serverError)] });

      const failure = yield* Effect.flip(operationsFor(table).optOut(optOut));

      expect(failure).toMatchObject({ operation: "topicOf" });
      expect(table.updateItemRequests).toStrictEqual([]);
    }),
  );
});

describe("optOutOfMarketing", () => {
  it.effect(
    "leaves the link's topic and all marketing in one update, dropping earlier rejoins",
    () =>
      Effect.gen(function* () {
        const table = scriptedTable({ getItem: [succeeded], updateItem: [succeeded] });

        yield* operationsFor(table).optOutOfMarketing(optOut);

        expect(table.getItemRequests).toStrictEqual([topicRead(listId)]);
        expect(table.updateItemRequests).toStrictEqual([
          {
            Key: key,
            UpdateExpression:
              "SET v = if_not_exists(v, :v), email = if_not_exists(email, :email), leftAllMarketing = :left REMOVE rejoinedMarketing ADD optOuts :topic",
            ExpressionAttributeValues: {
              ...stampValues,
              ":left": { BOOL: true },
              ":topic": { SS: [listId] },
            },
          },
        ]);
      }),
  );
});

describe("addressStatus", () => {
  it.effect("reads the mailbox's one item, strongly consistently", () =>
    Effect.gen(function* () {
      const table = holding(stored(optedOut));

      expect(yield* operationsFor(table).addressStatus("User@Example.com", marketing(listId))).toBe(
        "unsubscribed",
      );
      expect(table.getItemRequests).toStrictEqual([{ Key: key, ConsistentRead: true }]);
    }),
  );

  // ADR-0045: leaving one list keeps that list away and no other.
  it.effect("reports an address that left another list only as mailable", () =>
    Effect.gen(function* () {
      expect(
        yield* operationsFor(holding(stored(optedOut))).addressStatus(
          email,
          marketing(otherListId),
        ),
      ).toBe("mailable");
    }),
  );

  // ADR-0047: an opt-out from before ADR-0045 keeps every list away but those rejoined since.
  it.effect(
    "reports an address that left all lists as unsubscribed from any it did not rejoin",
    () =>
      Effect.gen(function* () {
        const leftAll = stored({
          ...optedOut,
          leftAllLists: { BOOL: true },
          rejoined: { SS: [otherListId] },
        });

        const statusOn = (list: string) =>
          operationsFor(holding(leftAll)).addressStatus(email, marketing(list));

        expect(yield* statusOn(listId)).toBe("unsubscribed");
        expect(yield* statusOn(thirdListId)).toBe("unsubscribed");
        expect(yield* statusOn(otherListId)).toBe("mailable");
      }),
  );

  it.effect("keeps a list the address rejoined and then left again away", () =>
    Effect.gen(function* () {
      const table = holding(
        stored({ ...optedOut, leftAllLists: { BOOL: true }, rejoined: { SS: [listId] } }),
      );

      expect(yield* operationsFor(table).addressStatus(email, marketing(listId))).toBe(
        "unsubscribed",
      );
    }),
  );

  // ADR-0048: leaving all marketing keeps every marketing topic away, one made later too, but no
  // product or service topic, and none the address joined again by consent since.
  it.effect("reports an address that left all marketing as unsubscribed from marketing only", () =>
    Effect.gen(function* () {
      const leftMarketing = stored({
        leftAllMarketing: { BOOL: true },
        rejoinedMarketing: { SS: [otherListId] },
      });

      const statusOn = (scope: OptOutScope) =>
        operationsFor(holding(leftMarketing)).addressStatus(email, scope);

      expect(yield* statusOn(marketing(listId))).toBe("unsubscribed");
      expect(yield* statusOn(marketing(otherListId))).toBe("mailable");
      expect(yield* statusOn({ topicId: thirdListId, category: "product" })).toBe("mailable");
      expect(yield* statusOn({ topicId: thirdListId, category: "service" })).toBe("mailable");
    }),
  );

  it.effect("keeps a topic opted out of one by one away after a marketing rejoin", () =>
    Effect.gen(function* () {
      const table = holding(
        stored({
          ...optedOut,
          leftAllMarketing: { BOOL: true },
          rejoinedMarketing: { SS: [listId] },
        }),
      );

      expect(yield* operationsFor(table).addressStatus(email, marketing(listId))).toBe(
        "unsubscribed",
      );
    }),
  );

  it.effect("reports a mailbox nothing was ever recorded for as mailable", () =>
    Effect.gen(function* () {
      expect(
        yield* operationsFor(scriptedTable({ getItem: [succeeded] })).addressStatus(
          email,
          marketing(listId),
        ),
      ).toBe("mailable");
    }),
  );

  it.effect("reports the human's decision ahead of the mail system's report", () =>
    Effect.gen(function* () {
      const table = holding(stored({ ...optedOut, ...suppressed, ...bounces(bounce(now, "a")) }));

      expect(yield* operationsFor(table).addressStatus(email, marketing(listId))).toBe(
        "unsubscribed",
      );
    }),
  );

  it.effect("reports suppressed ahead of bouncing", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);

      const table = holding(
        stored({
          ...suppressed,
          ...bounces(
            bounce(now - day, "a"),
            bounce(now - 2 * day, "b"),
            bounce(now - 3 * day, "c"),
          ),
        }),
      );

      expect(yield* operationsFor(table).addressStatus(email, marketing(listId))).toBe(
        "suppressed",
      );
    }),
  );

  it.effect("reports bouncing when exactly three bounces fall inside thirty days", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);

      const table = holding(
        stored(bounces(bounce(now, "a"), bounce(now - day, "b"), bounce(now - 30 * day, "c"))),
      );

      expect(yield* operationsFor(table).addressStatus(email, marketing(listId))).toBe("bouncing");
    }),
  );

  it.effect("reports mailable when one of three bounces is just outside the window", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);

      const table = holding(
        stored(
          bounces(
            bounce(now - day, "a"),
            bounce(now - 2 * day, "b"),
            bounce(now - 30 * day - 1, "c"),
          ),
        ),
      );

      expect(yield* operationsFor(table).addressStatus(email, marketing(listId))).toBe("mailable");
    }),
  );

  it.effect("never reports a mailable address when the read failed", () =>
    Effect.gen(function* () {
      const table = scriptedTable({ getItem: [Effect.fail(serverError)] });

      const failure = yield* Effect.flip(
        operationsFor(table).addressStatus(email, marketing(listId)),
      );

      expect(failure).toBeInstanceOf(Errors.StorageUnavailable);
      expect(failure).toMatchObject({ operation: "addressStatus" });
    }),
  );
});

describe("addressRecord", () => {
  it.effect(
    "reads the address's partition and reports its item, consents of both kinds and pending sign-ups",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);

        const occurrences = [bounce(now - day, "a"), bounce(now - 2 * day, "b")];

        const consent = {
          listId,
          source: "Website footer",
          wording: "Send me the newsletter.",
          ip: "203.0.113.7",
          requestedAt: createdAt,
          confirmedAt: "2026-09-11T10:05:00.000Z",
          confirmIp: "203.0.113.8",
        };

        const directConsent = {
          listId: otherListId,
          source: "Waitlist",
          wording: "Tell me when it opens.",
          ip: "203.0.113.9",
          subscribedAt: "2026-09-12T08:00:00.000Z",
        };

        const accountHolder = {
          basis: "accountHolder",
          listId: thirdListId,
          source: "Account sign-up",
          subscribedAt: "2026-09-13T08:00:00.000Z",
        };

        const consentItem = (record: Record<string, string>, at: string) => ({
          pk: key.pk,
          sk: { S: `CONSENT#${record["listId"]}#${at}` },
          v: { N: "1" },
          ...Object.fromEntries(
            Object.entries(record).map(([name, value]) => [name, { S: value }]),
          ),
        });

        const table = scriptedTable({
          query: [
            Effect.succeed({
              Items: [
                stored({ ...optedOut, ...suppressed, ...bounces(...occurrences) }),
                consentItem(consent, consent.confirmedAt),
                consentItem(directConsent, directConsent.subscribedAt),
                consentItem(accountHolder, accountHolder.subscribedAt),
                {
                  pk: key.pk,
                  sk: { S: `PENDING#${otherListId}` },
                  v: { N: "1" },
                  email: { S: email },
                  listId: { S: otherListId },
                  source: { S: "Website footer" },
                  wording: { S: "Send me the newsletter." },
                  ip: { S: "203.0.113.7" },
                  requestedAt: { S: createdAt },
                  secretHash: { S: "0".repeat(64) },
                  // 2026-09-18T10:00:00.000Z
                  ttl: { N: "1789725600" },
                },
              ],
            }),
          ],
        });

        expect(yield* operationsFor(table).addressRecord("User@Example.com")).toStrictEqual({
          email: "User@Example.com",
          status: "suppressed",
          optOuts: [listId],
          leftAllLists: false,
          rejoined: [],
          leftAllMarketing: false,
          rejoinedMarketing: [],
          suppression: { reason: "bounce", suppressedAt: createdAt, bounceSubType: "General" },
          transientBounces: occurrences,
          consents: [consent, directConsent, accountHolder],
          pending: [
            { listId: otherListId, requestedAt: createdAt, expiresAt: "2026-09-18T10:00:00.000Z" },
          ],
          accountSuppression: null,
        });
        expect(table.queryRequests).toStrictEqual([
          {
            KeyConditionExpression: "pk = :pk",
            ExpressionAttributeValues: { ":pk": key.pk },
            ConsistentRead: true,
          },
        ]);
      }),
  );

  it.effect("reports an address that left all lists and the lists it rejoined since", () =>
    Effect.gen(function* () {
      const table = scriptedTable({
        query: [
          Effect.succeed({
            Items: [
              stored({
                ...optedOut,
                leftAllLists: { BOOL: true },
                rejoined: { SS: [otherListId] },
              }),
            ],
          }),
        ],
      });

      expect(yield* operationsFor(table).addressRecord(email)).toMatchObject({
        optOuts: [listId],
        leftAllLists: true,
        rejoined: [otherListId],
        leftAllMarketing: false,
        rejoinedMarketing: [],
      });
    }),
  );

  it.effect("reports an address that left all marketing and the topics it rejoined since", () =>
    Effect.gen(function* () {
      const table = scriptedTable({
        query: [
          Effect.succeed({
            Items: [
              stored({ leftAllMarketing: { BOOL: true }, rejoinedMarketing: { SS: [listId] } }),
            ],
          }),
        ],
      });

      expect(yield* operationsFor(table).addressRecord(email)).toMatchObject({
        optOuts: [],
        leftAllLists: false,
        leftAllMarketing: true,
        rejoinedMarketing: [listId],
      });
    }),
  );

  it.effect("reports a mailbox nothing was recorded for as mailable and empty", () =>
    Effect.gen(function* () {
      expect(
        yield* operationsFor(scriptedTable({ query: [succeeded] })).addressRecord(email),
      ).toStrictEqual({
        email,
        status: "mailable",
        optOuts: [],
        leftAllLists: false,
        rejoined: [],
        leftAllMarketing: false,
        rejoinedMarketing: [],
        transientBounces: [],
        consents: [],
        pending: [],
        accountSuppression: null,
      });
    }),
  );
});

describe("unsuppress", () => {
  it.effect(
    "clears the suppression and the bounces of an existing item, and keeps the opt-out",
    () =>
      Effect.gen(function* () {
        const table = scriptedTable({ updateItem: [succeeded] });

        yield* operationsFor(table).unsuppress(email);

        expect(table.updateItemRequests).toStrictEqual([
          {
            Key: key,
            UpdateExpression: "REMOVE suppression, transientBounces",
            ConditionExpression: "attribute_exists(pk)",
          },
        ]);
      }),
  );

  it.effect("does nothing, successfully, for a mailbox with no item", () =>
    operationsFor(scriptedTable({ updateItem: [conditionFailed] })).unsuppress(email),
  );
});
