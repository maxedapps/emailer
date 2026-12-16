import { describe, expect, it } from "@effect/vitest";
import * as Errors from "@emailer/api/Errors";
import type * as Schemas from "@emailer/api/Schemas";
import { Effect, Exit } from "effect";

import {
  campaignId,
  createdAt,
  draft,
  fakeService,
  listId,
  parseJson,
  runCli,
  tempFile,
  textBody,
} from "../../test/CliHarness.ts";

const create = ["campaigns", "create", "--list", listId, "--subject", "Release notes"] as const;

const updatesList = "0195f0a0-1111-4222-8333-44444444a2b1";

const customersList = "0195f0a0-1111-4222-8333-44444444a2b2";

const member = (n: number): Schemas.Contact => ({
  id: `0195f0a0-1111-4222-8333-4444444c${String(n).padStart(4, "0")}`,
  email: `r${n}@example.com`,
  createdAt,
});

describe("campaign commands", () => {
  it.effect.each([
    ["send", "campaigns.send"],
    ["resume", "campaigns.resume"],
    ["cancel", "campaigns.cancel"],
    ["get", "campaigns.get"],
  ] as const)("%s calls its endpoint and prints the campaign it answers", ([command, endpoint]) =>
    Effect.gen(function* () {
      const service = fakeService({ campaigns: [draft] });

      const run = yield* runCli(service, ["campaigns", command, campaignId]);

      expect(Exit.isSuccess(run.exit)).toBe(true);
      expect(service.received).toStrictEqual([{ endpoint, params: { id: campaignId } }]);
      expect(yield* parseJson(run.stdout)).toStrictEqual(draft);
    }),
  );

  it.effect("prints a preview link as JSON", () =>
    Effect.gen(function* () {
      const run = yield* runCli(fakeService({ campaigns: [draft] }), [
        "campaigns",
        "preview",
        campaignId,
      ]);

      expect(yield* parseJson(run.stdout)).toStrictEqual({
        url: `https://preview.example/previews/${campaignId}`,
        expiresAt: "2026-09-12T10:00:00.000Z",
      });
    }),
  );

  it.effect("lists campaigns as a page of summaries", () =>
    Effect.gen(function* () {
      const run = yield* runCli(fakeService({ campaigns: [draft] }), ["campaigns", "list"]);

      const printed = yield* parseJson(run.stdout);

      expect(printed).toMatchObject({ items: [{ id: campaignId, subject: "Release notes" }] });
      expect(printed).not.toHaveProperty("items.0.text");
    }),
  );

  it.effect("deletes a draft and reports it", () =>
    Effect.gen(function* () {
      const service = fakeService({ campaigns: [draft] });

      const run = yield* runCli(service, ["campaigns", "delete", campaignId]);

      expect(service.received).toStrictEqual([
        { endpoint: "campaigns.remove", params: { id: campaignId } },
      ]);
      expect(yield* parseJson(run.stdout)).toStrictEqual({ id: campaignId, deleted: true });
    }),
  );

  it.effect("reports the service's refusal on stderr with its fields, and prints nothing", () =>
    Effect.gen(function* () {
      const service = fakeService({
        campaigns: [draft],
        removeFailures: [new Errors.CampaignStateConflict({ state: "paused" })],
      });

      const run = yield* runCli(service, ["campaigns", "delete", campaignId]);

      expect(Exit.isFailure(run.exit)).toBe(true);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain("CampaignStateConflict");
      expect(run.stderr).toContain("paused");
    }),
  );
});

describe("campaigns schedule", () => {
  it.effect.each([
    ["2026-09-20", "2026-09-20T00:00:00.000Z"],
    ["2028-02-29T00:30+02:00", "2028-02-28T22:30:00.000Z"],
  ] as const)("sends the ISO input %s as the instant %s", ([input, sendAt]) =>
    Effect.gen(function* () {
      const service = fakeService({ campaigns: [draft] });

      yield* runCli(service, ["campaigns", "schedule", campaignId, "--at", input]);

      expect(service.payloadsOf("campaigns.schedule")).toStrictEqual([{ sendAt }]);
    }),
  );

  it.effect.each(["2099-02-29T09:00Z", "2099-04-31T09:00+02:00"])(
    "refuses the impossible date %s before any request",
    (input) =>
      Effect.gen(function* () {
        const service = fakeService({ campaigns: [draft] });

        const run = yield* runCli(service, ["campaigns", "schedule", campaignId, "--at", input]);

        expect(Exit.isFailure(run.exit)).toBe(true);
        expect(service.received).toStrictEqual([]);
      }),
  );
});

