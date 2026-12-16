import * as Errors from "@emailer/api/Errors";
import * as Schemas from "@emailer/api/Schemas";
import { Effect } from "effect";
import { describe, expect, it } from "@effect/vitest";

import { tableLogicalId } from "./Items.ts";
import { membershipOperations } from "./Membership.ts";
import {
  cancelled,
  contactId,
  createdAt,
  listId,
  primitivesFor,
  scriptedTable,
  succeeded,
} from "./Testing.ts";

import type { Table } from "./Testing.ts";

import type { ScriptedReplies } from "./Testing.ts";

const operationsFor = (table: Table) => membershipOperations(primitivesFor(table));

/** A membership row as a query returns it: either direction stores the same record. */
const memberRow = (list: string, member: string) => ({
  v: { N: "1" },
  listId: { S: list },
  contactId: { S: member },
  addedAt: { S: createdAt },
});

/** Joining a list: an upsert that keeps the time the contact first joined. */
const join = (key: Record<string, { readonly S: string }>) => ({
  Update: {
    Table: tableLogicalId,
    Key: key,
    UpdateExpression:
      "SET v = :v, listId = :listId, contactId = :contactId, addedAt = if_not_exists(addedAt, :addedAt)",
    ExpressionAttributeValues: {
      ":v": { N: "1" },
      ":listId": { S: listId },
      ":contactId": { S: contactId },
      ":addedAt": { S: createdAt },
    },
  },
});

describe("addMember", () => {
  const addMember = (replies: ScriptedReplies) => {
    const table = scriptedTable(replies);

    return {
      table,
      run: operationsFor(table).addMember(listId, contactId, createdAt),
    };
  };

  it.effect("checks both parents and writes both membership directions", () =>
    Effect.gen(function* () {
      const { table, run } = addMember({ transactWriteItems: [succeeded] });

      yield* run;

      const request = table.transactionRequests[0];

      expect(request?.ClientRequestToken).toBe("token-1");
      expect(request?.TransactItems).toStrictEqual([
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
            Key: { pk: { S: `LIST#${listId}` }, sk: { S: "META" } },
            ConditionExpression: "attribute_exists(pk)",
          },
        },
        join({ pk: { S: `LIST#${listId}` }, sk: { S: `MEMBER#${contactId}` } }),
        join({ pk: { S: `CONTACT#${contactId}` }, sk: { S: `LISTOF#${listId}` } }),
      ]);
    }),
  );

  it.effect("answers NotFound for a missing contact", () =>
    Effect.gen(function* () {
      const { run } = addMember({
        transactWriteItems: [cancelled("ConditionalCheckFailed", "None", "None", "None")],
      });

      expect(yield* Effect.flip(run)).toStrictEqual(new Errors.ContactNotFound());
    }),
  );

  it.effect("answers NotFound for a missing list", () =>
    Effect.gen(function* () {
      const { run } = addMember({
        transactWriteItems: [cancelled("None", "ConditionalCheckFailed", "None", "None")],
      });

      expect(yield* Effect.flip(run)).toStrictEqual(new Errors.ListNotFound());
    }),
  );

  it.effect("does not turn an unrecognized cancellation reason into a business answer", () =>
    Effect.gen(function* () {
      const { run } = addMember({
        transactWriteItems: [cancelled("None", "None", "None", "ValidationError")],
      });

      expect(yield* Effect.flip(run)).toBeInstanceOf(Errors.StorageUnavailable);
    }),
  );
});

