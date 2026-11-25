import * as sesv2 from "@distilled.cloud/aws/sesv2";
import { NodeCrypto } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { EmailerApi } from "@emailer/api/Api";
import { makeEmailerClient } from "@emailer/api/Client";
import type { EmailerClient } from "@emailer/api/Client";
import * as Errors from "@emailer/api/Errors";
import * as Schemas from "@emailer/api/Schemas";
import * as AWS from "@alchemy.run/aws";
import {
  Clock,
  ConfigProvider,
  Duration,
  Effect,
  Inspectable,
  Layer,
  Logger,
  Option,
  Redacted,
  Schema,
} from "effect";
import { createHash } from "node:crypto";
import { FetchHttpClient, HttpEffect } from "effect/http";
import { HttpApi } from "effect/http-api";

import { makeApiHandler } from "./Api.ts";
import { AccountSuppression } from "../audience/Addresses.ts";
import { CampaignSchedule } from "../campaigns/CampaignSchedule.ts";
import { verifyPreviewToken } from "../campaigns/Previews.ts";
import { reportingLayer } from "../Reporting.ts";
import { CampaignWake } from "../sending/Dispatch.ts";
import { Mailer } from "../sending/Mailer.ts";
import { SendGuard } from "../sending/SendGuard.ts";
import { ApiKeyStore } from "../storage/ApiKeys.ts";
import { AudienceStore } from "../storage/Audience.ts";
import { CampaignStore } from "../storage/Campaigns.ts";
import { SubscriptionState } from "../storage/Subscriptions.ts";
import { unusedAudience, unusedCampaigns } from "../storage/Testing.ts";

import type { ApiKeyOperations, StoredApiKey } from "../storage/ApiKeys.ts";
import type { AudienceOperations } from "../storage/Audience.ts";
import type { OptOutState } from "../storage/Addresses.ts";
import type { DirectSubscription } from "../storage/Subscriptions.ts";
import type { CampaignControl, CampaignStoreOperations } from "../storage/Campaigns.ts";

/**
 * The HTTP layer: routing, decoding, authorization, encoding and the mapping of every error to its
 * status. What each operation does is its own module's suite; here every service is a stub that
 * answers one case, and one that a test does not state dies if reached.
 */

const token = "3o4Xr7nJ1pQvKzB2sYtLwMhGfDcEaN9uRiVoP0qTzXY";

const otherToken = "Zz9Yy8Xx7Ww6Vv5Uu4Tt3Ss2Rr1Qq0Pp_Oo-NnMmLlK";

const baseUrl = "http://emailer.test";

const email = "sam@example.com";

const contactId = "0195f0a0-1111-4222-8333-44444444c001";

const listId = "0195f0a0-1111-4222-8333-44444444109e";

const campaignId = "0195f0a0-1111-4222-8333-4444444ca409";

const runToken = "0195f0a0-1111-4222-8333-44444444e5d2";

const createdAt = "2026-09-11T10:00:00.000Z";

const previewKey = "5d41402abc4b2a76b9719d911017c5925d41402abc4b2a76b9719d911017c592";

const contact: Schemas.Contact = { id: contactId, email, createdAt };

const list: Schemas.ContactList = {
  id: listId,
  name: "Readers",
  createdAt,
  kind: "topic",
  category: "marketing",
};

/** What an address left, as the sign-up's state read reports it. */
const left: OptOutState = {
  optOuts: [listId],
  leftAllLists: false,
  rejoined: [],
  leftAllMarketing: false,
  rejoinedMarketing: [],
};

/** The two tags every body part carries (ADR-0041). */
const footer = "\n{{ unsubscribe_url }}\n{{ postal_address }}";

const campaign: Schemas.Campaign = {
  id: campaignId,
  listId,
  subject: "Release notes",
  text: `Hello${footer}`,
  createdAt,
  submission: { state: "draft" },
};

const draft: CampaignControl = { state: "draft" };

const keyId = "0195f0a0-1111-4222-8333-44444444ce01";

const keySecret = "Aa1Bb2Cc3Dd4Ee5Ff6Gg7Hh8Ii9Jj0Kk-Ll_MmNnOoP";

/** A valid scoped key for `storedKey`, which the sign-up endpoints accept. */
const scopedKey = `emk.${keyId}.${keySecret}`;

const confirmUrl = "https://www.example.com/newsletter/confirm";

const apiKey: Schemas.ApiKey = {
  id: keyId,
  name: "Website",
  lists: [listId],
  confirmUrl,
  createdAt,
};

// Computed independently: `printf '%s' "$keySecret" | sha256sum`.
const storedKey = {
  ...apiKey,
  secretHash: "8ff2188e7463211f1a0af5b018552b52a593961c9d2787014067565a31862a83",
};

const record = {
  email,
  status: "mailable" as const,
  optOuts: [],
  leftAllLists: false,
  rejoined: [],
  leftAllMarketing: false,
  rejoinedMarketing: [],
  transientBounces: [],
  consents: [],
  pending: [],
  accountSuppression: null,
};

const notExercised = (operation: string) => () =>
  Effect.die(new Error(`${operation} is not exercised by this test`));

/** Only sign-ups read the recent allowance; every other sender must read the current one. */
const recentNotRead = Effect.die(new Error("SendGuard.recent is not exercised by this test"));

/** Answers `value` and records the arguments of every call. */
const recording =
  <A>(calls: Array<ReadonlyArray<unknown>>, value: A) =>
  (...args: ReadonlyArray<unknown>) =>
    Effect.sync(() => {
      calls.push(args);

      return value;
    });

interface Stubs {
  readonly audience?: Partial<AudienceOperations>;
  readonly campaigns?: Partial<CampaignStoreOperations>;
  readonly suppression?: Partial<AccountSuppression["Service"]>;
  readonly wake?: CampaignWake["Service"];
  readonly schedule?: CampaignSchedule["Service"];
  readonly mailer?: Mailer["Service"];
  readonly guard?: SendGuard["Service"];
  readonly keys?: Partial<ApiKeyOperations>;
}

/** Every service the API uses, as the deployed function composes them, from the stubs. */
const servicesFor = (stubs: Stubs) =>
  Layer.mergeAll(
    Layer.succeed(AudienceStore)({ ...unusedAudience, ...stubs.audience }),
    Layer.succeed(CampaignStore)({ ...unusedCampaigns, ...stubs.campaigns }),
    Layer.succeed(ApiKeyStore)({
      createKey: notExercised("ApiKeyStore.createKey"),
      getKey: () => Effect.succeed(storedKey),
      listKeys: notExercised("ApiKeyStore.listKeys"),
      revokeKey: notExercised("ApiKeyStore.revokeKey"),
      ...stubs.keys,
    }),
    Layer.succeed(AccountSuppression)({
      getSuppressedDestination: notExercised("AccountSuppression.getSuppressedDestination"),
      deleteSuppressedDestination: notExercised("AccountSuppression.deleteSuppressedDestination"),
      ...stubs.suppression,
    }),
    Layer.succeed(CampaignWake)(stubs.wake ?? { enqueue: notExercised("CampaignWake.enqueue") }),
    Layer.succeed(CampaignSchedule)(
      stubs.schedule ?? { create: notExercised("CampaignSchedule.create") },
    ),
    Layer.succeed(Mailer)(stubs.mailer ?? { send: notExercised("Mailer.send") }),
    Layer.succeed(SendGuard)(
      stubs.guard ?? {
        current: Effect.die(new Error("SendGuard.current is not exercised by this test")),
        recent: recentNotRead,
        slot: notExercised("SendGuard.slot"),
      },
    ),
    Layer.succeed(ConfigProvider.ConfigProvider)(
      ConfigProvider.fromEnvRecord({
        EMAILER_UNSUBSCRIBE_URL: "https://unsubscribe.example/",
        EMAILER_UNSUBSCRIBE_SECRET:
          "8f14e45fceea167a5a36dedd4bea2543a1b2c3d4e5f60718293a4b5c6d7e8f90",
        EMAILER_PREVIEW_URL: "https://preview.example/",
        EMAILER_PREVIEW_SECRET: previewKey,
        EMAILER_POSTAL_ADDRESS: "Example Street 1, 12345 Example City",
      }),
    ),
    NodeCrypto.layer,
    reportingLayer,
  );