describe("campaign content", () => {
  it.effect("creates a campaign from the contents of the --text and --html files", () =>
    Effect.gen(function* () {
      const service = fakeService();
      const html = "<p>Hello there</p>";

      const run = yield* runCli(service, [
        ...create,
        "--text",
        yield* tempFile("txt", textBody),
        "--html",
        yield* tempFile("html", html),
      ]);

      expect(Exit.isSuccess(run.exit)).toBe(true);
      expect(service.payloadsOf("campaigns.create")).toStrictEqual([
        { listId, subject: "Release notes", text: textBody, html },
      ]);
    }),
  );

  it.effect("creates a campaign whose filter is the merged --filter pairs", () =>
    Effect.gen(function* () {
      const service = fakeService();

      yield* runCli(service, [
        ...create,
        "--text",
        yield* tempFile("txt", textBody),
        "--filter",
        "plan=pro",
        "--filter",
        "city=Berlin",
      ]);

      expect(service.payloadsOf("campaigns.create")).toMatchObject([
        { filter: { plan: "pro", city: "Berlin" } },
      ]);
    }),
  );

  it.effect("creates a campaign that leaves out each --exclude-list", () =>
    Effect.gen(function* () {
      const service = fakeService();

      yield* runCli(service, [
        ...create,
        "--text",
        yield* tempFile("txt", textBody),
        "--exclude-list",
        updatesList,
        "--exclude-list",
        customersList,
      ]);

      expect(service.payloadsOf("campaigns.create")).toStrictEqual([
        {
          listId,
          subject: "Release notes",
          text: textBody,
          excludeLists: [updatesList, customersList],
        },
      ]);
    }),
  );

  it.effect.each([
    ["more lists than a campaign takes", Array.from({ length: 6 }, (_, n) => member(n).id)],
    ["a list that is no id", ["newsletter"]],
  ] as const)("refuses --exclude-list with %s before any request", ([_label, lists]) =>
    Effect.gen(function* () {
      const service = fakeService();

      const run = yield* runCli(service, [
        ...create,
        "--text",
        yield* tempFile("txt", textBody),
        ...lists.flatMap((list) => ["--exclude-list", list]),
      ]);

      expect(Exit.isFailure(run.exit)).toBe(true);
      expect(service.received).toStrictEqual([]);
    }),
  );

  it.effect(
    "creates a campaign from --markdown with the rendered layout and a text body free of Markdown",
    () =>
      Effect.gen(function* () {
        const service = fakeService();
        const markdown = "# Hello\n\nSome **bold** words and a [link](https://example.com).";

        yield* runCli(service, [...create, "--markdown", yield* tempFile("md", markdown)]);

        const [payload] = service.payloadsOf("campaigns.create");

        expect(payload).toMatchObject({
          subject: "Release notes",
          text: "Hello\n\nSome bold words and a link (https://example.com).",
        });
        expect(payload).toHaveProperty("html", expect.stringContaining("<!doctype html>"));
        expect(payload).toHaveProperty(
          "html",
          expect.stringContaining("<title>Release notes</title>"),
        );
        expect(payload).toHaveProperty(
          "html",
          expect.stringContaining(
            '<strong>bold</strong> words and a <a href="https://example.com"',
          ),
        );
      }),
  );

  // Found by running the command: an oversized --text file was echoed back in full on stderr.
  it.effect(
    "refuses a --text file over the size limit without echoing it, before any request",
    () =>
      Effect.gen(function* () {
        const service = fakeService();

        const run = yield* runCli(service, [
          ...create,
          "--text",
          yield* tempFile("txt", "oversized-filler\n".repeat(4000)),
        ]);

        expect(Exit.isFailure(run.exit)).toBe(true);
        expect(run.stdout).toBe("");
        expect(run.stderr).toContain("65536 UTF-8 bytes");
        expect(run.stderr).not.toContain("oversized-filler");
        expect(service.received).toStrictEqual([]);
      }),
  );

  it.effect.each([
    [["--markdown", "{md}", "--text", "{txt}"], "Pass either --markdown or --text"],
    [["--markdown", "{md}", "--html", "{txt}"], "Pass either --markdown or --text"],
    [["--html", "{txt}"], "--html needs --text"],
    [[], "Pass --markdown, or --text"],
  ] as const)("refuses the content flags %j before any request", ([flags, message]) =>
    Effect.gen(function* () {
      const service = fakeService();
      const md = yield* tempFile("md", "# Hello");
      const txt = yield* tempFile("txt", textBody);

      const run = yield* runCli(service, [
        ...create,
        ...flags.map((flag) => flag.replace("{md}", md).replace("{txt}", txt)),
      ]);

      expect(Exit.isFailure(run.exit)).toBe(true);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain(message);
      expect(service.received).toStrictEqual([]);
    }),
  );

  it.effect(
    "updates a draft from --text alone, clearing the old html and, with --clear-filter, the filter",
    () =>
      Effect.gen(function* () {
        const service = fakeService({ campaigns: [draft] });

        yield* runCli(service, [
          "campaigns",
          "update",
          campaignId,
          "--text",
          yield* tempFile("txt", textBody),
          "--clear-filter",
        ]);

        expect(service.payloadsOf("campaigns.update")).toStrictEqual([
          { text: textBody, html: null, filter: null },
        ]);
      }),
  );

  it.effect.each([
    [["--exclude-list", updatesList], { excludeLists: [updatesList] }],
    [["--clear-exclude-lists"], { excludeLists: null }],
    [["--subject", "Fresh"], { subject: "Fresh" }],
  ] as const)("updates a draft's excluded lists from %j", ([flags, change]) =>
    Effect.gen(function* () {
      const service = fakeService({ campaigns: [draft] });

      yield* runCli(service, ["campaigns", "update", campaignId, ...flags]);

      expect(service.payloadsOf("campaigns.update")).toStrictEqual([change]);
    }),
  );

  it.effect(
    "renders an updated --markdown body under the draft's own subject and language when absent",
    () =>
      Effect.gen(function* () {
        const service = fakeService({ campaigns: [{ ...draft, language: "de-DE" }] });

        yield* runCli(service, [
          "campaigns",
          "update",
          campaignId,
          "--markdown",
          yield* tempFile("md", "# Fresh"),
        ]);

        const [change] = service.payloadsOf("campaigns.update");

        expect(change).not.toHaveProperty("subject");
        expect(change).not.toHaveProperty("language");
        expect(change).not.toHaveProperty("filter");
        expect(change).toHaveProperty("text", "Fresh");
        expect(change).toHaveProperty(
          "html",
          expect.stringContaining("<title>Release notes</title>"),
        );
        expect(change).toHaveProperty("html", expect.stringContaining('<html lang="de-DE"'));
      }),
  );
});

