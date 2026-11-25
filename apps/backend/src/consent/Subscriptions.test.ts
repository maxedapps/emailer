import { NodeCrypto } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { Integration, OptIn } from "@emailer/api/Api";
import * as Errors from "@emailer/api/Errors";
import * as Schemas from "@emailer/api/Schemas";
import { DateTime, Duration, Effect, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { createHash } from "node:crypto";

import { confirm, optOut, status, subscribe } from "./Subscriptions.ts";
import { Mail, Mailer, SendRejected, SubmissionUncertain } from "../sending/Mailer.ts";
import { recentAllowance, SendGuard } from "../sending/SendGuard.ts";
import { AudienceStore } from "../storage/Audience.ts";
import { SubscriptionState } from "../storage/Subscriptions.ts";
import { unusedAudience } from "../storage/Testing.ts";

import type { SendError } from "../sending/Mailer.ts";
import type { AddressOptOut, OptOutState } from "../storage/Addresses.ts";
import type {
  DirectSubscription,
  SubscriptionConfirmation,
  SubscriptionRequest,
} from "../storage/Subscriptions.ts";

const listId = "0195f0a0-1111-4222-8333-44444444109e";

const otherListId = "0195f0a0-1111-4222-8333-44444444209e";

const now = Date.parse("2026-09-25T10:00:00.000Z");

/** The list signed up to: a marketing topic, unless a scenario names a segment. */
const topic: Schemas.ContactList = {
  id: listId,
  name: "Monthly <News>",
  createdAt: "2026-09-11T10:00:00.000Z",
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

const confirmPage = "https://www.example.com/newsletter/confirm?lang=en";

const payload: Schemas.SubscribePayload = {
  listId,
  email: "Sam@example.com",
  name: "Sam",
  consent: {
    basis: "consent",
    source: "Website footer",
    wording: "Send me the monthly newsletter.",
  },
  ip: "203.0.113.7",
};

/** A buyer enrolled after checkout, server to server, so with no IP (ADR-0045). */
const customer: Schemas.SubscribePayload = {
  listId,
  email: "Sam@example.com",
  consent: {
    basis: "existingCustomer",
    source: "Checkout",
    wording: "We will send you product updates; object at any time.",
  },
};

/** An account holder enrolled with their account, for service notices: no wording (ADR-0046). */
const accountHolder: Schemas.SubscribePayload = {
  listId,
  email: "Sam@example.com",
  consent: { basis: "accountHolder", source: "Account sign-up" },
};

interface Scenario {
  readonly optIn?: OptIn;
  readonly state?: SubscriptionState;
  readonly recent?: SendGuard["Service"]["recent"];
  readonly sendFailure?: SendError;
  readonly listMissing?: boolean;
  readonly list?: Schemas.ContactList;
}

interface Sent {
  readonly recipient: string;
  readonly mail: Mail;
}

/**
 * The sign-up's services, for a double opt-in key unless the scenario says otherwise. The store
 * keeps the hour rule as storage does, by the `requestedAt` it is given, so the clock the domain
 * reads decides.
 */
const fixture = (scenario: Scenario = {}) => {
  const requests: Array<SubscriptionRequest> = [];
  const joins: Array<DirectSubscription> = [];
  const optOuts: Array<AddressOptOut> = [];
  const sent: Array<Sent> = [];

  const layer = Layer.mergeAll(
    Layer.succeed(Integration)({
      keyId: "key",
      lists: [listId, otherListId],
      optIn: scenario.optIn ?? OptIn.Double({ confirmUrl: confirmPage }),
    }),
    Layer.succeed(AudienceStore)({
      ...unusedAudience,
      subscriptionState: () =>
        scenario.listMissing === true
          ? Effect.fail(new Errors.ListNotFound())
          : Effect.succeed({
              list: scenario.list ?? topic,
              state: scenario.state ?? SubscriptionState.NotSubscribed(),
            }),
      requestSubscription: (request) =>
        Effect.gen(function* () {
          const last = requests.at(-1);

          if (last !== undefined) {
            const retryAfter = DateTime.addDuration(
              DateTime.makeUnsafe(last.requestedAt),
              Duration.hours(1),
            );

            if (DateTime.isLessThan(DateTime.makeUnsafe(request.requestedAt), retryAfter)) {
              return yield* new Errors.ConfirmationRecentlySent({
                retryAfter: DateTime.formatIso(retryAfter),
              });
            }
          }

          requests.push(request);
        }),
      subscribeDirectly: (subscription) =>
        Effect.sync(() => {
          joins.push(subscription);
        }),
      optOut: (request) =>
        Effect.sync(() => {
          optOuts.push(request);
        }),
    }),
    Layer.succeed(SendGuard)({
      current: Effect.die(new Error("A sign-up reads the recent allowance, not the current one")),
      recent: scenario.recent ?? Effect.succeed({ limit: 3 }),
      slot: () => Effect.succeed(Duration.zero),
    }),
    Layer.succeed(Mailer)({
      send: (recipient, mail) =>
        Effect.suspend(() => {
          sent.push({ recipient, mail });

          return scenario.sendFailure === undefined
            ? Effect.succeed("message-1")
            : Effect.fail(scenario.sendFailure);
        }),
    }),
    NodeCrypto.layer,
  );

  return { layer, requests, joins, optOuts, sent };
};

const signingUp = (fix: ReturnType<typeof fixture>, request = payload) =>
  subscribe(request).pipe(Effect.provide(fix.layer));

/** The token the confirmation link carries, split into what it names and its secret. */
const tokenOf = (mail: Mail | undefined) => {
  const link = new URL(Mail.$is("Confirmation")(mail) ? mail.confirmUrl : "https://missing");
  const token = link.searchParams.get("token") ?? "";

  return { link, token, secret: token.slice(token.lastIndexOf(".") + 1) };
};

describe("subscribe", () => {
  it.effect("stores the pending sign-up, then mails its link to the address, and answers 202", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);

      const fix = fixture();

      expect(yield* signingUp(fix)).toStrictEqual(Schemas.ConfirmationSent.make({}));

      const { link, token, secret } = tokenOf(fix.sent[0]?.mail);

      // Only the secret's hash is stored; the secret itself travels in the mail alone.
      expect(fix.requests).toStrictEqual([
        {
          email: "Sam@example.com",
          listId,
          name: "Sam",
          attributes: undefined,
          source: "Website footer",
          wording: "Send me the monthly newsletter.",
          ip: "203.0.113.7",
          requestedAt: "2026-09-25T10:00:00.000Z",
          secretHash: createHash("sha256").update(secret).digest("hex"),
        },
      ]);
      expect(fix.sent).toStrictEqual([
        {
          recipient: "Sam@example.com",
          mail: Mail.Confirmation({ listName: "Monthly <News>", confirmUrl: link.toString() }),
        },
      ]);
      // The key's page keeps its own query; the token names the mailbox and the list.
      expect(`${link.origin}${link.pathname}`).toBe("https://www.example.com/newsletter/confirm");
      expect(link.searchParams.get("lang")).toBe("en");
      expect(token).toBe(`sam@example.com.${listId}.${secret}`);
      expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    }),
  );

  it.effect("answers 429 to a second sign-up within the hour, and mails again after it", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);

      const fix = fixture();

      yield* signingUp(fix);

      expect(yield* Effect.flip(signingUp(fix))).toStrictEqual(
        new Errors.ConfirmationRecentlySent({ retryAfter: "2026-09-25T11:00:00.000Z" }),
      );
      expect(fix.sent).toHaveLength(1);

      yield* TestClock.adjust("1 hour");

      expect(yield* signingUp(fix)).toStrictEqual(Schemas.ConfirmationSent.make({}));
      expect(fix.sent).toHaveLength(2);
    }),
  );

  it.effect("reads the send guard once for sign-ups within 30 seconds, and again after", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);

      let reads = 0;

      // Built once, as the API instance builds it; each sign-up gets its own store for the hour rule.
      const recent = yield* recentAllowance(
        Effect.sync(() => {
          reads += 1;

          return { limit: 3 };
        }),
      );

      const signUp = () => signingUp(fixture({ recent }));

      yield* signUp();
      yield* TestClock.adjust("29 seconds");
      yield* signUp();

      expect(reads).toBe(1);

      yield* TestClock.adjust("1 second");
      yield* signUp();

      expect(reads).toBe(2);
    }),
  );

  it.effect("answers an address already on the list with 200 and mails nothing", () =>
    Effect.gen(function* () {
      const fix = fixture({ state: SubscriptionState.Subscribed() });

      expect(yield* signingUp(fix)).toStrictEqual(Schemas.AlreadySubscribed.make({}));
      expect(fix.requests).toHaveLength(0);
      expect(fix.sent).toHaveLength(0);
    }),
  );

  it.effect.each([
    [
      "a list the key does not cover",
      {},
      { ...payload, listId: "0195f0a0-1111-4222-8333-44444444309e" },
      new Errors.Forbidden(),
    ],
    ["a list that is gone", { listMissing: true }, payload, new Errors.ListNotFound()],
    [
      "an undeliverable address",
      { state: SubscriptionState.Undeliverable({ reason: "bouncing" }) },
      payload,
      new Errors.AddressUndeliverable({ reason: "bouncing" }),
    ],
    [
      "a paused account",
      { recent: Effect.succeed({ limit: 3, refusal: "reputation" as const }) },
      payload,
      new Errors.SendingPaused({ reason: "reputation" }),
    ],
  ] as const)(
    "refuses %s, writing nothing and mailing nothing",
    ([_label, scenario, request, error]) =>
      Effect.gen(function* () {
        const fix = fixture(scenario);

        expect(yield* Effect.flip(signingUp(fix, request))).toStrictEqual(error);
        expect(fix.requests).toHaveLength(0);
        expect(fix.sent).toHaveLength(0);
      }),
  );

  it.effect("answers 503 when SES refuses the mail", () =>
    Effect.gen(function* () {
      const fix = fixture({ sendFailure: new SendRejected({ code: "message-rejected" }) });

      expect(yield* Effect.flip(signingUp(fix))).toStrictEqual(
        new Errors.EmailServiceUnavailable({
          operation: "sendConfirmation",
          failure: "SendRejected",
        }),
      );
    }),
  );

  it.effect("mails a link to an address that left the list, so its owner may rejoin", () =>
    Effect.gen(function* () {
      const fix = fixture({ state: SubscriptionState.OptedOut({ left: left() }) });

      expect(yield* signingUp(fix)).toStrictEqual(Schemas.ConfirmationSent.make({}));
      expect(fix.requests).toHaveLength(1);
      expect(fix.sent).toHaveLength(1);
    }),
  );

  it.effect("counts a submission whose outcome is unknown as sent", () =>
    Effect.gen(function* () {
      const fix = fixture({ sendFailure: new SubmissionUncertain({ reason: "timeout" }) });

      expect(yield* signingUp(fix)).toStrictEqual(Schemas.ConfirmationSent.make({}));
    }),
  );
});