/**
 * The application built once, as the deployed function builds it, and then asked to answer many
 * requests: a suite that rebuilt per request could not see anything leaking between them. Every
 * line the reporter logs is kept, rendered whole, so a leaked value would show.
 */
/**
 * The application built as the deployed function builds it, inside the test's scope, and then able
 * to answer many requests.
 */
const api = Effect.fnUntraced(function* (stubs: Stubs = {}) {
  const lines: Array<string> = [];

  const logger = Logger.layer([
    Logger.make(({ logLevel, message }) => {
      lines.push(`${logLevel} ${Inspectable.toStringUnknown(message)}`);
    }),
  ]);

  const services = yield* Layer.build(Layer.mergeAll(servicesFor(stubs), logger));
  const built = yield* makeApiHandler(Redacted.make(token)).pipe(Effect.provideContext(services));
  const handle = Effect.provideContext(built, services);

  const fetch = HttpEffect.toWebHandler(handle);

  /** Runs the generated client against the application. */
  const call = <A, E>(use: (client: EmailerClient) => Effect.Effect<A, E>, credential = token) =>
    Effect.gen(function* () {
      return yield* use(yield* makeEmailerClient(baseUrl, Redacted.make(credential)));
    }).pipe(
      Effect.provide(
        Layer.provide(
          FetchHttpClient.layer,
          Layer.succeed(FetchHttpClient.Fetch)((input, init) => fetch(new Request(input, init))),
        ),
      ),
    );

  /** A raw request, for what the client cannot show: status codes, headers and bodies. */
  const respond = (request: Request) =>
    Effect.gen(function* () {
      const response = yield* Effect.promise(() => fetch(request));

      return {
        status: response.status,
        headers: response.headers,
        body: yield* Effect.promise(() => response.text()),
      };
    });

  return { handle, fetch, call, respond, lines };
});

const authorized = (extra: Readonly<Record<string, string>> = {}) => ({
  authorization: `Bearer ${token}`,
  ...extra,
});

const get = (path: string, headers: Readonly<Record<string, string>> = authorized()) =>
  new Request(`${baseUrl}${path}`, { headers });

/** A JSON request, its body written out, so a malformed one can be sent as well. */
const send = (
  method: string,
  path: string,
  body: string,
  headers: Readonly<Record<string, string>> = authorized(),
) =>
  new Request(`${baseUrl}${path}`, {
    method,
    body,
    headers: { "content-type": "application/json", ...headers },
  });

describe("contacts", () => {
  it.effect("creates a contact from the normalized payload and answers it with 201", () =>
    Effect.gen(function* () {
      const calls: Array<ReadonlyArray<unknown>> = [];

      const { call, respond } = yield* api({
        audience: { createContact: recording(calls, undefined) },
      });

      const created = yield* call((client) =>
        client.contacts.create({ payload: { email: "SAM@Example.COM", name: " Sam " } }),
      );

      expect(created).toMatchObject({ email: "SAM@example.com", name: "Sam" });
      expect(calls).toStrictEqual([[created]]);
      expect((yield* respond(send("POST", "/contacts", `{"email":"${email}"}`))).status).toBe(201);
    }),
  );

  it.effect("lists a page, passing the default page size and the cursor", () =>
    Effect.gen(function* () {
      const calls: Array<ReadonlyArray<unknown>> = [];
      const cursor = `${createdAt}#${contactId}`;

      const { call } = yield* api({
        audience: { listContacts: recording(calls, { items: [contact], nextCursor: cursor }) },
      });

      const page = yield* call((client) => client.contacts.list({ query: {} }));
      yield* call((client) => client.contacts.list({ query: { limit: 7, cursor } }));

      expect(page).toStrictEqual({ items: [contact], nextCursor: cursor });
      expect(calls).toStrictEqual([
        [25, undefined],
        [7, cursor],
      ]);
    }),
  );

  // `/contacts/by-email` is a static segment, so it is a lookup rather than an identifier.
  it.effect("finds a contact by address", () =>
    Effect.gen(function* () {
      const calls: Array<ReadonlyArray<unknown>> = [];
      const { call } = yield* api({ audience: { getContactByEmail: recording(calls, contact) } });

      const found = yield* call((client) =>
        client.contacts.getByEmail({ query: { email: "Sam@EXAMPLE.com" } }),
      );

      expect(found).toStrictEqual(contact);
      expect(calls).toStrictEqual([["Sam@example.com"]]);
    }),
  );

  it.effect("gets, updates and removes a contact by its identifier", () =>
    Effect.gen(function* () {
      const calls: Array<ReadonlyArray<unknown>> = [];
      const renamed = { ...contact, name: "Sam" };

      const { call, respond } = yield* api({
        audience: {
          getContact: recording(calls, contact),
          updateContact: recording(calls, renamed),
          deleteContact: recording(calls, undefined),
        },
      });

      expect(
        yield* call((client) => client.contacts.get({ params: { id: contactId } })),
      ).toStrictEqual(contact);
      expect(
        yield* call((client) =>
          client.contacts.update({ params: { id: contactId }, payload: { name: "Sam" } }),
        ),
      ).toStrictEqual(renamed);
      expect(
        (yield* respond(
          new Request(`${baseUrl}/contacts/${contactId}`, {
            method: "DELETE",
            headers: authorized(),
          }),
        )).status,
      ).toBe(204);
      expect(calls).toStrictEqual([[contactId], [contactId, { name: "Sam" }], [contactId]]);
    }),
  );
});

// ADR-0022: the contract rejects fields it does not declare. The declared errors keep their status
// under the same annotation, which the "public errors" cases prove.
describe("undeclared fields", () => {
  it.effect("answers 400 to a payload with a field the contract does not declare", () =>
    Effect.gen(function* () {
      const { respond } = yield* api();

      const { status } = yield* respond(
        send("POST", "/contacts", `{"email":"${email}","naem":"Sam"}`),
      );

      expect(status).toBe(400);
    }),
  );

  it.effect("answers 400 to a query parameter the contract does not declare", () =>
    Effect.gen(function* () {
      const { respond } = yield* api();

      expect((yield* respond(get("/contacts?limit=5&lmit=7"))).status).toBe(400);
    }),
  );
});