describe("campaigns test", () => {
  it.effect(
    "sends a test to every --to address, as the --as contact, and prints each outcome",
    () =>
      Effect.gen(function* () {
        const service = fakeService({ campaigns: [draft] });

        const run = yield* runCli(service, [
          "campaigns",
          "test",
          campaignId,
          "--to",
          "a@example.com",
          "--to",
          "b@example.com",
          "--as",
          "ada@example.com",
        ]);

        expect(service.payloadsOf("campaigns.test")).toStrictEqual([
          { to: ["a@example.com", "b@example.com"], as: "ada@example.com", variant: undefined },
        ]);
        expect(yield* parseJson(run.stdout)).toStrictEqual({
          recipients: [
            { email: "a@example.com", outcome: "accepted", messageId: "message-1" },
            { email: "b@example.com", outcome: "accepted", messageId: "message-2" },
          ],
        });
      }),
  );

  it.effect.each([[[]], [["--list", listId]]] as const)(
    "refuses %j before any request: a test goes only to addresses named with --to",
    ([args]) =>
      Effect.gen(function* () {
        const service = fakeService({ campaigns: [draft] });

        const run = yield* runCli(service, ["campaigns", "test", campaignId, ...args]);

        expect(Exit.isFailure(run.exit)).toBe(true);
        expect(service.received).toStrictEqual([]);
      }),
  );
});