describe("removeMember", () => {
  const removeMember = (replies: ScriptedReplies) => {
    const table = scriptedTable(replies);

    return {
      table,
      run: operationsFor(table).removeMember(listId, contactId),
    };
  };

  it.effect("removes both directions and checks the list in one transaction", () =>
    Effect.gen(function* () {
      const { table, run } = removeMember({ transactWriteItems: [succeeded] });

      expect(yield* run).toBeUndefined();

      const request = table.transactionRequests[0];

      expect(request?.ClientRequestToken).toBe("token-1");
      expect(request?.TransactItems).toStrictEqual([
        {
          Delete: {
            Table: tableLogicalId,
            Key: { pk: { S: `LIST#${listId}` }, sk: { S: `MEMBER#${contactId}` } },
          },
        },
        {
          Delete: {
            Table: tableLogicalId,
            Key: { pk: { S: `CONTACT#${contactId}` }, sk: { S: `LISTOF#${listId}` } },
          },
        },
        {
          ConditionCheck: {
            Table: tableLogicalId,
            Key: { pk: { S: `LIST#${listId}` }, sk: { S: "META" } },
            ConditionExpression: "attribute_exists(pk)",
          },
        },
      ]);
    }),
  );

  it.effect("answers NotFound for a missing list", () =>
    Effect.gen(function* () {
      const { run } = removeMember({
        transactWriteItems: [cancelled("None", "None", "ConditionalCheckFailed")],
      });

      expect(yield* Effect.flip(run)).toStrictEqual(new Errors.ListNotFound());
    }),
  );
});

describe("listMembers", () => {
  const physicalName = "emailer-test-EmailerData-9f3c";

  const otherContactId = "0195f0a0-1111-4222-8333-44444444c002";

  const listItem = { pk: { S: `LIST#${listId}` }, sk: { S: "META" } };

  const contactItem = (id: string) => ({
    pk: { S: `CONTACT#${id}` },
    sk: { S: "META" },
    v: { N: "1" },
    id: { S: id },
    email: { S: `${id}@example.com` },
    createdAt: { S: createdAt },
  });

  it.effect("answers NotFound for a list that is not there, which is not an empty list", () =>
    Effect.gen(function* () {
      const table = scriptedTable({ getItem: [succeeded] });

      expect(
        yield* Effect.flip(operationsFor(table).listMembers(listId, 25, undefined)),
      ).toStrictEqual(new Errors.ListNotFound());
      expect(table.queryRequests).toStrictEqual([]);
    }),
  );

  it.effect("answers an empty page for a list with no members, with no nextCursor key at all", () =>
    Effect.gen(function* () {
      const table = scriptedTable({
        getItem: [Effect.succeed({ Item: listItem })],
        query: [succeeded],
      });

      const page = yield* operationsFor(table).listMembers(listId, 25, undefined);

      // Absent rather than `undefined`, which the API would encode as `null`.
      expect(page).toStrictEqual({ items: [] });
    }),
  );

  it.effect(
    "reads members from the base table and hydrates them into whole contacts in query order",
    () =>
      Effect.gen(function* () {
        const table = scriptedTable({
          getItem: [Effect.succeed({ Item: listItem })],
          query: [
            Effect.succeed({
              Items: [memberRow(listId, contactId), memberRow(listId, otherContactId)],
            }),
          ],
          batchGetItem: [
            Effect.succeed({
              Responses: { [physicalName]: [contactItem(otherContactId), contactItem(contactId)] },
            }),
          ],
        });

        const page = yield* operationsFor(table).listMembers(listId, 25, undefined);

        expect(table.queryRequests[0]?.ConsistentRead).toBe(true);
        expect(table.queryRequests[0]?.Limit).toBe(25);
        expect(page.items.map((contact) => contact.id)).toStrictEqual([contactId, otherContactId]);
      }),
  );

  it.effect("derives the next cursor from the continuation key, as the contact identifier", () =>
    Effect.gen(function* () {
      const table = scriptedTable({
        getItem: [Effect.succeed({ Item: listItem })],
        query: [
          Effect.succeed({
            Items: [],
            LastEvaluatedKey: {
              pk: { S: `LIST#${listId}` },
              sk: { S: `MEMBER#${contactId}` },
            },
          }),
        ],
      });

      const page = yield* operationsFor(table).listMembers(listId, 25, undefined);

      expect(page.items).toStrictEqual([]);
      expect(page.nextCursor).toBe(contactId);
    }),
  );

  it.effect("resumes from the member key the cursor names", () =>
    Effect.gen(function* () {
      const table = scriptedTable({
        getItem: [Effect.succeed({ Item: listItem })],
        query: [succeeded],
      });

      yield* operationsFor(table).listMembers(listId, 25, contactId);

      expect(table.queryRequests[0]?.ExclusiveStartKey).toStrictEqual({
        pk: { S: `LIST#${listId}` },
        sk: { S: `MEMBER#${contactId}` },
      });
    }),
  );

  it.effect("drops a member whose contact has since gone rather than failing the page", () =>
    Effect.gen(function* () {
      const table = scriptedTable({
        getItem: [Effect.succeed({ Item: listItem })],
        query: [
          Effect.succeed({
            Items: [memberRow(listId, contactId), memberRow(listId, otherContactId)],
          }),
        ],
        batchGetItem: [Effect.succeed({ Responses: { [physicalName]: [contactItem(contactId)] } })],
      });

      const page = yield* operationsFor(table).listMembers(listId, 25, undefined);

      expect(page.items.map((contact) => contact.id)).toStrictEqual([contactId]);
    }),
  );
});

