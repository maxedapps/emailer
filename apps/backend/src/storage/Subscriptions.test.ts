import * as dynamodb from "@distilled.cloud/aws/dynamodb";
import { describe, expect, it } from "@effect/vitest";
import * as Errors from "@emailer/api/Errors";
import type * as Schemas from "@emailer/api/Schemas";
import { Effect } from "effect";

import { allPrimitives } from "./Primitives.ts";
import { SubscriptionState, subscriptionOperations } from "./Subscriptions.ts";
import { tableLogicalId } from "./Items.ts";
import { cancelled, contactId, listId, scriptedTable, succeeded, tokensFor } from "./Testing.ts";

import type { OptOutState } from "./Addresses.ts";
import type {
  DirectSubscription,
  SubscriptionConfirmation,
  SubscriptionRequest,
} from "./Subscriptions.ts";
import type { Table, TransactionReply } from "./Testing.ts";

const email = "sam@example.com";

const requestedAt = "2026-09-25T10:00:00.000Z";

const secretHash = "8ff2188e7463211f1a0af5b018552b52a593961c9d2787014067565a31862a83";

const request: SubscriptionRequest = {
  email,
  listId,
  name: "Sam",
  source: "Website footer",
  wording: "Send me the monthly newsletter.",
  ip: "203.0.113.7",
  requestedAt,
  secretHash,
};

const addressPk = `ADDRESS#${email}`;

/** The pending item as `request` leaves it, expiring seven days later. */
const pendingItem: dynamodb.AttributeMap = {
  pk: { S: addressPk },
  sk: { S: `PENDING#${listId}` },
  v: { N: "1" },
  email: { S: email },
  listId: { S: listId },
  name: { S: "Sam" },
  source: { S: "Website footer" },
  wording: { S: "Send me the monthly newsletter." },
  ip: { S: "203.0.113.7" },
  requestedAt: { S: requestedAt },
  secretHash: { S: secretHash },
  // 2026-10-02T10:00:00.000Z
  ttl: { N: "1790935200" },
};

const operationsFor = (table: Table) =>
  subscriptionOperations(allPrimitives(table.operations, tokensFor(table.transactionRequests)));

describe("requestSubscription", () => {
  it.effect(
    "puts the pending sign-up with a TTL seven days on, unless one is under an hour old",
    () =>
      Effect.gen(function* () {
        const table = scriptedTable({ putItem: [succeeded] });

        yield* operationsFor(table).requestSubscription(request);

        expect(table.putItemRequests).toStrictEqual([
          {
            Item: pendingItem,
            ConditionExpression:
              "attribute_not_exists(pk) OR requestedAt < :hourAgo OR secretHash = :secretHash",
            ExpressionAttributeValues: {
              ":hourAgo": { S: "2026-09-25T09:00:00.000Z" },
              ":secretHash": { S: secretHash },
            },
            ReturnValuesOnConditionCheckFailure: "ALL_OLD",
          },
        ]);
      }),
  );

  it.effect("refuses a sign-up within the hour, naming when the next mail may go", () =>
    Effect.gen(function* () {
      const earlier = { ...pendingItem, requestedAt: { S: "2026-09-25T09:40:00.000Z" } };

      const table = scriptedTable({
        putItem: [
          Effect.fail(
            new dynamodb.ConditionalCheckFailedException({ message: "refused", Item: earlier }),
          ),
        ],
      });

      expect(yield* Effect.flip(operationsFor(table).requestSubscription(request))).toStrictEqual(
        new Errors.ConfirmationRecentlySent({ retryAfter: "2026-09-25T10:40:00.000Z" }),
      );
    }),
  );
});

/**
 * A table holding exactly `items`, answering each read by its key whatever the call order, and each
 * transaction as scripted.
 */
const holding = (
  items: ReadonlyArray<dynamodb.AttributeMap>,
  transactions: ReadonlyArray<TransactionReply> = [],
): Table => {
  const table = scriptedTable({ transactWriteItems: transactions });
  const byKey = new Map(items.map((item) => [`${item.pk?.S} ${item.sk?.S}`, item]));
  const held = (key: dynamodb.AttributeMap) => byKey.get(`${key["pk"]?.S} ${key["sk"]?.S}`);

  return {
    ...table,
    operations: {
      ...table.operations,
      getItem: (read) =>
        Effect.sync(() => {
          table.getItemRequests.push(read);

          const item = held(read.Key);

          return item === undefined ? {} : { Item: item };
        }),
      batchGetItem: (read) =>
        Effect.sync(() => {
          table.batchGetItemRequests.push(read);

          const keys = Object.values(read.RequestItems).flatMap((entry) => entry?.Keys ?? []);

          return {
            Responses: {
              [tableLogicalId]: keys.flatMap((key) => {
                const item = held(key);

                return item === undefined ? [] : [item];
              }),
            },
          };
        }),
    },
  };
};

