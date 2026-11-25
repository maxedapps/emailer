import { ListNotFound, TopicNotFound } from "@emailer/api/Errors";
import * as Schemas from "@emailer/api/Schemas";
import { Effect, Schema } from "effect";

import { itemReader, itemWriter, listingAttributes, str } from "./Items.ts";

import type {
  PagePrimitives,
  ReadPrimitives,
  StoredPage,
  UpdatePrimitives,
  WritePrimitives,
} from "./Primitives.ts";

const listKind = "list";

export const listKey = (listId: string) => ({ pk: str(`LIST#${listId}`), sk: str("META") });

/** What an opt-out from a list's mail leaves, and whether leaving all marketing covers it (ADR-0048). */
export interface OptOutScope {
  readonly topicId: string;
  readonly category: Schemas.ListCategory;
}

export const scopeOf = (list: Schemas.ContactList): OptOutScope => ({
  topicId: list.kind === "topic" ? list.id : list.topicId,
  category: list.category,
});

export const readList = itemReader(Schemas.ContactList);

const writeList = itemWriter(Schemas.ContactList);

/**
 * A segment's topic and the record version every read checks: the only attributes of a list item
 * the public unsubscribe function may read.
 */
export const topicAttributes = ["v", "topicId"];

const readSegmentTopic = itemReader(
  Schema.Struct({ topicId: Schema.optionalKey(Schemas.EntityId) }),
);

/**
 * The topic an opt-out from a list's mail leaves (ADR-0048): a segment's topic, else the ID itself,
 * which is a topic's own or that of a list since deleted. One eventually consistent read of one
 * attribute, which never changes once the list is created.
 */
export const topicReads = (primitives: Pick<ReadPrimitives, "readAttributes">) => {
  const topicOf = Effect.fn("Storage.topicOf")(function* (listId: string) {
    const response = yield* primitives.readAttributes("topicOf", listKey(listId), topicAttributes);

    if (response.Item === undefined) {
      return listId;
    }

    const { topicId } = yield* readSegmentTopic("topicOf", response.Item);

    return topicId ?? listId;
  });

  return { topicOf } as const;
};

export const listOperations = (
  primitives: ReadPrimitives & WritePrimitives & UpdatePrimitives & PagePrimitives,
) => {
  const { readEntityPage, readItem, recordOnce, updateIf } = primitives;

  // A fresh identifier as the key: an item already there is this request landing again.
  const createList = Effect.fn("Storage.createList")(function* (list: Schemas.ContactList) {
    yield* recordOnce("createList", {
      ...listKey(list.id),
      ...listingAttributes(listKind, list.createdAt, list.id),
      ...(yield* writeList(list)),
    });
  });

  const getList = Effect.fn("Storage.getList")(function* (listId: string) {
    const response = yield* readItem("getList", listKey(listId));

    if (response.Item === undefined) {
      return yield* new ListNotFound();
    }

    return yield* readList("getList", response.Item);
  });

  /** The topic a new segment names, whose category it takes. */
  const getTopic = Effect.fn("Storage.getTopic")(function* (topicId: string) {
    const topic = yield* getList(topicId).pipe(
      Effect.catchTag("ListNotFound", () => Effect.fail(new TopicNotFound())),
    );

    return topic.kind === "topic" ? topic : yield* new TopicNotFound();
  });

  const listLists = Effect.fn("Storage.listLists")(function* (
    limit: number,
    cursor: string | undefined,
  ) {
    const page = yield* readEntityPage("listLists", listKind, listKey, limit, cursor);

    const lists = yield* Effect.forEach(page.items, (item) => readList("listLists", item));

    return { ...page, items: lists } satisfies StoredPage<Schemas.ContactList, string>;
  });

  /**
   * A rename touches `name` and nothing else. `gsi1sk` is built from `createdAt` and `id`, both
   * immutable, so the list keeps its place in created order and no index entry has to move. A
   * failed condition means the list is not there.
   */
  const renameList = Effect.fn("Storage.renameList")(function* (listId: string, name: string) {
    const renamed = yield* updateIf(
      "renameList",
      {
        Key: listKey(listId),
        UpdateExpression: "SET #name = :name",
        ConditionExpression: "attribute_exists(pk)",
        ExpressionAttributeNames: { "#name": "name" },
        ExpressionAttributeValues: { ":name": str(name) },
        ReturnValues: "ALL_NEW",
      },
      () => new ListNotFound(),
    );

    return yield* readList("renameList", renamed);
  });

  return { createList, getList, getTopic, listLists, renameList } as const;
};
