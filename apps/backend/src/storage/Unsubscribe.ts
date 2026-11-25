import * as AWS from "@alchemy.run/aws";
import { Context, Effect, Layer } from "effect";

import { optOutWrites } from "./Addresses.ts";
import { topicAttributes } from "./Lists.ts";
import { readPrimitives, updatePrimitives } from "./Primitives.ts";
import { dataTable } from "./Table.ts";

import type { TableOperations } from "./Items.ts";

/**
 * The public unsubscribe function's entire relationship with storage: one read of a list's topic
 * and one update of one address-keyed item. It constructs `GetItem` and `UpdateItem` and nothing
 * else, so the one surface that accepts unauthenticated requests holds no permission to query or
 * delete anything, and its read is limited further below.
 */
const unsubscribeStoreOperations = (operations: Pick<TableOperations, "getItem" | "updateItem">) =>
  optOutWrites({ ...readPrimitives(operations), ...updatePrimitives(operations) });

export type UnsubscribeOperations = ReturnType<typeof unsubscribeStoreOperations>;

/**
 * `GetItem` binds an unconditional read of the whole table. These denials leave the function one
 * read: a segment's topic on a list item (ADR-0048). Each closes one way past it, as AWS's
 * fine-grained access examples do: another partition, another attribute, or no projection at all.
 */
const listTopicReadOnly = (table: AWS.DynamoDB.Table) =>
  [
    { "ForAllValues:StringNotLike": { "dynamodb:LeadingKeys": ["LIST#*"] } },
    { "ForAnyValue:StringNotEquals": { "dynamodb:Attributes": ["pk", "sk", ...topicAttributes] } },
    { StringNotEqualsIfExists: { "dynamodb:Select": "SPECIFIC_ATTRIBUTES" } },
  ].map((Condition) => ({
    Effect: "Deny" as const,
    Action: ["dynamodb:GetItem"],
    Resource: [table.tableArn],
    Condition,
  }));

export class UnsubscribeStore extends Context.Service<UnsubscribeStore, UnsubscribeOperations>()(
  "emailer/backend/UnsubscribeStore",
) {
  static readonly layer = Layer.effect(UnsubscribeStore)(
    Effect.gen(function* () {
      const table = yield* dataTable;
      const bind = yield* AWS.AWSBindings.Bind;

      if (!globalThis.__ALCHEMY_RUNTIME__) {
        yield* bind`Emailer.ListTopicReadOnly()`({ policyStatements: listTopicReadOnly(table) });
      }

      return UnsubscribeStore.of(
        unsubscribeStoreOperations({
          getItem: yield* AWS.DynamoDB.GetItem(table),
          updateItem: yield* AWS.DynamoDB.UpdateItem(table),
        }),
      );
    }),
  ).pipe(Layer.provide(Layer.mergeAll(AWS.DynamoDB.GetItemHttp, AWS.DynamoDB.UpdateItemHttp)));
}