const addressItem = (facts: dynamodb.AttributeMap = {}) => ({
  pk: { S: addressPk },
  sk: { S: "ADDRESS" },
  v: { N: "1" },
  email: { S: email },
  ...facts,
});

const reservation = {
  pk: { S: `EMAIL#${email}` },
  sk: { S: "META" },
  v: { N: "1" },
  contactId: { S: contactId },
};

const membership = {
  pk: { S: `LIST#${listId}` },
  sk: { S: `MEMBER#${contactId}` },
  v: { N: "1" },
  listId: { S: listId },
  contactId: { S: contactId },
  addedAt: { S: requestedAt },
};

const suppression = {
  suppression: {
    M: { reason: { S: "bounce" }, suppressedAt: { S: requestedAt } },
  },
};

const otherListId = "0195f0a0-1111-4222-8333-44444444209e";

/** The list item a sign-up names: a marketing topic, unless a test makes it something else. */
const listItem = (facts: dynamodb.AttributeMap = {}) => ({
  pk: { S: `LIST#${listId}` },
  sk: { S: "META" },
  v: { N: "1" },
  id: { S: listId },
  name: { S: "Monthly" },
  createdAt: { S: requestedAt },
  kind: { S: "topic" },
  category: { S: "marketing" },
  ...facts,
});

const list = listItem();

const productList = listItem({ category: { S: "product" } });

/** A segment of the topic `otherListId`, whose opt-outs it shares (ADR-0048). */
const segmentList = listItem({ kind: { S: "segment" }, topicId: { S: otherListId } });

const leftAllMarketing = { leftAllMarketing: { BOOL: true } };

describe("subscriptionState", () => {
  it.effect.each([
    ["nothing recorded", [list], "NotSubscribed"],
    ["a contact who is not a member", [list, reservation], "NotSubscribed"],
    ["a member", [list, reservation, membership], "Subscribed"],
    [
      "a member who left the list",
      [list, addressItem({ optOuts: { SS: [listId] } }), reservation, membership],
      "OptedOut",
    ],
    [
      "an address that left the list without a contact",
      [list, addressItem({ optOuts: { SS: [listId] } })],
      "OptedOut",
    ],
    // ADR-0045: leaving one list keeps the others.
    [
      "a member who left another list",
      [list, addressItem({ optOuts: { SS: [otherListId] } }), reservation, membership],
      "Subscribed",
    ],
    // ADR-0047: an opt-out from before ADR-0045 left every list.
    [
      "a member who left all lists",
      [
        productList,
        addressItem({ optOuts: { SS: [otherListId] }, leftAllLists: { BOOL: true } }),
        reservation,
        membership,
      ],
      "OptedOut",
    ],
    [
      "a member who left all lists and rejoined this one",
      [
        list,
        addressItem({
          optOuts: { SS: [otherListId] },
          leftAllLists: { BOOL: true },
          rejoined: { SS: [listId] },
        }),
        reservation,
        membership,
      ],
      "Subscribed",
    ],
    // ADR-0048: all marketing covers marketing topics alone, until a consent brings one back.
    [
      "a member of a marketing topic who left all marketing",
      [list, addressItem(leftAllMarketing), reservation, membership],
      "OptedOut",
    ],
    [
      "a member of a product topic who left all marketing",
      [productList, addressItem(leftAllMarketing), reservation, membership],
      "Subscribed",
    ],
    [
      "a member who left all marketing and rejoined this topic",
      [
        list,
        addressItem({ ...leftAllMarketing, rejoinedMarketing: { SS: [listId] } }),
        reservation,
        membership,
      ],
      "Subscribed",
    ],
    [
      "a member of a segment whose topic it left",
      [segmentList, addressItem({ optOuts: { SS: [otherListId] } }), reservation, membership],
      "OptedOut",
    ],
    [
      "a suppressed member",
      [list, addressItem(suppression), reservation, membership],
      "Undeliverable",
    ],
  ] as const)("answers %s", ([_label, items, expected]) =>
    Effect.gen(function* () {
      const table = holding(items);

      const standing = yield* operationsFor(table).subscriptionState(listId, email);

      expect(standing.list.id).toBe(listId);
      expect(standing.state._tag).toBe(expected);
      expect(table.getItemRequests.every((read) => read.ConsistentRead === true)).toBe(true);
    }),
  );

  it.effect("carries what the address left, for the rejoin to lift", () =>
    Effect.gen(function* () {
      const table = holding([
        list,
        addressItem({ optOuts: { SS: [listId] }, ...leftAllMarketing }),
      ]);

      const { state } = yield* operationsFor(table).subscriptionState(listId, email);

      expect(SubscriptionState.$is("OptedOut")(state) && state.left).toMatchObject({
        optOuts: [listId],
        leftAllLists: false,
        rejoined: [],
        leftAllMarketing: true,
        rejoinedMarketing: [],
      });
    }),
  );

  it.effect("answers ListNotFound for a list that is not there", () =>
    Effect.gen(function* () {
      expect(
        yield* Effect.flip(operationsFor(holding([])).subscriptionState(listId, email)),
      ).toStrictEqual(new Errors.ListNotFound());
    }),
  );
});