describe("lists", () => {
  it.effect("creates, gets, lists, renames and removes a list", () =>
    Effect.gen(function* () {
      const calls: Array<ReadonlyArray<unknown>> = [];
      const renamed = { ...list, name: "Monthly" };

      const { call } = yield* api({
        audience: {
          createList: recording(calls, undefined),
          getList: recording(calls, list),
          listLists: recording(calls, { items: [list] }),
          renameList: recording(calls, renamed),
          deleteList: recording(calls, undefined),
        },
      });

      const created = yield* call((client) =>
        client.lists.create({
          payload: { name: " Weekly ", kind: "topic", category: "marketing" },
        }),
      );

      expect(created.name).toBe("Weekly");
      expect(yield* call((client) => client.lists.get({ params: { id: listId } }))).toStrictEqual(
        list,
      );
      expect(yield* call((client) => client.lists.list({ query: {} }))).toStrictEqual({
        items: [list],
      });
      expect(
        yield* call((client) =>
          client.lists.update({ params: { id: listId }, payload: { name: "Monthly" } }),
        ),
      ).toStrictEqual(renamed);
      yield* call((client) => client.lists.remove({ params: { id: listId } }));

      expect(calls).toStrictEqual([
        [created],
        [listId],
        [25, undefined],
        [listId, "Monthly"],
        [listId],
      ]);
    }),
  );

  // ADR-0048: a segment takes its topic's category, so an opt-out from it is judged as the topic's.
  it.effect("creates a segment with its topic's category, and refuses one naming no topic", () =>
    Effect.gen(function* () {
      const created: Array<Schemas.ContactList> = [];
      const topic = { ...list, category: "product" as const };

      const segmenting = (getTopic: AudienceOperations["getTopic"]) =>
        api({
          audience: {
            getTopic,
            createList: (segment) =>
              Effect.sync(() => {
                created.push(segment);
              }),
          },
        }).pipe(
          Effect.flatMap(({ call }) =>
            call((client) =>
              client.lists.create({
                payload: { name: "Launch buyers", kind: "segment", topicId: listId },
              }),
            ),
          ),
        );

      const segment = yield* segmenting(() => Effect.succeed(topic));
      const refused = yield* Effect.flip(segmenting(() => Effect.fail(new Errors.TopicNotFound())));

      expect(segment).toMatchObject({ kind: "segment", category: "product", topicId: listId });
      expect(created).toStrictEqual([segment]);
      expect(refused).toStrictEqual(new Errors.TopicNotFound());
    }),
  );

  it.effect("lists, adds and removes members, and imports contacts", () =>
    Effect.gen(function* () {
      const calls: Array<ReadonlyArray<unknown>> = [];
      const imported = { contacts: [{ email, contactId, member: true }] };

      const { call } = yield* api({
        audience: {
          listMembers: recording(calls, {
            list,
            page: { items: [contact], nextCursor: contactId },
          }),
          addMember: recording(calls, undefined),
          removeMember: recording(calls, undefined),
          importContacts: recording(calls, imported),
        },
      });

      expect(
        yield* call((client) =>
          client.lists.listMembers({ params: { listId }, query: { cursor: contactId } }),
        ),
      ).toStrictEqual({ items: [contact], nextCursor: contactId });
      yield* call((client) => client.lists.addContact({ params: { listId, contactId } }));
      yield* call((client) => client.lists.removeContact({ params: { listId, contactId } }));
      expect(
        yield* call((client) =>
          client.lists.import({ params: { listId }, payload: { contacts: [{ email }] } }),
        ),
      ).toStrictEqual(imported);

      expect(calls[0]).toStrictEqual([listId, 25, contactId]);
      expect(calls[1]?.slice(0, 2)).toStrictEqual([listId, contactId]);
      expect(calls[2]).toStrictEqual([listId, contactId]);
      expect(calls[3]?.[0]).toBe(listId);
    }),
  );

  // ADR-0046: an import records no basis nobody named.
  it.effect("imports evidence only with its basis, and an account holder's with no wording", () =>
    Effect.gen(function* () {
      const calls: Array<ReadonlyArray<unknown>> = [];

      const { respond } = yield* api({
        audience: { importContacts: recording(calls, { contacts: [] }) },
      });

      const importing = (consent: Readonly<Record<string, string>>) =>
        respond(
          send(
            "POST",
            `/lists/${listId}/contacts`,
            JSON.stringify({ contacts: [{ email }], consent }),
          ),
        );

      const unnamed = yield* importing({ source: "Sign-up", wording: "Send me updates." });
      const holders = yield* importing({ basis: "accountHolder", source: "Account sign-up" });

      const worded = yield* importing({
        basis: "accountHolder",
        source: "Account sign-up",
        wording: "Nothing was shown.",
      });

      expect([unnamed.status, holders.status, worded.status]).toStrictEqual([400, 200, 400]);
      expect(calls.map((call) => call[3])).toStrictEqual([
        { basis: "accountHolder", source: "Account sign-up" },
      ]);
    }),
  );
});