describe("confirm", () => {
  const secret = "Aa1Bb2Cc3Dd4Ee5Ff6Gg7Hh8Ii9Jj0Kk-Ll_MmNnOoP";

  const confirmFixture = () => {
    const confirmations: Array<SubscriptionConfirmation> = [];

    const layer = Layer.mergeAll(
      Layer.succeed(Integration)({
        keyId: "key",
        lists: [listId],
        optIn: OptIn.Double({ confirmUrl: confirmPage }),
      }),
      Layer.succeed(AudienceStore)({
        ...unusedAudience,
        confirmSubscription: (confirmation) =>
          Effect.sync(() => {
            confirmations.push(confirmation);

            return confirmation.listId;
          }),
      }),
      NodeCrypto.layer,
    );

    return { layer, confirmations };
  };

  const confirming = (fix: ReturnType<typeof confirmFixture>, token: string) =>
    confirm({ token, ip: "203.0.113.8" }).pipe(Effect.provide(fix.layer));

  it.effect("confirms the mailbox and list the token names, with its secret's hash only", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);

      const fix = confirmFixture();

      expect(yield* confirming(fix, `first.last@example.com.${listId}.${secret}`)).toStrictEqual(
        Schemas.Subscribed.make({ listId }),
      );
      // A fresh identifier, which the contact takes only if no one holds the address yet.
      const contactId = fix.confirmations[0]?.contactId ?? "";

      expect(Schema.is(Schemas.EntityId)(contactId)).toBe(true);
      expect(fix.confirmations).toStrictEqual([
        {
          email: "first.last@example.com",
          listId,
          secretHash: createHash("sha256").update(secret).digest("hex"),
          contactId,
          confirmedAt: "2026-09-25T10:00:00.000Z",
          confirmIp: "203.0.113.8",
        },
      ]);
    }),
  );

  it.effect.each([
    ["no token at all", "not-a-token", new Errors.ConfirmationNotFound()],
    [
      "a short secret",
      `sam@example.com.${listId}.${secret.slice(1)}`,
      new Errors.ConfirmationNotFound(),
    ],
    ["a list outside the key", `sam@example.com.${otherListId}.${secret}`, new Errors.Forbidden()],
  ] as const)("refuses %s before any storage", ([_label, token, error]) =>
    Effect.gen(function* () {
      const fix = confirmFixture();

      expect(yield* Effect.flip(confirming(fix, token))).toStrictEqual(error);
      expect(fix.confirmations).toHaveLength(0);
    }),
  );
});