const newContactId = "0195f0a0-1111-4222-8333-44444444c0de";

const confirmedAt = "2026-09-25T10:30:00.000Z";

const confirmation: SubscriptionConfirmation = {
  email,
  listId,
  secretHash,
  contactId: newContactId,
  confirmedAt,
  confirmIp: "203.0.113.8",
};

const pendingDelete = {
  Delete: {
    Table: tableLogicalId,
    Key: { pk: { S: addressPk }, sk: { S: `PENDING#${listId}` } },
    ConditionExpression: "secretHash = :secretHash",
    ExpressionAttributeValues: { ":secretHash": { S: secretHash } },
  },
};

const consentPut = {
  Put: {
    Table: tableLogicalId,
    Item: {
      pk: { S: addressPk },
      sk: { S: `CONSENT#${listId}#${confirmedAt}` },
      v: { N: "1" },
      listId: { S: listId },
      source: { S: "Website footer" },
      wording: { S: "Send me the monthly newsletter." },
      ip: { S: "203.0.113.7" },
      requestedAt: { S: requestedAt },
      confirmedAt: { S: confirmedAt },
      confirmIp: { S: "203.0.113.8" },
    },
    ConditionExpression: "attribute_not_exists(pk)",
  },
};

const joins = (joinedId: string, addedAt = confirmedAt) =>
  [`LIST#${listId}|MEMBER#${joinedId}`, `CONTACT#${joinedId}|LISTOF#${listId}`].map((key) => {
    const [pk = "", sk = ""] = key.split("|");

    return {
      Update: {
        Table: tableLogicalId,
        Key: { pk: { S: pk }, sk: { S: sk } },
        UpdateExpression:
          "SET v = :v, listId = :listId, contactId = :contactId, addedAt = if_not_exists(addedAt, :addedAt)",
        ExpressionAttributeValues: {
          ":v": { N: "1" },
          ":listId": { S: listId },
          ":contactId": { S: joinedId },
          ":addedAt": { S: addedAt },
        },
      },
    };
  });

const confirming = (table: Table) => operationsFor(table).confirmSubscription(confirmation);