describe("campaigns", () => {
  it.effect("creates a draft on a list that exists and answers it with 201", () =>
    Effect.gen(function* () {
      const calls: Array<ReadonlyArray<unknown>> = [];

      const { call } = yield* api({
        audience: { getList: recording(calls, list) },
        campaigns: { createCampaign: recording(calls, undefined) },
      });

      const created = yield* call((client) =>
        client.campaigns.create({
          payload: {
            listId,
            subject: "Release notes",
            text: campaign.text,
            filter: { plan: "pro" },
          },
        }),
      );

      expect(created).toMatchObject({
        listId,
        subject: "Release notes",
        filter: { plan: "pro" },
        submission: { state: "draft" },
      });
      expect(calls).toStrictEqual([[listId], [created]]);
    }),
  );

  it.effect("lists summaries and gets a whole campaign", () =>
    Effect.gen(function* () {
      const { text: _text, ...summary } = campaign;

      const { call } = yield* api({
        campaigns: {
          listCampaigns: () => Effect.succeed({ items: [summary] }),
          getCampaign: () => Effect.succeed(campaign),
        },
      });

      expect(yield* call((client) => client.campaigns.list({ query: {} }))).toStrictEqual({
        items: [summary],
      });
      expect(
        yield* call((client) => client.campaigns.get({ params: { id: campaignId } })),
      ).toStrictEqual(campaign);
    }),
  );

  it.effect("pages a campaign's openers by the cursor it was given", () =>
    Effect.gen(function* () {
      const calls: Array<ReadonlyArray<unknown>> = [];

      const opener = {
        contactId,
        email: "user@example.com",
        copy: "default",
        firstOpenedAt: "2026-09-11T10:05:00.000Z",
        opens: 2,
      };

      const { call } = yield* api({
        campaigns: { listOpeners: recording(calls, { items: [opener], nextCursor: contactId }) },
      });

      expect(
        yield* call((client) =>
          client.campaigns.opens({ params: { id: campaignId }, query: { cursor: contactId } }),
        ),
      ).toStrictEqual({ items: [opener], nextCursor: contactId });
      expect(calls).toStrictEqual([[campaignId, contactId]]);
    }),
  );

  it.effect("edits a draft and deletes one", () =>
    Effect.gen(function* () {
      const calls: Array<ReadonlyArray<unknown>> = [];

      const { call } = yield* api({
        campaigns: {
          getCampaign: () => Effect.succeed(campaign),
          getCampaignControl: () => Effect.succeed(draft),
          updateDraft: recording(calls, undefined),
          deleteDraft: recording(calls, undefined),
        },
      });

      const edited = yield* call((client) =>
        client.campaigns.update({ params: { id: campaignId }, payload: { subject: "New" } }),
      );

      yield* call((client) => client.campaigns.remove({ params: { id: campaignId } }));

      expect(edited).toStrictEqual(campaign);
      expect(calls).toStrictEqual([[campaignId, { subject: "New" }], [campaignId]]);
    }),
  );

  it.effect("sets, reads and removes one variant under its path's key", () =>
    Effect.gen(function* () {
      const calls: Array<ReadonlyArray<unknown>> = [];
      const half = { percent: 50, subject: "Half", text: `Split copy${footer}` };

      const { call } = yield* api({
        campaigns: {
          getCampaign: () => Effect.succeed(campaign),
          getVariant: (_id, key) => Effect.succeed({ key, ...half }),
          setVariant: recording(calls, undefined),
          removeVariant: recording(calls, undefined),
        },
      });

      const params = { id: campaignId, key: "half" };

      expect(
        yield* call((client) => client.campaigns.setVariant({ params, payload: half })),
      ).toStrictEqual(campaign);
      expect(yield* call((client) => client.campaigns.getVariant({ params }))).toStrictEqual({
        key: "half",
        ...half,
      });
      expect(yield* call((client) => client.campaigns.removeVariant({ params }))).toStrictEqual(
        campaign,
      );
      expect(calls).toStrictEqual([
        [campaignId, "half", half],
        [campaignId, "half"],
      ]);
    }),
  );

  it.effect.each([
    [new Errors.TooManyVariants({ limit: Schemas.maxVariants }), 422],
    [new Errors.SplitOverfull({ percent: 101 }), 422],
    [new Errors.DraftChanged(), 409],
  ] as const)("answers a refused variant as %s", ([refusal, status]) =>
    Effect.gen(function* () {
      const { respond } = yield* api({ campaigns: { setVariant: () => Effect.fail(refusal) } });

      const response = yield* respond(
        send(
          "PUT",
          `/campaigns/${campaignId}/variants/half`,
          JSON.stringify({ percent: 50, subject: "Half", text: `Split copy${footer}` }),
        ),
      );

      expect(response.status).toBe(status);
    }),
  );

  it.effect("sends a test copy and reports each recipient's outcome", () =>
    Effect.gen(function* () {
      const sent: Array<string> = [];

      const { call } = yield* api({
        audience: {
          getList: () => Effect.succeed(list),
          addressStatus: () => Effect.succeed("mailable" as const),
        },
        campaigns: {
          getSummary: () => Effect.succeed(campaign),
          getBody: () => Effect.succeed({ text: campaign.text }),
        },
        guard: {
          current: Effect.succeed({ limit: 14 }),
          recent: recentNotRead,
          slot: () => Effect.succeed(Duration.zero),
        },
        mailer: {
          send: (recipient) =>
            Effect.sync(() => {
              sent.push(recipient);

              return `message-${sent.length}`;
            }),
        },
      });

      const result = yield* call((client) =>
        client.campaigns.test({ params: { id: campaignId }, payload: { to: [email] } }),
      );

      expect(result).toStrictEqual({
        recipients: [{ email, outcome: "accepted", messageId: "message-1" }],
      });
      expect(sent).toStrictEqual([email]);
    }),
  );

  // Live: the server mints the expiry on the real clock, so "now" here must be the real clock too.
  it.live("links to a preview that names the campaign, reading only its control item", () =>
    Effect.gen(function* () {
      const { call } = yield* api({
        campaigns: { getCampaignControl: () => Effect.succeed(draft) },
      });

      const link = yield* call((client) =>
        client.campaigns.preview({ params: { id: campaignId } }),
      );

      const previewToken = link.url.replace("https://preview.example/previews/", "");

      expect(link.url.startsWith("https://preview.example/previews/v1.")).toBe(true);
      expect(
        verifyPreviewToken(
          Redacted.make(previewKey),
          previewToken,
          Math.floor((yield* Clock.currentTimeMillis) / 1000),
        ),
      ).toStrictEqual(Option.some(campaignId));
    }),
  );

  it.effect.each([
    ["send", draft],
    [
      "resume",
      { state: "paused", runToken, startedAt: createdAt, pausedReason: "manual" } as const,
    ],
  ] as const)("%ss by starting a queued run and waking it", ([command, control]) =>
    Effect.gen(function* () {
      const wakes: Array<ReadonlyArray<unknown>> = [];
      const runs: Array<ReadonlyArray<unknown>> = [];

      const queued: Schemas.Campaign = {
        ...campaign,
        submission: { state: "queued", queuedAt: createdAt },
      };

      const { call } = yield* api({
        campaigns: {
          getCampaignControl: () => Effect.succeed(control),
          newRun: recording(runs, undefined),
          getCampaign: () => Effect.succeed(queued),
        },
        wake: { enqueue: recording(wakes, undefined) },
      });

      const answered = yield* call((client) =>
        client.campaigns[command]({ params: { id: campaignId } }),
      );

      expect(answered).toStrictEqual(queued);
      expect(runs[0]?.slice(0, 2)).toStrictEqual([
        campaignId,
        { state: control.state, runToken: control.runToken },
      ]);
      expect(wakes).toStrictEqual([[campaignId, runs[0]?.[2]]]);
    }),
  );

  it.effect("schedules a run under a new token for the requested instant", () =>
    Effect.gen(function* () {
      const schedules: Array<ReadonlyArray<unknown>> = [];
      const runs: Array<ReadonlyArray<unknown>> = [];
      const sendAt = "2099-06-01T09:00:00.000Z";

      const { call } = yield* api({
        campaigns: {
          getCampaignControl: () => Effect.succeed(draft),
          newRun: recording(runs, undefined),
          getCampaign: () => Effect.succeed(campaign),
        },
        schedule: { create: recording(schedules, undefined) },
      });

      yield* call((client) =>
        client.campaigns.schedule({ params: { id: campaignId }, payload: { sendAt } }),
      );

      expect(schedules).toStrictEqual([[campaignId, runs[0]?.[2], sendAt]]);
    }),
  );

  it.effect("cancels a scheduled run", () =>
    Effect.gen(function* () {
      const cancels: Array<ReadonlyArray<unknown>> = [];

      const { call } = yield* api({
        campaigns: {
          getCampaignControl: () => Effect.succeed({ state: "scheduled", runToken } as const),
          cancelCampaign: recording(cancels, undefined),
          getCampaign: () => Effect.succeed(campaign),
        },
      });

      expect(
        yield* call((client) => client.campaigns.cancel({ params: { id: campaignId } })),
      ).toStrictEqual(campaign);
      expect(cancels).toStrictEqual([[campaignId, { state: "scheduled", runToken }]]);
    }),
  );
});

describe("addresses", () => {
  it.effect("reports an address's status and unsuppresses it", () =>
    Effect.gen(function* () {
      const calls: Array<ReadonlyArray<unknown>> = [];
      const notListed = Effect.fail(new sesv2.NotFoundException({ message: "not listed" }));

      const { call } = yield* api({
        audience: {
          addressRecord: recording(calls, record),
          unsuppress: recording(calls, undefined),
        },
        suppression: {
          getSuppressedDestination: () => notListed,
          deleteSuppressedDestination: () => notListed,
        },
      });

      expect(yield* call((client) => client.addresses.status({ query: { email } }))).toStrictEqual(
        record,
      );
      expect(
        yield* call((client) => client.addresses.unsuppress({ payload: { email } })),
      ).toStrictEqual(record);
      expect(calls).toStrictEqual([[email], [email], [email]]);
    }),
  );
});