describe("subscribe with a single opt-in key", () => {
  /** A single opt-in mails nothing, so its send guard dies if asked. */
  const single = (scenario: Scenario = {}) =>
    fixture({
      optIn: OptIn.Single(),
      recent: Effect.die(new Error("A single opt-in reads no send guard")),
      ...scenario,
    });

  it.effect("joins the list at once with the sign-up as consent, and mails nothing", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);

      const fix = single();
      const request = { ...payload, attributes: { page_path: "/waitlist" } };

      expect(yield* signingUp(fix, request)).toStrictEqual(Schemas.Subscribed.make({ listId }));

      const contactId = fix.joins[0]?.contactId ?? "";

      expect(Schema.is(Schemas.EntityId)(contactId)).toBe(true);
      expect(fix.joins).toStrictEqual([
        {
          email: "Sam@example.com",
          list: topic,
          name: "Sam",
          attributes: { page_path: "/waitlist" },
          consent: payload.consent,
          ip: "203.0.113.7",
          contactId,
          subscribedAt: "2026-09-25T10:00:00.000Z",
          rejoin: undefined,
        },
      ]);
      expect(fix.requests).toHaveLength(0);
      expect(fix.sent).toHaveLength(0);
    }),
  );

  it.effect("answers an address already on the list with 200", () =>
    Effect.gen(function* () {
      const fix = single({ state: SubscriptionState.Subscribed() });

      expect(yield* signingUp(fix)).toStrictEqual(Schemas.AlreadySubscribed.make({}));
      expect(fix.joins).toHaveLength(0);
    }),
  );

  // ADR-0045: a signed-in user's new consent is the proof that they want back in; ADR-0047: also
  // after leaving all lists.
  // ADR-0048: also after leaving all marketing.
  it.effect.each([
    ["the list", left()],
    ["all lists", left({ optOuts: [], leftAllLists: true })],
    ["all marketing", left({ optOuts: [], leftAllMarketing: true })],
  ] as const)("brings an address that left %s back on a new consent", ([_label, rejoin]) =>
    Effect.gen(function* () {
      const fix = single({ state: SubscriptionState.OptedOut({ left: rejoin }) });

      expect(yield* signingUp(fix)).toStrictEqual(Schemas.Subscribed.make({ listId }));
      expect(fix.joins).toMatchObject([{ consent: payload.consent, list: topic, rejoin }]);
    }),
  );

  it.effect.each([
    ["an existing customer", customer],
    ["an account holder", accountHolder],
  ] as const)("enrols %s without an IP, mailing nothing", ([_label, request]) =>
    Effect.gen(function* () {
      const fix = single();

      expect(yield* signingUp(fix, request)).toStrictEqual(Schemas.Subscribed.make({ listId }));
      expect(fix.joins).toMatchObject([
        { consent: request.consent, ip: undefined, rejoin: undefined },
      ]);
      expect(fix.sent).toHaveLength(0);
    }),
  );

  it.effect.each([
    [
      "an existing customer who left the list, who stays out",
      { state: SubscriptionState.OptedOut({ left: left() }) },
      customer,
      new Errors.AddressOptedOut({ email: "sam@example.com" }),
    ],
    [
      "an account holder who left the list, who stays out",
      { state: SubscriptionState.OptedOut({ left: left() }) },
      accountHolder,
      new Errors.AddressOptedOut({ email: "sam@example.com" }),
    ],
    [
      "a list the key does not cover",
      {},
      { ...payload, listId: "0195f0a0-1111-4222-8333-44444444309e" },
      new Errors.Forbidden(),
    ],
    ["a list that is gone", { listMissing: true }, payload, new Errors.ListNotFound()],
    [
      "an undeliverable address",
      { state: SubscriptionState.Undeliverable({ reason: "suppressed" }) },
      payload,
      new Errors.AddressUndeliverable({ reason: "suppressed" }),
    ],
    // ADR-0048: a segment is the operator's selection, so no sign-up to it lifts its topic's opt-out.
    [
      "a consent sign-up to a segment of a topic the address left",
      {
        list: { ...topic, kind: "segment", topicId: otherListId },
        state: SubscriptionState.OptedOut({ left: left({ optOuts: [otherListId] }) }),
      },
      payload,
      new Errors.AddressOptedOut({ email: "sam@example.com" }),
    ],
  ] as const)("refuses %s, mailing nothing", ([_label, scenario, request, error]) =>
    Effect.gen(function* () {
      const fix = single(scenario);

      expect(yield* Effect.flip(signingUp(fix, request))).toStrictEqual(error);
      expect(fix.joins).toHaveLength(0);
      expect(fix.requests).toHaveLength(0);
      expect(fix.sent).toHaveLength(0);
    }),
  );
});