describe("confirmSubscription", () => {
  it.effect(
    "creates the contact, joins it, records the consent and consumes the link at once",
    () =>
      Effect.gen(function* () {
        const table = holding([pendingItem, list], [succeeded]);

        expect(yield* confirming(table)).toBe(listId);
        expect(table.transactionRequests.map((sent) => sent.TransactItems)).toStrictEqual([
          [
            pendingDelete,
            {
              Put: {
                Table: tableLogicalId,
                Item: {
                  pk: { S: `CONTACT#${newContactId}` },
                  sk: { S: "META" },
                  gsi1pk: { S: "contact" },
                  gsi1sk: { S: `${confirmedAt}#${newContactId}` },
                  v: { N: "1" },
                  id: { S: newContactId },
                  email: { S: email },
                  name: { S: "Sam" },
                  createdAt: { S: confirmedAt },
                  revision: { N: "1" },
                },
                ConditionExpression: "attribute_not_exists(pk)",
              },
            },
            {
              Put: {
                Table: tableLogicalId,
                Item: {
                  pk: { S: `EMAIL#${email}` },
                  sk: { S: "META" },
                  v: { N: "1" },
                  contactId: { S: newContactId },
                },
                ConditionExpression: "attribute_not_exists(pk)",
              },
            },
            ...joins(newContactId),
            consentPut,
          ],
        ]);
      }),
  );

  it.effect("joins the contact holding the address, and lifts this list's opt-out alone", () =>
    Effect.gen(function* () {
      const table = holding(
        [pendingItem, list, reservation, addressItem({ optOuts: { SS: [listId, otherListId] } })],
        [succeeded],
      );

      yield* confirming(table);

      expect(table.transactionRequests[0]?.TransactItems).toStrictEqual([
        pendingDelete,
        {
          ConditionCheck: {
            Table: tableLogicalId,
            Key: { pk: { S: `CONTACT#${contactId}` }, sk: { S: "META" } },
            ConditionExpression: "attribute_exists(pk)",
          },
        },
        {
          ConditionCheck: {
            Table: tableLogicalId,
            Key: { pk: { S: `EMAIL#${email}` }, sk: { S: "META" } },
            ConditionExpression: "contactId = :holder",
            ExpressionAttributeValues: { ":holder": { S: contactId } },
          },
        },
        ...joins(contactId),
        consentPut,
        {
          Update: {
            Table: tableLogicalId,
            Key: { pk: { S: addressPk }, sk: { S: "ADDRESS" } },
            UpdateExpression: "DELETE optOuts :topic",
            ExpressionAttributeValues: { ":topic": { SS: [listId] } },
          },
        },
      ]);
    }),
  );

  it.effect("records the list as rejoined for an address that left all lists", () =>
    Effect.gen(function* () {
      const table = holding(
        [
          pendingItem,
          list,
          reservation,
          addressItem({ optOuts: { SS: [otherListId] }, leftAllLists: { BOOL: true } }),
        ],
        [succeeded],
      );

      yield* confirming(table);

      expect(table.transactionRequests[0]?.TransactItems?.at(-1)).toStrictEqual({
        Update: {
          Table: tableLogicalId,
          Key: { pk: { S: addressPk }, sk: { S: "ADDRESS" } },
          UpdateExpression: "DELETE optOuts :topic ADD rejoined :topic",
          ExpressionAttributeValues: { ":topic": { SS: [listId] } },
        },
      });
    }),
  );

  it.effect("records the topic as rejoined for an address that left all marketing", () =>
    Effect.gen(function* () {
      const table = holding(
        [pendingItem, list, reservation, addressItem(leftAllMarketing)],
        [succeeded],
      );

      yield* confirming(table);

      expect(table.transactionRequests[0]?.TransactItems?.at(-1)).toStrictEqual({
        Update: {
          Table: tableLogicalId,
          Key: { pk: { S: addressPk }, sk: { S: "ADDRESS" } },
          UpdateExpression: "DELETE optOuts :topic ADD rejoinedMarketing :topic",
          ExpressionAttributeValues: { ":topic": { SS: [listId] } },
        },
      });
    }),
  );

  // ADR-0048: a segment is the operator's selection, so its sign-up never lifts its topic's opt-out.
  it.effect("refuses an address opted out of a segment's topic, writing nothing", () =>
    Effect.gen(function* () {
      const table = holding([
        pendingItem,
        segmentList,
        reservation,
        addressItem({ optOuts: { SS: [otherListId] } }),
      ]);

      expect(yield* Effect.flip(confirming(table))).toStrictEqual(
        new Errors.AddressOptedOut({ email }),
      );
      expect(table.transactionRequests).toHaveLength(0);
    }),
  );

  it.effect.each([
    ["a link never issued or already used", [list]],
    ["a link with another secret", [{ ...pendingItem, secretHash: { S: "0".repeat(64) } }, list]],
    // Expired at 10:30 exactly: TTL has not yet deleted it.
    ["an expired link", [{ ...pendingItem, ttl: { N: "1790332200" } }, list]],
  ] as const)("refuses %s as ConfirmationNotFound, writing nothing", ([_label, items]) =>
    Effect.gen(function* () {
      const table = holding(items);

      expect(yield* Effect.flip(confirming(table))).toStrictEqual(
        new Errors.ConfirmationNotFound(),
      );
      expect(table.transactionRequests).toHaveLength(0);
    }),
  );

  it.effect("answers ListNotFound for a list deleted since the sign-up", () =>
    Effect.gen(function* () {
      expect(yield* Effect.flip(confirming(holding([pendingItem])))).toStrictEqual(
        new Errors.ListNotFound(),
      );
    }),
  );

  it.effect("does not retry a link another request used first", () =>
    Effect.gen(function* () {
      const table = holding([pendingItem, list], [cancelled("ConditionalCheckFailed", "None")]);

      expect(yield* Effect.flip(confirming(table))).toStrictEqual(
        new Errors.ConfirmationNotFound(),
      );
      expect(table.transactionRequests).toHaveLength(1);
    }),
  );

  it.effect("retries a lost race for the address from fresh reads", () =>
    Effect.gen(function* () {
      const table = holding(
        [pendingItem, list],
        [cancelled("None", "None", "ConditionalCheckFailed"), Effect.succeed({})],
      );

      expect(yield* confirming(table)).toBe(listId);
      expect(table.transactionRequests).toHaveLength(2);
    }),
  );
});