describe("keys", () => {
  it.effect("creates a key, shows it once, and stores only its secret's hash", () =>
    Effect.gen(function* () {
      const stored: Array<StoredApiKey> = [];

      const { call } = yield* api({
        keys: {
          createKey: (key) =>
            Effect.sync(() => {
              stored.push(key);
            }),
        },
      });

      const created = yield* call((client) =>
        client.keys.create({ payload: { name: " Website ", lists: [listId], confirmUrl } }),
      );

      const [prefix, id, secret = ""] = created.key.split(".");
      const { key: _key, ...listed } = created;

      expect(listed).toMatchObject({ name: "Website", lists: [listId], confirmUrl });
      expect([prefix, id]).toStrictEqual(["emk", created.id]);
      expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(stored).toStrictEqual([
        { ...listed, secretHash: createHash("sha256").update(secret).digest("hex") },
      ]);
    }),
  );

  it.effect(
    "answers 201 for a created key with or without a confirm page, and 400 for one that is not https or a list named twice",
    () =>
      Effect.gen(function* () {
        const { respond } = yield* api({ keys: { createKey: () => Effect.void } });

        const payload = (url: string) =>
          JSON.stringify({ name: "Website", lists: [listId], confirmUrl: url });

        expect((yield* respond(send("POST", "/keys", payload(confirmUrl)))).status).toBe(201);
        expect(
          (yield* respond(send("POST", "/keys", JSON.stringify({ name: "Site", lists: [listId] }))))
            .status,
        ).toBe(201);
        expect(
          (yield* respond(send("POST", "/keys", payload("http://www.example.com/confirm")))).status,
        ).toBe(400);
        expect((yield* respond(send("POST", "/keys", payload("/confirm")))).status).toBe(400);

        const twice = `{"name":"Website","lists":["${listId}","${listId}"],"confirmUrl":"${confirmUrl}"}`;

        expect((yield* respond(send("POST", "/keys", twice))).status).toBe(400);
      }),
  );

  it.effect("lists the keys and revokes one, answering 404 for a key that is not there", () =>
    Effect.gen(function* () {
      const calls: Array<ReadonlyArray<unknown>> = [];

      const { call, respond } = yield* api({
        keys: {
          listKeys: recording(calls, [apiKey]),
          revokeKey: (id) =>
            id === keyId
              ? recording(calls, undefined)(id)
              : Effect.fail(new Errors.ApiKeyNotFound()),
        },
      });

      const revoke = (id: string) =>
        respond(new Request(`${baseUrl}/keys/${id}`, { method: "DELETE", headers: authorized() }));

      expect(yield* call((client) => client.keys.list())).toStrictEqual([apiKey]);
      expect((yield* revoke(keyId)).status).toBe(204);
      expect((yield* revoke(contactId)).status).toBe(404);
      expect(calls).toStrictEqual([[], [keyId]]);
    }),
  );
});