describe("subscribe on a basis other than consent with a double opt-in key", () => {
  it.effect.each([
    ["an existing customer", customer],
    ["an account holder", accountHolder],
  ] as const)(
    "refuses %s, since a confirmation would turn the enrolment into consent",
    ([_label, request]) =>
      Effect.gen(function* () {
        const fix = fixture();

        expect(yield* Effect.flip(signingUp(fix, request))).toStrictEqual(new Errors.Forbidden());
        expect(fix.requests).toHaveLength(0);
        expect(fix.sent).toHaveLength(0);
      }),
  );
});

describe("status", () => {
  const reading = (fix: ReturnType<typeof fixture>, request: Schemas.ListAddressPayload) =>
    status(request).pipe(Effect.provide(fix.layer));

  it.effect.each([
    [SubscriptionState.Subscribed(), "subscribed"],
    [SubscriptionState.NotSubscribed(), "notSubscribed"],
    [SubscriptionState.OptedOut({ left: left() }), "optedOut"],
    [SubscriptionState.Undeliverable({ reason: "bouncing" }), "undeliverable"],
  ] as const)("answers %s as %s", ([state, expected]) =>
    Effect.gen(function* () {
      const fix = fixture({ state });

      expect(yield* reading(fix, { listId, email: "Sam@example.com" })).toStrictEqual({
        status: expected,
      });
    }),
  );

  it.effect("refuses a list the key does not cover", () =>
    Effect.gen(function* () {
      const fix = fixture({ state: SubscriptionState.Subscribed() });

      expect(
        yield* Effect.flip(
          reading(fix, { listId: "0195f0a0-1111-4222-8333-44444444309e", email: "a@example.com" }),
        ),
      ).toStrictEqual(new Errors.Forbidden());
    }),
  );
});

describe("optOut", () => {
  const optingOut = (fix: ReturnType<typeof fixture>, request: Schemas.ListAddressPayload) =>
    optOut(request).pipe(Effect.provide(fix.layer));

  it.effect("opts the address out of a list the key covers", () =>
    Effect.gen(function* () {
      const fix = fixture({ optIn: OptIn.Single() });

      yield* optingOut(fix, { listId: otherListId, email: "Sam@example.com" });

      expect(fix.optOuts).toStrictEqual([{ email: "Sam@example.com", listId: otherListId }]);
    }),
  );

  it.effect("refuses a list the key does not cover, writing nothing", () =>
    Effect.gen(function* () {
      const fix = fixture();

      expect(
        yield* Effect.flip(
          optingOut(fix, {
            listId: "0195f0a0-1111-4222-8333-44444444309e",
            email: "a@example.com",
          }),
        ),
      ).toStrictEqual(new Errors.Forbidden());
      expect(fix.optOuts).toHaveLength(0);
    }),
  );
});