describe("campaigns preview --as", () => {
  it.effect("prints the copy the contact gets, for the variant --variant names", () =>
    Effect.gen(function* () {
      const service = fakeService({ campaigns: [draft] });

      const run = yield* runCli(service, [
        "campaigns",
        "preview",
        campaignId,
        "--as",
        "ada@example.com",
        "--variant",
        "half",
      ]);

      expect(service.received).toStrictEqual([
        {
          endpoint: "campaigns.render",
          params: { id: campaignId },
          payload: { as: "ada@example.com", variant: "half" },
        },
      ]);
      expect(yield* parseJson(run.stdout)).toStrictEqual({
        copy: "half",
        subject: "Release notes",
        text: "Hi ada@example.com",
        html: "<p>Hi ada@example.com</p>",
      });
    }),
  );

  it.effect("refuses --variant without --as before any request", () =>
    Effect.gen(function* () {
      const service = fakeService({ campaigns: [draft] });

      const run = yield* runCli(service, ["campaigns", "preview", campaignId, "--variant", "half"]);

      expect(Exit.isFailure(run.exit)).toBe(true);
      expect(run.stderr).toContain("--variant needs --as");
      expect(service.received).toStrictEqual([]);
    }),
  );
});

describe("campaigns opens", () => {
  const opener = (n: number, firstOpenedAt: string, opens = 1): Schemas.Opener => ({
    contactId: member(n).id,
    email: member(n).email,
    copy: "default",
    firstOpenedAt,
    opens,
  });

  it.effect("reads every page, empty ones too, and prints the openers by first open", () =>
    Effect.gen(function* () {
      const service = fakeService({
        openersPages: [
          { items: [opener(1, "2026-09-11T12:00:00.000Z", 3)], nextCursor: member(2).id },
          { items: [], nextCursor: member(4).id },
          { items: [opener(5, "2026-09-11T10:30:00.000Z"), opener(6, "2026-09-11T12:00:00.000Z")] },
        ],
      });

      const run = yield* runCli(service, ["campaigns", "opens", campaignId]);

      expect(Exit.isSuccess(run.exit)).toBe(true);
      expect(service.received.map((request) => request.query)).toStrictEqual([
        {},
        { cursor: member(2).id },
        { cursor: member(4).id },
      ]);
      expect(yield* parseJson(run.stdout)).toStrictEqual([
        opener(5, "2026-09-11T10:30:00.000Z"),
        opener(1, "2026-09-11T12:00:00.000Z", 3),
        opener(6, "2026-09-11T12:00:00.000Z"),
      ]);
    }),
  );

  it.effect("fails for a campaign that does not exist", () =>
    Effect.gen(function* () {
      const run = yield* runCli(fakeService(), ["campaigns", "opens", campaignId]);

      expect(Exit.isFailure(run.exit)).toBe(true);
    }),
  );
});

describe("campaigns check", () => {
  const page = (
    findings: ReadonlyArray<Schemas.CheckFinding>,
    nextCursor?: string,
  ): Schemas.CheckPage => ({
    members: 2,
    filteredOut: 1,
    excluded: 1,
    skipped: { unsubscribed: 1, suppressed: 0, bouncing: 0 },
    rendered: { default: 1 },
    findings,
    nextCursor,
  });

  it.effect("reads every page and prints the totals with findings grouped", () =>
    Effect.gen(function* () {
      const cursor = member(2).id;

      const service = fakeService({
        campaigns: [draft],
        checkPages: [
          page(
            [
              { kind: "fallback", email: "r1@example.com", copy: "default", field: "name" },
              {
                kind: "odd-value",
                email: "r1@example.com",
                copy: "default",
                field: "city",
                problem: "surrounding-whitespace",
              },
            ],
            cursor,
          ),
          page([
            { kind: "fallback", email: "r3@example.com", copy: "default", field: "name" },
            {
              kind: "failure",
              email: "r4@example.com",
              copy: "default",
              message: 'date: cannot read "soon" as a date',
            },
          ]),
        ],
      });

      const run = yield* runCli(service, ["campaigns", "check", campaignId]);

      expect(service.payloadsOf("campaigns.check")).toStrictEqual([
        { cursor: undefined },
        { cursor },
      ]);
      expect(yield* parseJson(run.stdout)).toStrictEqual({
        members: 4,
        filteredOut: 2,
        excluded: 2,
        skipped: { unsubscribed: 2, suppressed: 0, bouncing: 0 },
        rendered: { default: 2 },
        failures: [
          {
            email: "r4@example.com",
            copy: "default",
            message: 'date: cannot read "soon" as a date',
          },
        ],
        fallbacks: { "default: contact.name": ["r1@example.com", "r3@example.com"] },
        oddValues: [
          {
            email: "r1@example.com",
            copy: "default",
            field: "city",
            problem: "surrounding-whitespace",
          },
        ],
        showOne: `emailer campaigns preview ${campaignId} --as <email>`,
      });
    }),
  );
});