describe("subscriptions", () => {
  const scoped = { authorization: `Bearer ${scopedKey}` };

  const subscribing = (
    fields: { readonly listId?: string; readonly consent?: object | undefined } = {},
  ) =>
    send(
      "POST",
      "/subscriptions",
      JSON.stringify({
        listId,
        email,
        consent: { source: "Website footer", wording: "Send me the newsletter." },
        ip: "203.0.113.7",
        ...fields,
      }),
      scoped,
    );

  const signUp = (
    state: SubscriptionState,
    requestSubscription: AudienceOperations["requestSubscription"] = () => Effect.void,
  ): Stubs => ({
    audience: {
      subscriptionState: () => Effect.succeed({ list, state }),
      requestSubscription,
    },
    guard: {
      current: Effect.die(new Error("A sign-up reads the recent allowance, not the current one")),
      recent: Effect.succeed({ limit: 14 }),
      slot: () => Effect.succeed(Duration.zero),
    },
    mailer: { send: () => Effect.succeed("message-1") },
  });

  it.effect(
    "answers a sign-up with 202 when the mail went out and 200 when already subscribed",
    () =>
      Effect.gen(function* () {
        const sent = yield* api(signUp(SubscriptionState.NotSubscribed()));
        const already = yield* api(signUp(SubscriptionState.Subscribed()));

        const accepted = yield* sent.respond(subscribing());
        const repeated = yield* already.respond(subscribing());

        expect([accepted.status, accepted.body]).toStrictEqual([
          202,
          `{"_tag":"ConfirmationSent"}`,
        ]);
        expect([repeated.status, repeated.body]).toStrictEqual([
          200,
          `{"_tag":"AlreadySubscribed"}`,
        ]);
      }),
  );

  it.effect.each([
    [
      "a list outside the key",
      signUp(SubscriptionState.NotSubscribed()),
      { listId: campaignId },
      403,
      "Forbidden",
    ],
    [
      "an undeliverable address",
      signUp(SubscriptionState.Undeliverable({ reason: "suppressed" })),
      {},
      422,
      "AddressUndeliverable",
    ],
    [
      "a sign-up within the hour",
      signUp(SubscriptionState.NotSubscribed(), () =>
        Effect.fail(new Errors.ConfirmationRecentlySent({ retryAfter: createdAt })),
      ),
      {},
      429,
      "ConfirmationRecentlySent",
    ],
    [
      "a sign-up without consent",
      signUp(SubscriptionState.NotSubscribed()),
      { consent: undefined },
      400,
      undefined,
    ],
  ] as const)("answers %s with its status and tag", ([_label, stubs, fields, status, tag]) =>
    Effect.gen(function* () {
      const { respond } = yield* api(stubs);
      const response = yield* respond(subscribing(fields));

      expect(response.status).toBe(status);

      if (tag !== undefined) {
        expect(response.body).toContain(`"_tag":"${tag}"`);
      }
    }),
  );

  /** A sign-up through a key stored without a confirm page: single opt-in. */
  const signUpDirectly = (
    state: SubscriptionState,
    signedUpTo: Schemas.ContactList = list,
  ): Stubs => {
    const { confirmUrl: _, ...singleKey } = storedKey;

    return {
      keys: { getKey: () => Effect.succeed(singleKey) },
      audience: {
        subscriptionState: () => Effect.succeed({ list: signedUpTo, state }),
        subscribeDirectly: () => Effect.void,
      },
    };
  };

  it.effect.each([
    [
      "a new subscriber",
      SubscriptionState.NotSubscribed(),
      {},
      201,
      `{"_tag":"Subscribed","listId":"${listId}"}`,
    ],
    [
      "an address that left the list, on consent",
      SubscriptionState.OptedOut({ left }),
      {},
      201,
      `{"_tag":"Subscribed","listId":"${listId}"}`,
    ],
    [
      "an existing customer who left the list",
      SubscriptionState.OptedOut({ left }),
      { consent: { basis: "existingCustomer", source: "Checkout", wording: "Updates follow." } },
      409,
      `{"_tag":"AddressOptedOut","email":"${email}"}`,
    ],
    [
      "an account holder who left the list",
      SubscriptionState.OptedOut({ left }),
      { consent: { basis: "accountHolder", source: "Account sign-up" } },
      409,
      `{"_tag":"AddressOptedOut","email":"${email}"}`,
    ],
  ] as const)(
    "answers a single opt-in sign-up of %s with its status and body",
    ([_label, state, fields, status, body]) =>
      Effect.gen(function* () {
        const { respond } = yield* api(signUpDirectly(state));
        const response = yield* respond(subscribing(fields));

        expect([response.status, response.body]).toStrictEqual([status, body]);
      }),
  );

  // ADR-0048: a segment is the operator's selection, so no sign-up to it lifts its topic's opt-out.
  it.effect("refuses a consent sign-up to a segment of a topic the address left", () =>
    Effect.gen(function* () {
      const segment: Schemas.ContactList = {
        ...list,
        kind: "segment",
        topicId: campaignId,
      };

      const { respond } = yield* api(signUpDirectly(SubscriptionState.OptedOut({ left }), segment));

      const response = yield* respond(subscribing());

      expect([response.status, response.body]).toStrictEqual([
        409,
        `{"_tag":"AddressOptedOut","email":"${email}"}`,
      ]);
    }),
  );

  it.effect("reads a sign-up without basis or IP as consent, and the other bases as named", () =>
    Effect.gen(function* () {
      const subscriptions: Array<DirectSubscription> = [];
      const { confirmUrl: _, ...singleKey } = storedKey;

      const { respond } = yield* api({
        keys: { getKey: () => Effect.succeed(singleKey) },
        audience: {
          subscriptionState: () =>
            Effect.succeed({ list, state: SubscriptionState.NotSubscribed() }),
          subscribeDirectly: (subscription) =>
            Effect.sync(() => {
              subscriptions.push(subscription);
            }),
        },
      });

      const signingUp = (consent: typeof Schemas.SignUpBasis.Encoded) =>
        respond(send("POST", "/subscriptions", JSON.stringify({ listId, email, consent }), scoped));

      const consented = yield* signingUp({ source: "Settings", wording: "Send me updates." });

      const customer = yield* signingUp({
        basis: "existingCustomer",
        source: "Checkout",
        wording: "We will send you updates; object at any time.",
      });

      const holder = yield* signingUp({ basis: "accountHolder", source: "Account sign-up" });

      // ADR-0046: an account holder was shown nothing, so a wording is refused, not dropped.
      const worded = yield* respond(
        send(
          "POST",
          "/subscriptions",
          JSON.stringify({
            listId,
            email,
            consent: { basis: "accountHolder", source: "Account sign-up", wording: "Updates." },
          }),
          scoped,
        ),
      );

      expect([consented.status, customer.status, holder.status, worded.status]).toStrictEqual([
        201, 201, 201, 400,
      ]);
      expect(subscriptions.map((subscription) => subscription.ip)).toStrictEqual([
        undefined,
        undefined,
        undefined,
      ]);
      expect(subscriptions.map((subscription) => subscription.consent)).toStrictEqual([
        { basis: "consent", source: "Settings", wording: "Send me updates." },
        {
          basis: "existingCustomer",
          source: "Checkout",
          wording: "We will send you updates; object at any time.",
        },
        { basis: "accountHolder", source: "Account sign-up" },
      ]);
    }),
  );

  it.effect("answers a status read with the state, and 403 for a list outside the key", () =>
    Effect.gen(function* () {
      const { respond } = yield* api({
        audience: {
          subscriptionState: () =>
            Effect.succeed({ list, state: SubscriptionState.OptedOut({ left }) }),
        },
      });

      const reading = (target: string) =>
        respond(
          send("POST", "/subscriptions/status", JSON.stringify({ listId: target, email }), scoped),
        );

      const read = yield* reading(listId);
      const refused = yield* reading(campaignId);

      expect([read.status, read.body]).toStrictEqual([200, `{"status":"optedOut"}`]);
      expect([refused.status, refused.body]).toStrictEqual([403, `{"_tag":"Forbidden"}`]);
    }),
  );

  it.effect("opts out with 204, and answers 403 for a list outside the key", () =>
    Effect.gen(function* () {
      const calls: Array<ReadonlyArray<unknown>> = [];

      const { respond } = yield* api({ audience: { optOut: recording(calls, undefined) } });

      const optingOut = (target: string) =>
        respond(
          send("POST", "/subscriptions/opt-out", JSON.stringify({ listId: target, email }), scoped),
        );

      const done = yield* optingOut(listId);
      const refused = yield* optingOut(campaignId);

      expect([done.status, done.body]).toStrictEqual([204, ""]);
      expect([refused.status, refused.body]).toStrictEqual([403, `{"_tag":"Forbidden"}`]);
      expect(calls).toStrictEqual([[{ email, listId }]]);
    }),
  );

  it.effect("confirms a link with 200, and answers 404 to one that does not work", () =>
    Effect.gen(function* () {
      const token = `${email}.${listId}.${keySecret}`;

      const { respond } = yield* api({
        audience: {
          confirmSubscription: (confirmation) =>
            confirmation.secretHash === storedKey.secretHash
              ? Effect.succeed(confirmation.listId)
              : Effect.fail(new Errors.ConfirmationNotFound()),
        },
      });

      const confirming = (presented: string) =>
        respond(
          send(
            "POST",
            "/subscriptions/confirm",
            JSON.stringify({ token: presented, ip: "203.0.113.8" }),
            scoped,
          ),
        );

      const confirmed = yield* confirming(token);
      const refused = yield* confirming(`${email}.${listId}.${"x".repeat(43)}`);

      expect([confirmed.status, confirmed.body]).toStrictEqual([
        200,
        `{"_tag":"Subscribed","listId":"${listId}"}`,
      ]);
      expect([refused.status, refused.body]).toStrictEqual([
        404,
        `{"_tag":"ConfirmationNotFound"}`,
      ]);
    }),
  );

  it.effect("decodes both answers through the typed client, holding the scoped key", () =>
    Effect.gen(function* () {
      const { call } = yield* api(signUp(SubscriptionState.NotSubscribed()));

      const answer = yield* call(
        (client) =>
          client.subscriptions.subscribe({
            payload: {
              listId,
              email,
              consent: {
                basis: "consent",
                source: "Website footer",
                wording: "Send me the newsletter.",
              },
              ip: "203.0.113.7",
            },
          }),
        scopedKey,
      );

      expect(answer).toStrictEqual(Schemas.ConfirmationSent.make({}));
    }),
  );
});

