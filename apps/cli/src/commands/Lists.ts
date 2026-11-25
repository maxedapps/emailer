import * as Schemas from "@emailer/api/Schemas";
import { Effect, FileSystem, Option, Record, Schema } from "effect";
import { CliError, Command, Flag } from "effect/cli";

import { inBatches, report, withClient } from "../Client.ts";
import { decodeCsvContacts } from "../CsvContacts.ts";
import { entityPageFlags, idArgument, memberPageFlags, pageQuery } from "../Flags.ts";
import { refuse } from "../Terminal.ts";

const listsCreate = Command.make(
  "create",
  {
    name: Flag.String("name").pipe(
      Flag.withDescription("The list's name"),
      Flag.withSchema(Schemas.EntityName),
    ),
    category: Flag.Literals("category", Schemas.ListCategory.literals).pipe(
      Flag.withDescription(
        "A topic of this category: marketing (all-marketing opt-outs cover it), product or service",
      ),
      Flag.optional,
    ),
    topic: Flag.String("topic").pipe(
      Flag.withDescription("A segment of this topic: unsubscribing from its mail leaves the topic"),
      Flag.withSchema(Schemas.EntityId),
      Flag.optional,
    ),
  },
  Effect.fn(function* (input) {
    // What an unsubscribe from the list's mail leaves is decided once, so it is never a default.
    const kind =
      Option.isSome(input.category) && Option.isNone(input.topic)
        ? { kind: "topic" as const, category: input.category.value }
        : Option.isSome(input.topic) && Option.isNone(input.category)
          ? { kind: "segment" as const, topicId: input.topic.value }
          : undefined;

    if (kind === undefined) {
      return yield* refuse("Pass exactly one of --category <category> and --topic <listId>");
    }

    const payload: Schemas.CreateListPayload = { name: input.name, ...kind };

    yield* report(yield* withClient((client) => client.lists.create({ payload })));
  }),
).pipe(Command.withDescription("Create a topic, or a segment of one"));

const listsGet = Command.make(
  "get",
  { id: idArgument("id") },
  Effect.fn(function* (input) {
    yield* report(yield* withClient((client) => client.lists.get({ params: { id: input.id } })));
  }),
).pipe(Command.withDescription("Retrieve a list by id"));

const listsAddContact = Command.make(
  "add-contact",
  { listId: idArgument("listId"), contactId: idArgument("contactId") },
  Effect.fn(function* (input) {
    yield* withClient((client) =>
      client.lists.addContact({ params: { listId: input.listId, contactId: input.contactId } }),
    );

    yield* report({ listId: input.listId, contactId: input.contactId, member: true });
  }),
).pipe(Command.withDescription("Add a contact to a list; repeating it changes nothing"));

const listsList = Command.make(
  "list",
  entityPageFlags,
  Effect.fn(function* (input) {
    yield* report(
      yield* withClient((client) =>
        client.lists.list({ query: pageQuery(input.limit, input.cursor) }),
      ),
    );
  }),
).pipe(Command.withDescription("List lists in the order they were created"));

const listsMembers = Command.make(
  "members",
  { listId: idArgument("listId"), ...memberPageFlags },
  Effect.fn(function* (input) {
    yield* report(
      yield* withClient((client) =>
        client.lists.listMembers({
          params: { listId: input.listId },
          query: pageQuery(input.limit, input.cursor),
        }),
      ),
    );
  }),
).pipe(Command.withDescription("List the contacts in a list"));

const listsRename = Command.make(
  "rename",
  {
    id: idArgument("id"),
    name: Flag.String("name").pipe(
      Flag.withDescription("The list's new name"),
      Flag.withSchema(Schemas.EntityName),
    ),
  },
  Effect.fn(function* (input) {
    yield* report(
      yield* withClient((client) =>
        client.lists.update({ params: { id: input.id }, payload: { name: input.name } }),
      ),
    );
  }),
).pipe(Command.withDescription("Rename a list"));

const listsDelete = Command.make(
  "delete",
  { id: idArgument("id") },
  Effect.fn(function* (input) {
    yield* withClient((client) => client.lists.remove({ params: { id: input.id } }));

    yield* report({ id: input.id, deleted: true });
  }),
).pipe(Command.withDescription("Delete a list and every membership in it"));

const listsRemoveContact = Command.make(
  "remove-contact",
  { listId: idArgument("listId"), contactId: idArgument("contactId") },
  Effect.fn(function* (input) {
    yield* withClient((client) =>
      client.lists.removeContact({
        params: { listId: input.listId, contactId: input.contactId },
      }),
    );

    yield* report({ listId: input.listId, contactId: input.contactId, member: false });
  }),
).pipe(Command.withDescription("Remove a contact from a list; repeating it changes nothing"));