describe("memberships", () => {
  const otherListId = "0195f0a0-1111-4222-8333-44444444a2b1";

  const strangerId = "0195f0a0-1111-4222-8333-44444444c002";

  const otherContactId = "0195f0a0-1111-4222-8333-44444444c003";

  const between = (list: string) => ({
    KeyConditionExpression: "pk = :pk AND sk BETWEEN :first AND :last",
    ExpressionAttributeValues: {
      ":pk": { S: `LIST#${list}` },
      ":first": { S: `MEMBER#${contactId}` },
      ":last": { S: `MEMBER#${otherContactId}` },
    },
    ConsistentRead: true,
  });

  it.effect(
    "asks each list for its members between the lowest and the highest contact, keeping only the contacts asked about",
    () =>
      Effect.gen(function* () {
        const table = scriptedTable({
          query: [
            Effect.succeed({
              Items: [memberRow(listId, contactId), memberRow(listId, strangerId)],
            }),
            Effect.succeed({
              Items: [memberRow(otherListId, contactId), memberRow(otherListId, otherContactId)],
            }),
          ],
        });

        const lists = yield* operationsFor(table).memberships(
          [otherContactId, contactId],
          [listId, otherListId],
        );

        expect(lists).toStrictEqual(
          new Map([
            [contactId, [listId, otherListId]],
            [otherContactId, [otherListId]],
          ]),
        );
        expect(table.queryRequests).toStrictEqual([between(listId), between(otherListId)]);
      }),
  );

  it.effect("reads a list's range to its end, page after page", () =>
    Effect.gen(function* () {
      const lastKey = { pk: { S: `LIST#${listId}` }, sk: { S: `MEMBER#${contactId}` } };

      const table = scriptedTable({
        query: [
          Effect.succeed({ Items: [memberRow(listId, contactId)], LastEvaluatedKey: lastKey }),
          Effect.succeed({ Items: [memberRow(listId, otherContactId)] }),
        ],
      });

      const lists = yield* operationsFor(table).memberships([contactId, otherContactId], [listId]);

      expect(lists).toStrictEqual(
        new Map([
          [contactId, [listId]],
          [otherContactId, [listId]],
        ]),
      );
      expect(table.queryRequests[1]?.ExclusiveStartKey).toStrictEqual(lastKey);
    }),
  );

  it.effect("answers no lists, and reads nothing, for no contacts", () =>
    Effect.gen(function* () {
      const table = scriptedTable({});

      expect(yield* operationsFor(table).memberships([], [listId])).toStrictEqual(new Map());
      expect(table.queryRequests).toStrictEqual([]);
    }),
  );
});