describe("public errors", () => {
  const conflict = { state: "sending", runToken, startedAt: createdAt } as const;

  const cases = [
    {
      error: "ContactNotFound",
      status: 404,
      request: () => get(`/contacts/${contactId}`),
      stubs: { audience: { getContact: () => Effect.fail(new Errors.ContactNotFound()) } },
    },
    {
      error: "ListNotFound",
      status: 404,
      request: () => get(`/lists/${listId}`),
      stubs: { audience: { getList: () => Effect.fail(new Errors.ListNotFound()) } },
    },
    {
      error: "CampaignNotFound",
      status: 404,
      request: () => get(`/campaigns/${campaignId}`),
      stubs: { campaigns: { getCampaign: () => Effect.fail(new Errors.CampaignNotFound()) } },
    },
    {
      error: "EmailAlreadyUsed",
      status: 409,
      request: () => send("POST", "/contacts", `{"email":"${email}"}`),
      stubs: {
        audience: { createContact: () => Effect.fail(new Errors.EmailAlreadyUsed({ email })) },
      },
    },
    {
      error: "AddressOptedOut",
      status: 409,
      request: () => send("PATCH", `/contacts/${contactId}`, '{"email":"elsewhere@example.com"}'),
      stubs: {
        audience: { updateContact: () => Effect.fail(new Errors.AddressOptedOut({ email })) },
      },
    },
    {
      error: "ContactChanged",
      status: 409,
      request: () => send("PATCH", `/contacts/${contactId}`, '{"name":"Sam"}'),
      stubs: { audience: { updateContact: () => Effect.fail(new Errors.ContactChanged()) } },
    },
    {
      error: "CampaignStateConflict",
      status: 409,
      request: () => send("POST", `/campaigns/${campaignId}/cancel`, "{}"),
      stubs: { campaigns: { getCampaignControl: () => Effect.succeed(conflict) } },
    },
    {
      error: "SendAtNotInFuture",
      status: 409,
      request: () =>
        // The test clock starts at the epoch, so this instant is now, and not in the future.
        send("POST", `/campaigns/${campaignId}/schedule`, '{"sendAt":"1970-01-01T00:00:00.000Z"}'),
      stubs: {
        campaigns: { getCampaignControl: () => Effect.succeed(draft) },
      },
    },
    {
      error: "InvalidTemplate",
      status: 422,
      request: () =>
        send("POST", "/campaigns", JSON.stringify({ listId, subject: "News", text: "No link" })),
      stubs: {},
    },
    {
      error: "SendingPaused",
      status: 503,
      request: () => send("POST", `/campaigns/${campaignId}/test`, `{"to":["${email}"]}`),
      stubs: {
        audience: { getList: () => Effect.succeed(list) },
        campaigns: {
          getSummary: () => Effect.succeed(campaign),
          getBody: () => Effect.succeed({ text: campaign.text }),
        },
        guard: {
          current: Effect.succeed({ limit: 14, refusal: "reputation" as const }),
          recent: recentNotRead,
          slot: notExercised("SendGuard.slot"),
        },
      },
    },
  ] as const;

  it.effect.each(cases)("answers $error with $status and its tag, and logs nothing", (entry) =>
    Effect.gen(function* () {
      const { respond, lines } = yield* api(entry.stubs);
      const { status, body } = yield* respond(entry.request());

      expect(status).toBe(entry.status);
      expect(body).toContain(`"_tag":"${entry.error}"`);
      expect(lines).toStrictEqual([]);
    }),
  );
});

describe("failure reporting", () => {
  const unavailable = { failure: "ThrottlingException" } as const;

  const cases = [
    {
      error: "StorageUnavailable",
      operation: "listContacts",
      failure: "ThrottlingException",
      request: () => get("/contacts"),
      stubs: {
        audience: {
          listContacts: () =>
            Effect.fail(
              new Errors.StorageUnavailable({ operation: "listContacts", ...unavailable }),
            ),
        },
      },
    },
    {
      error: "EmailServiceUnavailable",
      operation: "getSuppressedDestination",
      failure: "TooManyRequestsException",
      request: () => get(`/addresses/status?email=${email}`),
      stubs: {
        audience: { addressRecord: () => Effect.succeed(record) },
        suppression: {
          getSuppressedDestination: () =>
            Effect.fail(new sesv2.TooManyRequestsException({ message: "slow" })),
        },
      },
    },
    {
      error: "QueueUnavailable",
      operation: "dispatch",
      failure: "ThrottlingException",
      request: () => send("POST", `/campaigns/${campaignId}/send`, "{}"),
      stubs: {
        campaigns: {
          getCampaignControl: () => Effect.succeed(draft),
          newRun: () => Effect.void,
        },
        wake: {
          enqueue: () =>
            Effect.fail(new Errors.QueueUnavailable({ operation: "dispatch", ...unavailable })),
        },
      },
    },
    {
      error: "SchedulerUnavailable",
      operation: "schedule",
      failure: "ThrottlingException",
      request: () =>
        send("POST", `/campaigns/${campaignId}/schedule`, '{"sendAt":"2099-06-01T09:00:00.000Z"}'),
      stubs: {
        campaigns: {
          getCampaignControl: () => Effect.succeed(draft),
          newRun: () => Effect.void,
        },
        schedule: {
          create: () =>
            Effect.fail(new Errors.SchedulerUnavailable({ operation: "schedule", ...unavailable })),
        },
      },
    },
    {
      error: "AlarmsUnavailable",
      operation: "describeAlarms",
      failure: "ThrottlingException",
      request: () => send("POST", `/campaigns/${campaignId}/test`, `{"to":["${email}"]}`),
      stubs: {
        audience: { getList: () => Effect.succeed(list) },
        campaigns: {
          getSummary: () => Effect.succeed(campaign),
          getBody: () => Effect.succeed({ text: campaign.text }),
        },
        guard: {
          current: Effect.fail(
            new Errors.AlarmsUnavailable({ operation: "describeAlarms", ...unavailable }),
          ),
          recent: recentNotRead,
          slot: notExercised("SendGuard.slot"),
        },
      },
    },
  ] as const;

  it.effect.each(cases)(
    "answers $error with 503 and its tag, and logs it once with its operation and failure",
    (entry) =>
      Effect.gen(function* () {
        const { respond, lines } = yield* api(entry.stubs);
        const { status, body } = yield* respond(entry.request());

        expect(status).toBe(503);
        expect(body).toContain(`"_tag":"${entry.error}"`);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain(`"error": "${entry.error}"`);
        expect(lines[0]).toContain(`"operation": "${entry.operation}"`);
        expect(lines[0]).toContain(`"failure": "${entry.failure}"`);
      }),
  );

  it.effect("answers a defect with an empty 500 and logs one line without the payload", () =>
    Effect.gen(function* () {
      const { respond, lines } = yield* api({
        audience: { getContact: () => Effect.die(new Error(`decode failed for ${email}`)) },
      });

      const { status, body } = yield* respond(get(`/contacts/${contactId}`));

      expect(status).toBe(500);
      expect(body).toBe("");
      expect(lines).toHaveLength(1);
      expect(lines.join("\n")).not.toContain(email);
    }),
  );

  it.effect("answers an authenticated malformed request 400 and logs nothing", () =>
    Effect.gen(function* () {
      const { respond, lines } = yield* api();
      const { status } = yield* respond(send("POST", "/contacts", '{"email":"no-at-sign"}'));

      expect(status).toBe(400);
      expect(lines).toEqual([]);
    }),
  );

  it.effect("keeps the router's 404 for an unknown path and logs nothing", () =>
    Effect.gen(function* () {
      const { respond, lines } = yield* api();

      expect((yield* respond(get("/nowhere"))).status).toBe(404);
      expect(lines).toStrictEqual([]);
    }),
  );
});