const decodeImportFile = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schemas.ImportContactsFile),
  { onExcessProperty: "error" },
);

/**
 * Read and decoded here rather than through `Flag.FileSchema`, whose decode drops keys the contract
 * does not declare: a misspelled `attributs` would vanish and its contact would be imported without
 * attributes. Rejecting the key names it before any request is made. A `.csv` file is a CSV export
 * instead, whose columns name the fields.
 */
const importFile = Flag.File("file", { mustExist: true }).pipe(
  Flag.withDescription("A JSON or CSV (.csv) file holding the contacts to load"),
  Flag.mapEffect((path) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const text = yield* fs.readFileString(path);

      return path.toLowerCase().endsWith(".csv")
        ? yield* decodeCsvContacts(text)
        : yield* decodeImportFile(text);
    }).pipe(
      Effect.mapError(
        (error) =>
          new CliError.InvalidValue({
            option: "file",
            value: path,
            expected: error.message,
            kind: "flag",
          }),
      ),
    ),
  ),
);

const decodeEvidence = Schema.decodeUnknownOption(Schemas.LegalBasis, {
  onExcessProperty: "error",
});

/**
 * The basis an import records, once any evidence flag is given: always named, with exactly the
 * evidence that basis takes (ADR-0046), so no import is recorded on a basis nobody chose.
 */
const importEvidence = (flags: {
  readonly basis: Option.Option<Schemas.LegalBasis["basis"]>;
  readonly source: Option.Option<string>;
  readonly wording: Option.Option<string>;
}) => {
  const given = Record.getSomes(flags);

  if (Record.isEmptyRecord(given)) {
    return Effect.succeed({});
  }

  return Option.match(decodeEvidence(given), {
    onNone: () =>
      Effect.fail(
        refuse(
          "Evidence needs --basis and --source, and --wording unless the basis is accountHolder, which takes none",
        ),
      ),
    onSome: (consent) => Effect.succeed({ consent }),
  });
};

/**
 * A file of any size, several batches at a time, as `inBatches` sends it. Every batch carries the
 * evidence, if given, which the list records for each contact newly added to it (ADR-0045).
 */
const listsImport = Command.make(
  "import",
  {
    listId: idArgument("listId"),
    file: importFile,
    basis: Flag.Literals("basis", ["consent", "existingCustomer", "accountHolder"]).pipe(
      Flag.withDescription("Evidence: their legal basis, required with any evidence"),
      Flag.optional,
    ),
    source: Flag.String("source").pipe(
      Flag.withDescription("Evidence: where they agreed, bought or opened their account"),
      Flag.withSchema(Schemas.EntityName),
      Flag.optional,
    ),
    wording: Flag.String("wording").pipe(
      Flag.withDescription(
        "Evidence: the exact text they agreed to or were shown; none for accountHolder",
      ),
      Flag.withSchema(Schemas.ConsentWording),
      Flag.optional,
    ),
  },
  Effect.fn(function* (input) {
    const evidence = yield* importEvidence(input);

    const contacts = yield* inBatches(
      input.file.contacts,
      (client, batch) =>
        client.lists.import({
          params: { listId: input.listId },
          payload: { contacts: batch, ...evidence },
        }),
      "Imported",
    );

    yield* report({ contacts });
  }),
).pipe(
  Command.withDescription("Load a file of contacts into a list, several batches at a time"),
  Command.withExamples([
    {
      command: "emailer lists import 0195f0a0-1111-4222-8333-44444444109e --file contacts.json",
      description: "Load every contact in the file, reusing any that already hold their address",
    },
    {
      command: "emailer lists import 0195f0a0-1111-4222-8333-44444444109e --file export.csv",
      description:
        "Load a CSV export: an email column, an optional name, other columns as attributes",
    },
    {
      command:
        'emailer lists import 0195f0a0-1111-4222-8333-44444444109e --file customers.csv --basis existingCustomer --source "Checkout" --wording "We send customers product updates; object at any time."',
      description: "Load contacts and record the evidence of each one newly added to the list",
    },
    {
      command:
        'emailer lists import 0195f0a0-1111-4222-8333-44444444109e --file accounts.csv --basis accountHolder --source "Account sign-up"',
      description: "Load account holders, who may get service notices only, recording no wording",
    },
  ]),
);

export const lists = Command.make("lists").pipe(
  Command.withDescription("Work with lists"),
  Command.withSubcommands([
    listsCreate,
    listsGet,
    listsList,
    listsMembers,
    listsRename,
    listsDelete,
    listsAddContact,
    listsRemoveContact,
    listsImport,
  ]),
);