describe("deleteContact", () => {
  const email = "sam@example.com";

  const contactMeta = {
    pk: { S: `CONTACT#${contactId}` },
    sk: { S: "META" },
    v: { N: "1" },
    id: { S: contactId },
    email: { S: email },
    createdAt: { S: createdAt },
  };

  const reverseItem = (list: string) => ({
    pk: { S: `CONTACT#${contactId}` },
    sk: { S: `LISTOF#${list}` },
    ...memberRow(list, contactId),
  });

  const found: ScriptedReplies = { getItem: [Effect.succeed({ Item: contactMeta })] };

  it.effect("answers NotFound for a contact that is not there without writing anything", () =>
    Effect.gen(function* () {
      const table = scriptedTable({ getItem: [succeeded] });

      expect(yield* Effect.flip(operationsFor(table).deleteContact(contactId))).toStrictEqual(
        new Errors.ContactNotFound(),
      );
      expect(table.transactionRequests).toStrictEqual([]);
    }),
  );

  it.effect(
    "removes each membership in its own unconditioned transaction and deletes META last",
    () =>
      Effect.gen(function* () {
        const table = scriptedTable({
          ...found,
          query: [Effect.succeed({ Items: [reverseItem(listId)] })],
          transactWriteItems: [succeeded, succeeded],
        });

        expect(yield* operationsFor(table).deleteContact(contactId)).toBeUndefined();

        expect(table.transactionRequests).toHaveLength(2);
        expect(table.transactionRequests[0]?.TransactItems).toStrictEqual([
          {
            Delete: {
              Table: tableLogicalId,
              Key: { pk: { S: `LIST#${listId}` }, sk: { S: `MEMBER#${contactId}` } },
            },
          },
          {
            Delete: {
              Table: tableLogicalId,
              Key: { pk: { S: `CONTACT#${contactId}` }, sk: { S: `LISTOF#${listId}` } },
            },
          },
        ]);

        const last = table.transactionRequests[1]?.TransactItems ?? [];

        expect(last[0]?.Delete?.Key).toStrictEqual({
          pk: { S: `CONTACT#${contactId}` },
          sk: { S: "META" },
        });
        expect(last[1]?.Delete?.Key).toStrictEqual({
          pk: { S: `EMAIL#${email}` },
          sk: { S: "META" },
        });
      }),
  );

  it.effect(
    "conditions the final delete on the address it read, so no reservation is stranded",
    () =>
      Effect.gen(function* () {
        // No memberships to drain, then the final delete.
        const table = scriptedTable({
          ...found,
          query: [succeeded],
          transactWriteItems: [succeeded],
        });

        yield* operationsFor(table).deleteContact(contactId);

        const final = table.transactionRequests[0]?.TransactItems[0]?.Delete;

        expect(final?.ConditionExpression).toBe("attribute_exists(pk) AND #email = :email");
        expect(final?.ExpressionAttributeValues?.[":email"]).toStrictEqual({ S: email });
      }),
  );

  it.effect("retries a lost final condition from a fresh read, which finds the contact gone", () =>
    Effect.gen(function* () {
      // The fresh read after the lost condition finds the contact gone.
      const table = scriptedTable({
        getItem: [Effect.succeed({ Item: contactMeta }), succeeded],
        query: [succeeded],
        transactWriteItems: [cancelled("ConditionalCheckFailed", "None")],
      });

      const failure = yield* Effect.flip(operationsFor(table).deleteContact(contactId));

      expect(failure).toStrictEqual(new Errors.ContactNotFound());
      expect(table.getItemRequests).toHaveLength(2);
    }),
  );

  it.effect("answers ContactChanged when the contact keeps changing under the delete", () =>
    Effect.gen(function* () {
      const read = Effect.succeed({ Item: contactMeta });
      const lost = cancelled("ConditionalCheckFailed", "None");

      const table = scriptedTable({
        getItem: [read, read, read],
        query: [succeeded, succeeded, succeeded],
        transactWriteItems: [lost, lost, lost],
      });

      const failure = yield* Effect.flip(operationsFor(table).deleteContact(contactId));

      expect(failure).toStrictEqual(new Errors.ContactChanged());
    }),
  );

  it.effect("follows the continuation key so a contact in many lists is fully drained", () =>
    Effect.gen(function* () {
      const otherListId = "0195f0a0-1111-4222-8333-4444444410af";

      const table = scriptedTable({
        ...found,
        query: [
          Effect.succeed({
            Items: [reverseItem(listId)],
            LastEvaluatedKey: reverseItem(listId),
          }),
          Effect.succeed({ Items: [reverseItem(otherListId)] }),
        ],
        transactWriteItems: [succeeded, succeeded, succeeded],
      });

      yield* operationsFor(table).deleteContact(contactId);

      expect(table.queryRequests).toHaveLength(2);
      expect(table.queryRequests[0]?.Limit).toBe(40);
      expect(table.transactionRequests).toHaveLength(3);
    }),
  );
});

