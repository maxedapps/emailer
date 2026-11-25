import * as dynamodb from "@distilled.cloud/aws/dynamodb";
import { makeEmailerClient } from "@emailer/api/Client";
import * as Errors from "@emailer/api/Errors";
import * as Schemas from "@emailer/api/Schemas";
import { Effect, Redacted } from "effect";
import { describe, expect } from "vitest";

import { newIdentifier, nowIso } from "../Identifiers.ts";
import { scopeOf } from "../storage/Lists.ts";
import { hashSecret, issueSecret } from "../Tokens.ts";

import {
  configuration,
  Deployment,
  liveStorage,
  simulator,
  uniqueAddress,
  type LiveTest,
} from "../../test/IntegrationSupport.ts";

const consent = {
  basis: "consent",
  source: "Live suite",
  wording: "Send me the live suite's test mail.",
} as const;

const sevenDays = 7 * 24 * 60 * 60_000;

export const subscriptionsSuite = (test: LiveTest) => {
  describe("sign-ups", () => {
    test(
      "signs up through a scoped key, confirms a link once, and keeps the key to its lists",
      Effect.gen(function* () {
        const settings = yield* configuration;
        const admin = yield* makeEmailerClient(settings.apiUrl, settings.token);
        const storage = yield* liveStorage(settings.tableName);
        const runId = yield* newIdentifier;

        const list = yield* admin.lists.create({
          payload: { name: `signup-${runId}`, kind: "topic", category: "marketing" },
        });

        const other = yield* admin.lists.create({
          payload: { name: `signup-other-${runId}`, kind: "topic", category: "marketing" },
        });

        const created = yield* admin.keys.create({
          payload: {
            name: `live-${runId}`,
            lists: [list.id],
            confirmUrl: "https://www.example.com/newsletter/confirm",
          },
        });

        const site = yield* makeEmailerClient(settings.apiUrl, Redacted.make(created.key));

        // The one sign-up that mails, to the simulator.
        const address = simulator("success", runId);
        const signUp = { listId: list.id, email: address, consent, ip: "203.0.113.7" };

        expect(yield* site.subscriptions.subscribe({ payload: signUp })).toStrictEqual(
          Schemas.ConfirmationSent.make({}),
        );

        const [pending] = (yield* storage.addressRecord(address)).pending;

        expect(pending?.listId).toBe(list.id);
        // The TTL is whole seconds, so it can fall up to a second short of seven days.
        expect(
          Date.parse(pending?.expiresAt ?? "") - Date.parse(pending?.requestedAt ?? ""),
        ).toBeGreaterThan(sevenDays - 1000);

        expect(
          yield* Effect.flip(site.subscriptions.subscribe({ payload: signUp })),
        ).toBeInstanceOf(Errors.ConfirmationRecentlySent);

        // The real link exists only in the mail, so a pending sign-up with a known secret is planted
        // for an address that left the list, and confirmed through the API.
        const probe = yield* uniqueAddress;
        const secret = yield* issueSecret;

        yield* storage.optOut({ email: probe, listId: list.id });

        yield* storage.requestSubscription({
          email: probe,
          listId: list.id,
          source: consent.source,
          wording: consent.wording,
          ip: "203.0.113.7",
          requestedAt: yield* nowIso,
          secretHash: yield* hashSecret(secret),
        });

        const confirmation = {
          token: `${probe}.${list.id}.${Redacted.value(secret)}`,
          ip: "203.0.113.8",
        };

        expect(yield* site.subscriptions.confirm({ payload: confirmation })).toStrictEqual(
          Schemas.Subscribed.make({ listId: list.id }),
        );

        const confirmed = yield* storage.addressRecord(probe);
        const contact = yield* admin.contacts.getByEmail({ query: { email: probe } });

        const members = yield* admin.lists.listMembers({
          params: { listId: list.id },
          query: {},
        });

        expect(members.items.map((member) => member.id)).toStrictEqual([contact.id]);
        // ADR-0045: the confirmation lifts the list's opt-out.
        expect(confirmed.optOuts).toStrictEqual([]);
        expect(confirmed.pending).toStrictEqual([]);
        expect(confirmed.consents).toMatchObject([
          {
            listId: list.id,
            source: consent.source,
            wording: consent.wording,
            ip: "203.0.113.7",
            confirmIp: "203.0.113.8",
          },
        ]);
        expect(yield* storage.addressStatus(probe, scopeOf(list))).toBe("mailable");

        expect(
          yield* Effect.flip(site.subscriptions.confirm({ payload: confirmation })),
        ).toStrictEqual(new Errors.ConfirmationNotFound());

        expect(
          yield* Effect.flip(
            site.subscriptions.subscribe({ payload: { ...signUp, listId: other.id } }),
          ),
        ).toStrictEqual(new Errors.Forbidden());

        expect(yield* Effect.flip(site.lists.list({ query: {} }))).toStrictEqual(
          new Errors.Unauthorized(),
        );

        yield* admin.keys.revoke({ params: { id: created.id } });

        expect(yield* Effect.flip(site.subscriptions.subscribe({ payload: signUp }))).toStrictEqual(
          new Errors.Unauthorized(),
        );
      }),
    );

    test(
      "adds subscribers directly through a single opt-in key on each basis, reads their status, and opts out per list",
      Effect.gen(function* () {
        const settings = yield* configuration;
        const admin = yield* makeEmailerClient(settings.apiUrl, settings.token);
        const storage = yield* liveStorage(settings.tableName);
        const runId = yield* newIdentifier;

        const list = yield* admin.lists.create({
          payload: { name: `waitlist-${runId}`, kind: "topic", category: "marketing" },
        });

        const updates = yield* admin.lists.create({
          payload: { name: `updates-${runId}`, kind: "topic", category: "product" },
        });

        const accounts = yield* admin.lists.create({
          payload: { name: `accounts-${runId}`, kind: "topic", category: "service" },
        });

        const foreign = yield* admin.lists.create({
          payload: { name: `foreign-${runId}`, kind: "topic", category: "marketing" },
        });

        const created = yield* admin.keys.create({
          payload: { name: `live-single-${runId}`, lists: [list.id, updates.id, accounts.id] },
        });

        expect(created).not.toHaveProperty("confirmUrl");

        const site = yield* makeEmailerClient(settings.apiUrl, Redacted.make(created.key));

        // Nothing is mailed, so an address no mailbox stands behind will do.
        const probe = yield* uniqueAddress;

        const statusOf = (listId: string) =>
          Effect.map(
            site.subscriptions.status({ payload: { listId, email: probe } }),
            ({ status }) => status,
          );

        const signUp = {
          listId: list.id,
          email: probe,
          name: "Probe",
          attributes: { page_path: "/waitlist" },
          consent,
          ip: "203.0.113.7",
        };

        expect(yield* statusOf(list.id)).toBe("notSubscribed");

        expect(yield* site.subscriptions.subscribe({ payload: signUp })).toStrictEqual(
          Schemas.Subscribed.make({ listId: list.id }),
        );

        const contact = yield* admin.contacts.getByEmail({ query: { email: probe } });

        const members = yield* admin.lists.listMembers({
          params: { listId: list.id },
          query: {},
        });

        expect(contact).toMatchObject({ name: "Probe", attributes: { page_path: "/waitlist" } });
        expect(members.items.map((member) => member.id)).toStrictEqual([contact.id]);
        expect(yield* statusOf(list.id)).toBe("subscribed");

        const joined = yield* storage.addressRecord(probe);

        expect(joined.pending).toStrictEqual([]);
        expect(joined.consents).toStrictEqual([
          {
            listId: list.id,
            source: consent.source,
            wording: consent.wording,
            ip: "203.0.113.7",
            subscribedAt: contact.createdAt,
          },
        ]);

        expect(yield* site.subscriptions.subscribe({ payload: signUp })).toStrictEqual(
          Schemas.AlreadySubscribed.make({}),
        );

        const optOut = { listId: list.id, email: probe };

        yield* site.subscriptions.optOut({ payload: optOut });
        yield* site.subscriptions.optOut({ payload: optOut });

        expect((yield* storage.addressRecord(probe)).optOuts).toStrictEqual([list.id]);
        expect(yield* storage.addressStatus(probe, scopeOf(list))).toBe("unsubscribed");
        expect(yield* statusOf(list.id)).toBe("optedOut");
        // ADR-0045: leaving one list keeps the others.
        expect(yield* storage.addressStatus(probe, scopeOf(updates))).toBe("mailable");

        // An existing customer is enrolled without an IP, but never back onto a list they left.
        const customer = {
          email: probe,
          consent: {
            basis: "existingCustomer",
            source: "Live suite checkout",
            wording: "We will send you product updates; object at any time.",
          },
        } as const;

        expect(
          yield* Effect.flip(
            site.subscriptions.subscribe({ payload: { ...customer, listId: list.id } }),
          ),
        ).toStrictEqual(new Errors.AddressOptedOut({ email: probe }));
        expect(yield* statusOf(list.id)).toBe("optedOut");

        expect(
          yield* site.subscriptions.subscribe({ payload: { ...customer, listId: updates.id } }),
        ).toStrictEqual(Schemas.Subscribed.make({ listId: updates.id }));
        expect(yield* statusOf(updates.id)).toBe("subscribed");

        // A new consent brings the address back onto the list it left.
        expect(yield* site.subscriptions.subscribe({ payload: signUp })).toStrictEqual(
          Schemas.Subscribed.make({ listId: list.id }),
        );
        expect(yield* statusOf(list.id)).toBe("subscribed");

        const rejoined = yield* storage.addressRecord(probe);

        expect(rejoined.optOuts).toStrictEqual([]);
        expect(rejoined.consents).toHaveLength(3);
        expect(rejoined.consents.filter((record) => record.listId === list.id)).toHaveLength(2);

        const enrolled = rejoined.consents.find((record) => record.listId === updates.id);

        expect(enrolled).toMatchObject({
          basis: "existingCustomer",
          listId: updates.id,
          source: customer.consent.source,
          wording: customer.consent.wording,
        });
        expect(enrolled).not.toHaveProperty("ip");

        // ADR-0046: an account holder joins with no wording, and stays out once they left.
        const holder = {
          listId: accounts.id,
          email: probe,
          consent: { basis: "accountHolder", source: "Live suite account" },
        } as const;

        expect(yield* site.subscriptions.subscribe({ payload: holder })).toStrictEqual(
          Schemas.Subscribed.make({ listId: accounts.id }),
        );

        const held = (yield* storage.addressRecord(probe)).consents.find(
          (record) => record.listId === accounts.id,
        );

        expect(held).toMatchObject({
          basis: "accountHolder",
          listId: accounts.id,
          source: holder.consent.source,
        });
        expect(held).not.toHaveProperty("wording");
        expect(held).not.toHaveProperty("ip");

        yield* site.subscriptions.optOut({ payload: { listId: accounts.id, email: probe } });

        expect(yield* Effect.flip(site.subscriptions.subscribe({ payload: holder }))).toStrictEqual(
          new Errors.AddressOptedOut({ email: probe }),
        );
        expect(yield* statusOf(accounts.id)).toBe("optedOut");

        expect(
          yield* Effect.flip(
            site.subscriptions.subscribe({ payload: { ...signUp, listId: foreign.id } }),
          ),
        ).toStrictEqual(new Errors.Forbidden());
        expect(
          yield* Effect.flip(
            site.subscriptions.optOut({ payload: { ...optOut, listId: foreign.id } }),
          ),
        ).toStrictEqual(new Errors.Forbidden());
        expect(yield* Effect.flip(statusOf(foreign.id))).toStrictEqual(new Errors.Forbidden());

        yield* admin.keys.revoke({ params: { id: created.id } });
      }),
    );

    test(
      "opts out of a segment's topic and never signs a segment back up",
      Effect.gen(function* () {
        const settings = yield* configuration;
        const admin = yield* makeEmailerClient(settings.apiUrl, settings.token);
        const storage = yield* liveStorage(settings.tableName);
        const runId = yield* newIdentifier;

        const topic = yield* admin.lists.create({
          payload: { name: `topic-${runId}`, kind: "topic", category: "product" },
        });

        const segment = yield* admin.lists.create({
          payload: { name: `segment-${runId}`, kind: "segment", topicId: topic.id },
        });

        expect(segment).toMatchObject({ kind: "segment", category: "product", topicId: topic.id });
        expect(
          yield* Effect.flip(
            admin.lists.create({
              payload: { name: `nested-${runId}`, kind: "segment", topicId: segment.id },
            }),
          ),
        ).toStrictEqual(new Errors.TopicNotFound());

        const created = yield* admin.keys.create({
          payload: { name: `live-segment-${runId}`, lists: [topic.id, segment.id] },
        });

        const site = yield* makeEmailerClient(settings.apiUrl, Redacted.make(created.key));
        const probe = yield* uniqueAddress;

        const statusOf = (listId: string) =>
          Effect.map(
            site.subscriptions.status({ payload: { listId, email: probe } }),
            ({ status }) => status,
          );

        const signUp = (listId: string) =>
          site.subscriptions.subscribe({
            payload: { listId, email: probe, consent, ip: "203.0.113.7" },
          });

        expect(yield* signUp(segment.id)).toStrictEqual(
          Schemas.Subscribed.make({ listId: segment.id }),
        );

        yield* site.subscriptions.optOut({ payload: { listId: segment.id, email: probe } });

        expect((yield* storage.addressRecord(probe)).optOuts).toStrictEqual([topic.id]);
        expect(yield* statusOf(segment.id)).toBe("optedOut");
        expect(yield* statusOf(topic.id)).toBe("optedOut");

        // A segment's sign-up is the operator's selection, so it never lifts the topic's opt-out.
        expect(yield* Effect.flip(signUp(segment.id))).toStrictEqual(
          new Errors.AddressOptedOut({ email: probe }),
        );

        // A consent sign-up to the topic itself does, for the topic and its segments.
        expect(yield* signUp(topic.id)).toStrictEqual(
          Schemas.Subscribed.make({ listId: topic.id }),
        );
        expect(yield* statusOf(topic.id)).toBe("subscribed");
        expect(yield* statusOf(segment.id)).toBe("subscribed");

        yield* admin.keys.revoke({ params: { id: created.id } });
      }),
    );

    test(
      "expires pending sign-ups through the table's TTL",
      Effect.gen(function* () {
        const { tableName } = yield* Deployment;
        const describeTimeToLive = yield* dynamodb.describeTimeToLive;

        const { TimeToLiveDescription } = yield* describeTimeToLive({ TableName: tableName });

        expect(TimeToLiveDescription?.AttributeName).toBe("ttl");
        expect(["ENABLING", "ENABLED"]).toContain(TimeToLiveDescription?.TimeToLiveStatus);
      }),
    );
  });
};