// Every stub a test does not state dies if reached, so a refused request that answers its own
// status has also reached no service.
describe("authorization", () => {
  it.effect("refuses a request with no credential and challenges for Bearer", () =>
    Effect.gen(function* () {
      const { respond } = yield* api();
      const response = yield* respond(get(`/contacts/${contactId}`, {}));

      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toBe("Bearer");
    }),
  );

  it.effect.each([
    ["a wrong credential", `Bearer ${otherToken}`],
    ["a credential joined with a duplicate", `Bearer ${token}, Bearer ${token}`],
  ] as const)("refuses %s", ([_label, authorization]) =>
    Effect.gen(function* () {
      const { respond } = yield* api();

      expect((yield* respond(get(`/contacts/${contactId}`, { authorization }))).status).toBe(401);
    }),
  );

  it.effect("refuses an unauthenticated request before reading its body, and logs nothing", () =>
    Effect.gen(function* () {
      const { respond, lines } = yield* api();

      expect((yield* respond(send("POST", "/contacts", "{not json", {}))).status).toBe(401);
      expect(lines).toStrictEqual([]);
    }),
  );

  // `middleware` covers only the groups added before it, so this is what pins the contract's order.
  it.effect("refuses a valid scoped key on every administrative endpoint", () =>
    Effect.gen(function* () {
      const { respond } = yield* api();
      const endpoints: Array<{ readonly method: string; readonly path: string }> = [];

      HttpApi.reflect(EmailerApi, {
        onGroup: () => undefined,
        onEndpoint: ({ group, endpoint }) => {
          if (group.identifier !== "subscriptions") {
            endpoints.push({ method: endpoint.method, path: endpoint.path });
          }
        },
      });

      const answered = yield* Effect.forEach(endpoints, ({ method, path }) =>
        Effect.map(
          respond(
            new Request(`${baseUrl}${path.replaceAll(/:\w+/g, listId)}`, {
              method,
              headers: { authorization: `Bearer ${scopedKey}` },
            }),
          ),
          (response) => `${method} ${path} ${response.status}`,
        ),
      );

      expect(endpoints.length).toBeGreaterThan(30);
      expect(answered).toStrictEqual(endpoints.map(({ method, path }) => `${method} ${path} 401`));
    }),
  );

  it.effect("refuses the admin token on every sign-up endpoint", () =>
    Effect.gen(function* () {
      const { respond } = yield* api();
      const endpoints: Array<{ readonly method: string; readonly path: string }> = [];

      HttpApi.reflect(EmailerApi, {
        onGroup: () => undefined,
        onEndpoint: ({ group, endpoint }) => {
          if (group.identifier === "subscriptions") {
            endpoints.push({ method: endpoint.method, path: endpoint.path });
          }
        },
      });

      const answered = yield* Effect.forEach(endpoints, ({ method, path }) =>
        Effect.map(
          respond(new Request(`${baseUrl}${path}`, { method, headers: authorized() })),
          (response) => `${method} ${path} ${response.status}`,
        ),
      );

      expect(endpoints.length).toBeGreaterThan(0);
      expect(answered).toStrictEqual(endpoints.map(({ method, path }) => `${method} ${path} 401`));
    }),
  );

  // The application is built once and answers many invocations: a caller's identity must not
  // outlive its request, in either direction.
  it.effect("judges each consecutive request on its own credential", () =>
    Effect.gen(function* () {
      const { respond } = yield* api({
        audience: { listContacts: () => Effect.succeed({ items: [] }) },
      });

      expect((yield* respond(get("/contacts"))).status).toBe(200);
      expect((yield* respond(get("/contacts", {}))).status).toBe(401);
      expect((yield* respond(get("/contacts"))).status).toBe(200);
    }),
  );
});

describe("request decoding", () => {
  it.effect.each([
    ["a malformed body", () => send("POST", "/contacts", "{not json")],
    ["a path parameter that is not an identifier", () => get("/contacts/not-a-uuid")],
    ["a page size outside the contract", () => get("/contacts?limit=500")],
    ["a tampered cursor", () => get("/contacts?cursor=not-a-cursor")],
    [
      "a name over its limit",
      () => send("POST", "/lists", `{"name":"${"n".repeat(Schemas.maxNameLength + 1)}"}`),
    ],
    // The field limits bound a request's size: there is no separate body limit.
    [
      "a text body over its limit",
      () =>
        send(
          "POST",
          "/campaigns",
          `{"listId":"${listId}","subject":"Release notes","text":"${"t".repeat(Schemas.maxTextBytes + 1)}"}`,
        ),
    ],
    // Without the other selector declared `Never`, default decoding would drop `percent` here.
    [
      "a variant naming both selectors",
      () =>
        send(
          "PUT",
          `/campaigns/${campaignId}/variants/b`,
          JSON.stringify({ when: { plan: "pro" }, percent: 50, subject: "B", text: "Copy B" }),
        ),
    ],
    [
      "a variant under the default copy's key",
      () =>
        send(
          "PUT",
          `/campaigns/${campaignId}/variants/default`,
          JSON.stringify({ percent: 50, subject: "B", text: "Copy B" }),
        ),
    ],
  ] as const)("answers 400 for %s, reaching no service", ([_label, request]) =>
    Effect.gen(function* () {
      const { respond } = yield* api();

      expect((yield* respond(request())).status).toBe(400);
    }),
  );
});

describe("request scope", () => {
  it.effect("closes a request's finalizers after the handler, once per invocation", () =>
    Effect.gen(function* () {
      const events: Array<string> = [];

      const { handle } = yield* api({
        audience: { listContacts: () => Effect.succeed({ items: [] }) },
      });

      const web = HttpEffect.toWebHandler(
        Effect.gen(function* () {
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              events.push("finalized");
            }),
          );

          const response = yield* handle;

          events.push("handled");

          return response;
        }),
      );

      yield* Effect.promise(() => web(get("/contacts")));
      yield* Effect.promise(() => web(get("/contacts")));

      expect(events).toStrictEqual(["handled", "finalized", "handled", "finalized"]);
    }),
  );
});

describe("Function URL event adaptation", () => {
  const functionUrlEvent = (
    method: string,
    path: string,
    authorization: string,
    body?: string,
  ) => ({
    version: "2.0",
    rawPath: path,
    rawQueryString: "",
    headers: {
      authorization,
      host: "emailer.lambda-url.eu-central-1.on.aws",
      "x-forwarded-proto": "https",
      "content-type": "application/json",
    },
    requestContext: {
      domainName: "emailer.lambda-url.eu-central-1.on.aws",
      http: { method, path, protocol: "HTTP/1.1", sourceIp: "203.0.113.7" },
    },
    body,
    isBase64Encoded: false,
  });

  const decodeNative = Schema.decodeUnknownEffect(
    Schema.Struct({
      statusCode: Schema.Int,
      headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
      body: Schema.optional(Schema.String),
    }),
  );

  const nativeResult = (
    handle: Effect.Success<ReturnType<typeof api>>["handle"],
    event: ReturnType<typeof functionUrlEvent>,
  ) =>
    Effect.gen(function* () {
      const handled = AWS.Lambda.makeFunctionHttpHandler(handle)(event);

      return yield* decodeNative(
        yield* Effect.scoped(handled ?? Effect.die("no handler matched the event")),
      );
    });

  it.effect("answers a native event with a native result", () =>
    Effect.gen(function* () {
      const { handle } = yield* api({ audience: { createContact: recording([], undefined) } });

      const result = yield* nativeResult(
        handle,
        functionUrlEvent("POST", "/contacts", `Bearer ${token}`, `{"email":"${email}"}`),
      );

      expect(result.statusCode).toBe(201);
      expect(result.headers?.["content-type"]).toContain("application/json");
      expect(result.body).toContain(email);
    }),
  );

  it.effect("keeps the challenge on a native unauthorized result", () =>
    Effect.gen(function* () {
      const { handle } = yield* api();

      const result = yield* nativeResult(
        handle,
        functionUrlEvent("GET", `/contacts/${contactId}`, `Bearer ${otherToken}`),
      );

      expect(result.statusCode).toBe(401);
      expect(result.headers?.["www-authenticate"]).toBe("Bearer");
    }),
  );
});