describe("deleteList", () => {
  const listMeta = { pk: { S: `LIST#${listId}` }, sk: { S: "META" } };

  const found: ScriptedReplies = { getItem: [Effect.succeed({ Item: listMeta })] };

  const memberItems = (count: number) =>
    Array.from({ length: count }, (_, index) =>
      memberRow(listId, `0195f0a0-1111-4222-8333-4444444${String(index).padStart(5, "0")}`),
    );

  it.effect("answers NotFound for a list that is not there without writing anything", () =>
    Effect.gen(function* () {
      const table = scriptedTable({ getItem: [succeeded] });

      expect(yield* Effect.flip(operationsFor(table).deleteList(listId))).toStrictEqual(
        new Errors.ListNotFound(),
      );
      expect(table.transactionRequests).toStrictEqual([]);
    }),
  );

  it.effect("deletes an empty list in one transaction carrying only its META", () =>
    Effect.gen(function* () {
      const table = scriptedTable({
        ...found,
        query: [succeeded],
        transactWriteItems: [succeeded],
      });

      expect(yield* operationsFor(table).deleteList(listId)).toBeUndefined();
      expect(table.transactionRequests[0]?.TransactItems).toStrictEqual([
        { Delete: { Table: tableLogicalId, Key: listMeta } },
      ]);
    }),
  );

  it.effect("pages at a bound that keeps every transaction inside the action limit", () =>
    Effect.gen(function* () {
      const table = scriptedTable({
        ...found,
        query: [
          Effect.succeed({
            Items: memberItems(40),
            LastEvaluatedKey: { pk: { S: `LIST#${listId}` }, sk: { S: "MEMBER#x" } },
          }),
          Effect.succeed({ Items: memberItems(3) }),
        ],
        transactWriteItems: [succeeded, succeeded, succeeded],
      });

      expect(yield* operationsFor(table).deleteList(listId)).toBeUndefined();

      expect(table.queryRequests[0]?.Limit).toBe(40);
      expect(
        table.transactionRequests.map((request) => request.TransactItems.length),
      ).toStrictEqual([80, 6, 1]);

      // Each member goes in both directions.
      const firstMember = "0195f0a0-1111-4222-8333-444444400000";

      expect(table.transactionRequests[0]?.TransactItems.slice(0, 2)).toStrictEqual([
        {
          Delete: {
            Table: tableLogicalId,
            Key: { pk: { S: `LIST#${listId}` }, sk: { S: `MEMBER#${firstMember}` } },
          },
        },
        {
          Delete: {
            Table: tableLogicalId,
            Key: { pk: { S: `CONTACT#${firstMember}` }, sk: { S: `LISTOF#${listId}` } },
          },
        },
      ]);
    }),
  );

  it.effect("deletes META last and alone, and sends nothing for a page with no members", () =>
    Effect.gen(function* () {
      // A page that ends exactly on the limit still carries a continuation key; the page after
      // it is empty, and an empty transaction would be refused on every repeat.
      const table = scriptedTable({
        ...found,
        query: [
          Effect.succeed({
            Items: memberItems(40),
            LastEvaluatedKey: { pk: { S: `LIST#${listId}` }, sk: { S: "MEMBER#x" } },
          }),
          Effect.succeed({ Items: [] }),
        ],
        transactWriteItems: [succeeded, succeeded],
      });

      expect(yield* operationsFor(table).deleteList(listId)).toBeUndefined();

      expect(table.queryRequests).toHaveLength(2);
      expect(table.transactionRequests).toHaveLength(2);
      expect(table.transactionRequests[0]?.TransactItems).toHaveLength(80);
      expect(table.transactionRequests[1]?.TransactItems).toStrictEqual([
        { Delete: { Table: tableLogicalId, Key: listMeta } },
      ]);
    }),
  );
});