const subscribedAt = "2026-09-25T10:00:00.000Z";

const topic: Schemas.ContactList = {
  id: listId,
  name: "Monthly",
  createdAt: requestedAt,
  kind: "topic",
  category: "marketing",
};

/** What an address left, as the sign-up's state read reports it. */
const left = (facts: Partial<OptOutState> = {}): OptOutState => ({
  optOuts: [listId],
  leftAllLists: false,
  rejoined: [],
  leftAllMarketing: false,
  rejoinedMarketing: [],
  ...facts,
});

const subscription: DirectSubscription = {
  email,
  list: topic,
  name: "Sam",
  attributes: { page_path: "/waitlist" },
  consent: {
    basis: "consent",
    source: "Website footer",
    wording: "Send me the monthly newsletter.",
  },
  ip: "203.0.113.7",
  contactId: newContactId,
  subscribedAt,
  rejoin: undefined,
};

const directConsentPut = {
  Put: {
    Table: tableLogicalId,
    Item: {
      pk: { S: addressPk },
      sk: { S: `CONSENT#${listId}#${subscribedAt}` },
      v: { N: "1" },
      listId: { S: listId },
      source: { S: "Website footer" },
      wording: { S: "Send me the monthly newsletter." },
      ip: { S: "203.0.113.7" },
      subscribedAt: { S: subscribedAt },
    },
    ConditionExpression: "attribute_not_exists(pk)",
  },
};

const subscribing = (table: Table, request = subscription) =>
  operationsFor(table).subscribeDirectly(request);

/** The writes that join the contact holding the address, before its consent record. */
const heldJoin = [
  {
    ConditionCheck: {
      Table: tableLogicalId,
      Key: { pk: { S: `CONTACT#${contactId}` }, sk: { S: "META" } },
      ConditionExpression: "attribute_exists(pk)",
    },
  },
  {
    ConditionCheck: {
      Table: tableLogicalId,
      Key: { pk: { S: `EMAIL#${email}` }, sk: { S: "META" } },
      ConditionExpression: "contactId = :holder",
      ExpressionAttributeValues: { ":holder": { S: contactId } },
    },
  },
  ...joins(contactId, subscribedAt),
];