describe("campaigns variants", () => {
  const set = (...flags: ReadonlyArray<string>) =>
    ["campaigns", "variants", "set", campaignId, ...flags] as const;

  it.effect("sets the one variant its key names, with its rule and content", () =>
    Effect.gen(function* () {
      const service = fakeService({ campaigns: [draft] });
      const text = yield* tempFile("txt", "Berlin copy");

      yield* runCli(service, [
        ...set("berlin", "--subject", "Hallo", "--text", text, "--when", "city=Berlin"),
      ]);

      yield* runCli(service, [
        ...set("half", "--subject", "Half again", "--text", text, "--percent", "30"),
      ]);

      expect(service.received).toStrictEqual([
        {
          endpoint: "campaigns.setVariant",
          params: { id: campaignId, key: "berlin" },
          payload: { subject: "Hallo", text: "Berlin copy", when: { city: "Berlin" } },
        },
        {
          endpoint: "campaigns.setVariant",
          params: { id: campaignId, key: "half" },
          payload: { subject: "Half again", text: "Berlin copy", percent: 30 },
        },
      ]);
    }),
  );

  it.effect("shows one variant", () =>
    Effect.gen(function* () {
      const service = fakeService({ campaigns: [draft] });

      const run = yield* runCli(service, ["campaigns", "variants", "get", campaignId, "half"]);

      expect(service.received).toStrictEqual([
        { endpoint: "campaigns.getVariant", params: { id: campaignId, key: "half" } },
      ]);
      expect(run.stdout).toContain("The split copy.");
    }),
  );

  it.effect.each([
    ["both --when and --percent", ["--when", "city=Berlin", "--percent", "10"]],
    ["neither --when nor --percent", []],
    ["a percent the contract refuses", ["--percent", "0"]],
  ] as const)("refuses %s before any request", ([_label, rule]) =>
    Effect.gen(function* () {
      const service = fakeService({ campaigns: [draft] });
      const text = yield* tempFile("txt", "Copy");

      const run = yield* runCli(service, [...set("b", "--subject", "B", "--text", text, ...rule)]);

      expect(Exit.isFailure(run.exit)).toBe(true);
      expect(service.received).toStrictEqual([]);
    }),
  );

  it.effect("refuses the default copy's key as a variant key", () =>
    Effect.gen(function* () {
      const service = fakeService({ campaigns: [draft] });
      const text = yield* tempFile("txt", "Copy");

      const run = yield* runCli(service, [
        ...set("default", "--subject", "B", "--text", text, "--percent", "10"),
      ]);

      expect(Exit.isFailure(run.exit)).toBe(true);
      expect(service.received).toStrictEqual([]);
    }),
  );

  it.effect("removes the one variant its key names", () =>
    Effect.gen(function* () {
      const service = fakeService({ campaigns: [draft] });

      yield* runCli(service, ["campaigns", "variants", "remove", campaignId, "half"]);

      expect(service.received).toStrictEqual([
        { endpoint: "campaigns.removeVariant", params: { id: campaignId, key: "half" } },
      ]);
    }),
  );

  it.effect("sends a test of the variant --variant names", () =>
    Effect.gen(function* () {
      const service = fakeService({ campaigns: [draft] });

      yield* runCli(service, [
        "campaigns",
        "test",
        campaignId,
        "--to",
        "me@example.com",
        "--variant",
        "half",
      ]);

      expect(service.payloadsOf("campaigns.test")).toStrictEqual([
        { to: ["me@example.com"], as: undefined, variant: "half" },
      ]);
    }),
  );
});
