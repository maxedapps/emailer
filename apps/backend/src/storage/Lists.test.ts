import * as Errors from "@emailer/api/Errors";
import { Effect } from "effect";
import { describe, expect, it } from "@effect/vitest";

import { str } from "./Items.ts";
import { listOperations, topicReads } from "./Lists.ts";
import {
  conditionFailed,
  createdAt,
  listId,
  primitivesFor,
  scriptedTable,
  succeeded,
} from "./Testing.ts";

import type { Table } from "./Testing.ts";

import type { ScriptedReplies } from "./Testing.ts";

const operationsFor = (table: Table) => listOperations(primitivesFor(table));

/** A plausible physical table name: what AWS keys batch responses by, and the binding never maps back. */
const physicalName = "emailer-test-EmailerData-9f3c";

const otherListId = "0195f0a0-1111-4222-8333-4444444010ff";

const olderCreatedAt = "2026-09-10T10:00:00.000Z";

const listItem = (id: string, name: string, at: string) => ({
  pk: { S: `LIST#${id}` },
  sk: { S: "META" },
  gsi1pk: { S: "list" },
  gsi1sk: { S: `${at}#${id}` },
  v: { N: "1" },
  id: { S: id },
  name: { S: name },
  createdAt: { S: at },
  kind: { S: "topic" },
  category: { S: "marketing" },
});

const segmentItem = {
  ...listItem(otherListId, "Launch buyers", createdAt),
  kind: { S: "segment" },
  category: { S: "marketing" },
  topicId: { S: listId },
};

const withTable = (replies: ScriptedReplies) => {
  const table = scriptedTable(replies);

  return { table, operations: operationsFor(table) };
};

describe("createList", () => {
  it.effect(
    "writes the list with the listing attributes, without which it is invisible to the index",
    () =>
      Effect.gen(function* () {
        const { table, operations } = withTable({ putItem: [succeeded] });

        yield* operations.createList({
          id: listId,
          name: "Subscribers",
          createdAt,
          kind: "topic",
          category: "marketing",
        });

        expect(table.putItemRequests[0]?.Item).toStrictEqual(
          listItem(listId, "Subscribers", createdAt),
        );
      }),
  );

  it.effect("writes a segment with the topic it names", () =>
    Effect.gen(function* () {
      const { table, operations } = withTable({ putItem: [succeeded] });

      yield* operations.createList({
        id: otherListId,
        name: "Launch buyers",
        createdAt,
        kind: "segment",
        category: "marketing",
        topicId: listId,
      });

      expect(table.putItemRequests[0]?.Item).toStrictEqual(segmentItem);
    }),
  );
});

describe("getTopic", () => {
  it.effect("answers the topic a new segment names", () =>
    Effect.gen(function* () {
      const { operations } = withTable({
        getItem: [Effect.succeed({ Item: listItem(listId, "Subscribers", createdAt) })],
      });

      expect(yield* operations.getTopic(listId)).toMatchObject({ id: listId, kind: "topic" });
    }),
  );

  // ADR-0048: a segment names a topic, never another segment, so one read finds every opt-out.
  it.effect.each([
    ["a segment", [Effect.succeed({ Item: segmentItem })]],
    ["a list that is not there", [Effect.succeed({})]],
  ] as const)("answers TopicNotFound for %s", ([_label, getItem]) =>
    Effect.gen(function* () {
      const { operations } = withTable({ getItem: [...getItem] });

      expect(yield* Effect.flip(operations.getTopic(otherListId))).toStrictEqual(
        new Errors.TopicNotFound(),
      );
    }),
  );
});

describe("topicOf", () => {
  const topicOf = (replies: ScriptedReplies) => {
    const table = scriptedTable(replies);

    return { table, run: topicReads(primitivesFor(table)).topicOf(otherListId) };
  };

  it.effect("reads only a segment's topic, eventually consistent, and answers it", () =>
    Effect.gen(function* () {
      const { table, run } = topicOf({
        getItem: [Effect.succeed({ Item: { v: { N: "1" }, topicId: { S: listId } } })],
      });

      expect(yield* run).toBe(listId);
      expect(table.getItemRequests[0]).toMatchObject({
        Key: { pk: str(`LIST#${otherListId}`), sk: str("META") },
        ProjectionExpression: "#a0, #a1",
        ExpressionAttributeNames: { "#a0": "v", "#a1": "topicId" },
      });
      expect(table.getItemRequests[0]?.ConsistentRead).not.toBe(true);
    }),
  );

  it.effect.each([
    ["a topic, which names none", [Effect.succeed({ Item: { v: { N: "1" } } })]],
    ["a list since deleted", [Effect.succeed({})]],
  ] as const)("answers the ID itself for %s", ([_label, getItem]) =>
    Effect.gen(function* () {
      expect(yield* topicOf({ getItem: [...getItem] }).run).toBe(otherListId);
    }),
  );
});

describe("getList", () => {
  it.effect("reads the list itself, leaving its key and index attributes behind", () =>
    Effect.gen(function* () {
      const { operations } = withTable({
        getItem: [Effect.succeed({ Item: listItem(listId, "Subscribers", createdAt) })],
      });

      expect(yield* operations.getList(listId)).toStrictEqual({
        id: listId,
        name: "Subscribers",
        createdAt,
        kind: "topic",
        category: "marketing",
      });
    }),
  );
});

describe("listLists", () => {
  it.effect("queries its own index partition and yields the page in index order", () =>
    Effect.gen(function* () {
      const older = listItem(otherListId, "Older", olderCreatedAt);
      const newer = listItem(listId, "Newer", createdAt);

      const { table, operations } = withTable({
        query: [Effect.succeed({ Items: [older, newer] })],
        // A batch read answers in no particular order; the newer list comes back first.
        batchGetItem: [Effect.succeed({ Responses: { [physicalName]: [newer, older] } })],
      });

      const page = yield* operations.listLists(25, undefined);

      expect(table.queryRequests[0]?.ExpressionAttributeValues?.[":kind"]).toStrictEqual(
        str("list"),
      );
      expect(page.items.map((list) => list.id)).toStrictEqual([otherListId, listId]);
    }),
  );
});

describe("renameList", () => {
  it.effect("touches the name and nothing else, and answers the list the write returned", () =>
    Effect.gen(function* () {
      const { table, operations } = withTable({
        updateItem: [Effect.succeed({ Attributes: listItem(listId, "Members", createdAt) })],
      });

      expect(yield* operations.renameList(listId, "Members")).toStrictEqual({
        id: listId,
        name: "Members",
        createdAt,
        kind: "topic",
        category: "marketing",
      });

      // Asserted whole: an added `gsi1sk` clause would keep the index out of step with the item,
      // and a dropped condition would let a rename resurrect a list deleted underneath it.
      expect(table.updateItemRequests).toStrictEqual([
        {
          Key: { pk: str(`LIST#${listId}`), sk: str("META") },
          UpdateExpression: "SET #name = :name",
          ConditionExpression: "attribute_exists(pk)",
          ExpressionAttributeNames: { "#name": "name" },
          ExpressionAttributeValues: { ":name": str("Members") },
          ReturnValues: "ALL_NEW",
        },
      ]);
      expect(table.getItemRequests).toStrictEqual([]);
    }),
  );

  it.effect("answers NotFound when the write's condition fails", () =>
    Effect.gen(function* () {
      const { operations } = withTable({ updateItem: [conditionFailed] });

      expect(yield* Effect.flip(operations.renameList(listId, "Members"))).toStrictEqual(
        new Errors.ListNotFound(),
      );
    }),
  );
});