describe("subscribeDirectly", () => {
  it.effect("creates the contact with its attributes, joins it and records the consent", () =>
    Effect.gen(function* () {
      const table = holding([list], [succeeded]);

      yield* subscribing(table);

      expect(table.transactionRequests.map((sent) => sent.TransactItems)).toStrictEqual([
        [
          {
            Put: {
              Table: tableLogicalId,
              Item: {
                pk: { S: `CONTACT#${newContactId}` },
                sk: { S: "META" },
                gsi1pk: { S: "contact" },
                gsi1sk: { S: `${subscribedAt}#${newContactId}` },
                v: { N: "1" },
                id: { S: newContactId },
                email: { S: email },
                name: { S: "Sam" },
                attributes: { M: { page_path: { S: "/waitlist" } } },
                createdAt: { S: subscribedAt },
                revision: { N: "1" },
              },
              ConditionExpression: "attribute_not_exists(pk)",
            },
          },
          {
            Put: {
              Table: tableLogicalId,
              Item: {
                pk: { S: `EMAIL#${email}` },
                sk: { S: "META" },
                v: { N: "1" },
                contactId: { S: newContactId },
              },
              ConditionExpression: "attribute_not_exists(pk)",
            },
          },
          ...joins(newContactId, subscribedAt),
          directConsentPut,
        ],
      ]);
    }),
  );

  it.effect("joins the contact holding the address, and never touches its opt-outs", () =>
    Effect.gen(function* () {
      const table = holding(
        [list, reservation, addressItem({ optOuts: { SS: [otherListId] } })],
        [succeeded],
      );

      yield* subscribing(table);

      expect(table.transactionRequests[0]?.TransactItems).toStrictEqual([
        ...heldJoin,
        directConsentPut,
      ]);
    }),
  );

  it.effect(
    "lifts the list's opt-out in the same transaction when it brings the address back",
    () =>
      Effect.gen(function* () {
        const table = holding([list, reservation], [succeeded]);

        yield* subscribing(table, { ...subscription, rejoin: left() });

        expect(table.transactionRequests[0]?.TransactItems).toStrictEqual([
          ...heldJoin,
          directConsentPut,
          {
            Update: {
              Table: tableLogicalId,
              Key: { pk: { S: addressPk }, sk: { S: "ADDRESS" } },
              UpdateExpression: "DELETE optOuts :topic",
              ExpressionAttributeValues: { ":topic": { SS: [listId] } },
            },
          },
        ]);
      }),
  );

  it.effect("records the list as rejoined when the address left all lists", () =>
    Effect.gen(function* () {
      const table = holding([list, reservation], [succeeded]);

      yield* subscribing(table, {
        ...subscription,
        rejoin: left({ optOuts: [], leftAllLists: true }),
      });

      expect(table.transactionRequests[0]?.TransactItems?.at(-1)).toStrictEqual({
        Update: {
          Table: tableLogicalId,
          Key: { pk: { S: addressPk }, sk: { S: "ADDRESS" } },
          UpdateExpression: "DELETE optOuts :topic ADD rejoined :topic",
          ExpressionAttributeValues: { ":topic": { SS: [listId] } },
        },
      });
    }),
  );

  it.effect.each([
    [
      "an existing customer's basis",
      { basis: "existingCustomer", source: "Checkout", wording: "Updates; object any time." },
      {
        basis: { S: "existingCustomer" },
        source: { S: "Checkout" },
        wording: { S: "Updates; object any time." },
      },
    ],
    [
      "an account holder's basis, with no wording",
      { basis: "accountHolder", source: "Account sign-up" },
      { basis: { S: "accountHolder" }, source: { S: "Account sign-up" } },
    ],
  ] as const)("records %s, with no IP when none was seen", ([_label, consent, recorded]) =>
    Effect.gen(function* () {
      const table = holding([list, reservation], [succeeded]);
      const { ip: _ip, ...withoutIp } = subscription;

      yield* subscribing(table, { ...withoutIp, consent });

      expect(table.transactionRequests[0]?.TransactItems).toStrictEqual([
        ...heldJoin,
        {
          Put: {
            ...directConsentPut.Put,
            Item: {
              pk: { S: addressPk },
              sk: { S: `CONSENT#${listId}#${subscribedAt}` },
              v: { N: "1" },
              ...recorded,
              listId: { S: listId },
              subscribedAt: { S: subscribedAt },
            },
          },
        },
      ]);
    }),
  );

  it.effect("records the topic as rejoined when the address left all marketing", () =>
    Effect.gen(function* () {
      const table = holding([reservation], [succeeded]);

      yield* subscribing(table, {
        ...subscription,
        rejoin: left({ optOuts: [], leftAllLists: true, leftAllMarketing: true }),
      });

      expect(table.transactionRequests[0]?.TransactItems?.at(-1)).toStrictEqual({
        Update: {
          Table: tableLogicalId,
          Key: { pk: { S: addressPk }, sk: { S: "ADDRESS" } },
          UpdateExpression: "DELETE optOuts :topic ADD rejoined :topic, rejoinedMarketing :topic",
          ExpressionAttributeValues: { ":topic": { SS: [listId] } },
        },
      });
    }),
  );

  // ADR-0048: a product topic is not marketing, so leaving all marketing left nothing to lift.
  it.effect("lifts no marketing opt-out for a product topic", () =>
    Effect.gen(function* () {
      const table = holding([reservation], [succeeded]);

      yield* subscribing(table, {
        ...subscription,
        list: { ...topic, category: "product" },
        rejoin: left({ leftAllMarketing: true }),
      });

      expect(table.transactionRequests[0]?.TransactItems?.at(-1)).toMatchObject({
        Update: { UpdateExpression: "DELETE optOuts :topic" },
      });
    }),
  );

  it.effect("never replaces the consent of a sign-up in the same millisecond", () =>
    Effect.gen(function* () {
      const lost = cancelled("None", "None", "None", "None", "ConditionalCheckFailed");
      const table = holding([list], [lost, lost, lost]);

      expect(yield* Effect.flip(subscribing(table))).toStrictEqual(new Errors.ContactChanged());
      expect(table.transactionRequests).toHaveLength(3);
    }),
  );
});