describe("importContacts", () => {
  const physicalName = "emailer-test-EmailerData-9f3c";

  const otherContactId = "0195f0a0-1111-4222-8333-44444444c002";

  const candidate = (id: string, email: string) => ({ id, email, createdAt });

  const reservationFor = (email: string, holder: string) => ({
    pk: { S: `EMAIL#${email}` },
    sk: { S: "META" },
    v: { N: "1" },
    contactId: { S: holder },
  });

  const listKey = { pk: { S: `LIST#${listId}` }, sk: { S: "META" } };

  const listFound = Effect.succeed({ Item: listKey });

  /** The list is there for the first read and for the one a raced import retries with. */
  const importInto = (
    replies: ScriptedReplies,
    candidates: ReadonlyArray<Schemas.Contact>,
    consent?: Schemas.LegalBasis,
  ) => {
    const table = scriptedTable({ getItem: [listFound, listFound], ...replies });

    return {
      table,
      run: operationsFor(table).importContacts(listId, candidates, createdAt, consent),
    };
  };

  const evidence: Schemas.LegalBasis = {
    basis: "existingCustomer",
    source: "Customer import",
    wording: "Customers get product updates and may object at any time.",
  };

  it.effect("creates a contact, reserves its address and joins it, in one transaction", () =>
    Effect.gen(function* () {
      const { table, run } = importInto(
        { batchGetItem: [succeeded], transactWriteItems: [succeeded] },
        [candidate(contactId, "sam@example.com")],
      );

      expect(yield* run).toStrictEqual({
        contacts: [{ email: "sam@example.com", contactId, member: true }],
      });

      // The list is read, strongly consistent, and never locked by the transaction: its META shares
      // the partition every member write lands on.
      expect(table.getItemRequests).toStrictEqual([{ Key: listKey, ConsistentRead: true }]);

      const items = table.transactionRequests[0]?.TransactItems ?? [];

      expect(items).toHaveLength(4);
      expect(items[0]?.Put?.Item?.["pk"]).toStrictEqual({ S: `CONTACT#${contactId}` });
      expect(items[1]?.Put?.Item?.["pk"]).toStrictEqual({ S: "EMAIL#sam@example.com" });
      expect(items[2]?.Update?.Key).toStrictEqual({
        pk: { S: `LIST#${listId}` },
        sk: { S: `MEMBER#${contactId}` },
      });
      expect(items[3]?.Update?.Key).toStrictEqual({
        pk: { S: `CONTACT#${contactId}` },
        sk: { S: `LISTOF#${listId}` },
      });
    }),
  );

  it.effect("guards an existing contact with a condition check instead of rewriting it", () =>
    Effect.gen(function* () {
      const { table, run } = importInto(
        {
          batchGetItem: [
            Effect.succeed({
              Responses: {
                [physicalName]: [reservationFor("sam@example.com", otherContactId)],
              },
            }),
          ],
          transactWriteItems: [succeeded],
        },
        [candidate(contactId, "sam@example.com")],
      );

      expect(yield* run).toStrictEqual({
        contacts: [{ email: "sam@example.com", contactId: otherContactId, member: true }],
      });

      const items = table.transactionRequests[0]?.TransactItems ?? [];

      expect(items).toHaveLength(4);
      expect(items[0]?.ConditionCheck).toStrictEqual({
        Table: tableLogicalId,
        Key: { pk: { S: `CONTACT#${otherContactId}` }, sk: { S: "META" } },
        ConditionExpression: "attribute_exists(pk)",
      });
      // The contact existing is not enough: it must still be the address's holder, or this
      // import would add it to the list under an address it has since moved off.
      expect(items[1]?.ConditionCheck).toStrictEqual({
        Table: tableLogicalId,
        Key: { pk: { S: "EMAIL#sam@example.com" }, sk: { S: "META" } },
        ConditionExpression: "contactId = :holder",
        ExpressionAttributeValues: { ":holder": { S: otherContactId } },
      });
      expect(items.some((item) => item.Put !== undefined)).toBe(false);
    }),
  );

  it.effect(
    "gives an existing contact the name the import brings and merges its attributes, at its next revision",
    () =>
      Effect.gen(function* () {
        const stored = {
          pk: { S: `CONTACT#${otherContactId}` },
          sk: { S: "META" },
          gsi1pk: { S: "contact" },
          gsi1sk: { S: `${createdAt}#${otherContactId}` },
          v: { N: "1" },
          id: { S: otherContactId },
          email: { S: "sam@example.com" },
          name: { S: "Sam" },
          attributes: { M: { plan: { S: "pro" } } },
          createdAt: { S: createdAt },
          revision: { N: "3" },
        };

        const { table, run } = importInto(
          {
            batchGetItem: [
              Effect.succeed({
                Responses: {
                  [physicalName]: [reservationFor("sam@example.com", otherContactId)],
                },
              }),
              Effect.succeed({ Responses: { [physicalName]: [stored] } }),
            ],
            transactWriteItems: [succeeded],
          },
          [
            {
              ...candidate(contactId, "sam@example.com"),
              name: "Samantha",
              attributes: { city: "Berlin" },
            },
          ],
        );

        expect(yield* run).toStrictEqual({
          contacts: [{ email: "sam@example.com", contactId: otherContactId, member: true }],
        });
        expect(table.transactionRequests[0]?.TransactItems[0]).toStrictEqual({
          Put: {
            Table: tableLogicalId,
            Item: {
              ...stored,
              name: { S: "Samantha" },
              attributes: { M: { plan: { S: "pro" }, city: { S: "Berlin" } } },
              revision: { N: "4" },
            },
            ConditionExpression: "revision = :revision",
            ExpressionAttributeValues: { ":revision": { N: "3" } },
          },
        });
      }),
  );

  it.effect("stays inside the transaction action limit at a full batch with evidence", () =>
    Effect.gen(function* () {
      const candidates = Array.from({ length: Schemas.maxBatchEntries }, (_, index) =>
        candidate(
          `0195f0a0-1111-4222-8333-4444444${String(index).padStart(5, "0")}`,
          `contact${index}@example.com`,
        ),
      );

      const { table, run } = importInto(
        { batchGetItem: [succeeded], transactWriteItems: [succeeded] },
        candidates,
        evidence,
      );

      yield* run;

      const actions = table.transactionRequests[0]?.TransactItems ?? [];

      // DynamoDB refuses a transaction of more than 100 actions.
      expect(actions).toHaveLength(Schemas.maxBatchEntries * 5);
      expect(actions.length).toBeLessThanOrEqual(100);
    }),
  );

  it.effect("records the evidence of each new member, and none for one already on the list", () =>
    Effect.gen(function* () {
      const memberId = "0195f0a0-1111-4222-8333-44444444c003";

      const { table, run } = importInto(
        {
          batchGetItem: [
            Effect.succeed({
              Responses: {
                [physicalName]: [
                  reservationFor("held@example.com", otherContactId),
                  reservationFor("member@example.com", memberId),
                ],
              },
            }),
            Effect.succeed({ Responses: { [physicalName]: [memberRow(listId, memberId)] } }),
          ],
          transactWriteItems: [succeeded],
        },
        [
          candidate(contactId, "new@example.com"),
          candidate("0195f0a0-1111-4222-8333-44444444c004", "held@example.com"),
          candidate("0195f0a0-1111-4222-8333-44444444c005", "member@example.com"),
        ],
        evidence,
      );

      yield* run;

      // Only the contacts that already hold their address are looked up on the list.
      expect(table.batchGetItemRequests[1]?.RequestItems[tableLogicalId]?.Keys).toStrictEqual([
        { pk: { S: `LIST#${listId}` }, sk: { S: `MEMBER#${otherContactId}` } },
        { pk: { S: `LIST#${listId}` }, sk: { S: `MEMBER#${memberId}` } },
      ]);

      const records = (table.transactionRequests[0]?.TransactItems ?? []).flatMap((action) =>
        action.Put?.Item?.["sk"]?.S?.startsWith("CONSENT#") === true ? [action.Put] : [],
      );

      expect(records).toStrictEqual(
        ["new@example.com", "held@example.com"].map((email) => ({
          Table: tableLogicalId,
          Item: {
            pk: { S: `ADDRESS#${email}` },
            sk: { S: `CONSENT#${listId}#${createdAt}` },
            v: { N: "1" },
            basis: { S: "existingCustomer" },
            listId: { S: listId },
            source: { S: evidence.source },
            wording: { S: evidence.wording },
            subscribedAt: { S: createdAt },
          },
          ConditionExpression: "attribute_not_exists(pk)",
        })),
      );
    }),
  );

  it.effect("records no evidence for an import that carries none", () =>
    Effect.gen(function* () {
      const { table, run } = importInto(
        { batchGetItem: [succeeded], transactWriteItems: [succeeded] },
        [candidate(contactId, "sam@example.com")],
      );

      yield* run;

      expect(table.batchGetItemRequests).toHaveLength(1);
      expect(table.transactionRequests[0]?.TransactItems).toHaveLength(4);
    }),
  );

  it.effect("answers NotFound for a list that is not there, before writing anything", () =>
    Effect.gen(function* () {
      const { table, run } = importInto(
        { getItem: [Effect.succeed({})], batchGetItem: [succeeded] },
        [candidate(contactId, "sam@example.com")],
      );

      expect(yield* Effect.flip(run)).toStrictEqual(new Errors.ListNotFound());
      expect(table.transactionRequests).toHaveLength(0);
    }),
  );

  it.effect("retries an import that raced a contact delete, from a fresh pre-read", () =>
    Effect.gen(function* () {
      const { table, run } = importInto(
        {
          // The first pre-read finds the holder; by the retry, the contact and its address are gone.
          batchGetItem: [
            Effect.succeed({
              Responses: { [physicalName]: [reservationFor("sam@example.com", contactId)] },
            }),
            succeeded,
          ],
          transactWriteItems: [
            cancelled("ConditionalCheckFailed", "None", "None", "None"),
            succeeded,
          ],
        },
        [candidate(otherContactId, "sam@example.com")],
      );

      expect(yield* run).toStrictEqual({
        contacts: [{ email: "sam@example.com", contactId: otherContactId, member: true }],
      });
      expect(table.transactionRequests).toHaveLength(2);
      expect(table.transactionRequests[1]?.TransactItems[0]?.Put?.Item?.["id"]).toStrictEqual({
        S: otherContactId,
      });
    }),
  );
});
