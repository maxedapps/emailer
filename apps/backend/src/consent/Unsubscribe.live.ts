import { makeEmailerClient } from "@emailer/api/Client";
import * as Errors from "@emailer/api/Errors";
import * as Schemas from "@emailer/api/Schemas";
import { Effect, Redacted, Result } from "effect";
import { describe, expect } from "vitest";

import { HttpClient, HttpClientRequest } from "effect/http";

import { newIdentifier } from "../Identifiers.ts";
import { scopeOf } from "../storage/Lists.ts";
import { mintToken } from "./Unsubscribe.ts";

import {
  accountSendQuota,
  awaitAddressStatus,
  awaitCampaignState,
  campaignStateTimeout,
  configuration,
  contactFor,
  liveStorage,
  marketingTopic,
  sendRows,
  sendToSimulatorList,
  simulator,
  submitted,
  textFooter,
  uniqueAddress,
  unsubscribeSettings,
  type LiveTest,
} from "../../test/IntegrationSupport.ts";

const sendTestTimeout = 480_000;

export const unsubscribeSuite = (test: LiveTest) => {
  describe("one-click unsubscribe", () => {
    const optOut = (request: HttpClientRequest.HttpClientRequest) =>
      Effect.flatMap(HttpClient.HttpClient, (client) => client.execute(request));

    test(
      "honours an opt-out and then skips the next campaign to that address",
      Effect.gen(function* () {
        const settings = yield* configuration;
        const unsubscribe = yield* unsubscribeSettings;
        const client = yield* makeEmailerClient(settings.apiUrl, settings.token);
        const storage = yield* liveStorage(settings.tableName);
        const quota = yield* accountSendQuota;
        const timeout = campaignStateTimeout(1, quota?.MaxSendRate);
        const runId = yield* newIdentifier;
        const address = simulator("success", runId);
        const contactId = yield* contactFor(storage, address);

        const list = yield* client.lists.create({
          payload: { name: `unsub-${runId}`, kind: "topic", category: "marketing" },
        });

        yield* client.lists.addContact({ params: { listId: list.id, contactId } });

        const campaign = yield* client.campaigns.create({
          payload: {
            listId: list.id,
            subject: `Emailer unsubscribe ${runId}`,
            text: `This message carries the one-click unsubscribe headers and its own link.${textFooter}`,
          },
        });

        const sent = yield* sendToSimulatorList(client, list.id, campaign.id);

        // The API re-reads after enqueue, so a fast dispatcher can already have moved a
        // one-member campaign to sending or completed.
        expect(["queued", "sending", "completed"]).toContain(sent.submission.state);

        yield* awaitCampaignState(client, campaign.id, "completed", timeout);

        // The token names the mailbox, not the contact — ADR-0007. Minting from `contact.id` here
        // would build a link for a token payload that is not an address at all.
        const token = mintToken(unsubscribe.signingKey, { mailbox: address, listId: list.id });
        const link = `${unsubscribe.baseUrl}/unsubscribe/${token}`;

        const offered = yield* optOut(HttpClientRequest.get(link));

        expect(offered.status).toBe(200);
        expect(yield* storage.addressStatus(address, scopeOf(list))).toBe("mailable");

        const honoured = yield* optOut(HttpClientRequest.post(link));

        expect(honoured.status).toBe(200);
        expect(yield* awaitAddressStatus(storage, address, scopeOf(list), "unsubscribed")).toBe(
          "unsubscribed",
        );

        const repeated = yield* optOut(HttpClientRequest.post(link));

        expect(repeated.status).toBe(200);

        // ADR-0045: the opt-out keeps this list's campaigns away, and no other list's.
        expect(yield* storage.addressStatus(address, marketingTopic(yield* newIdentifier))).toBe(
          "mailable",
        );

        // Moving the contact to another mailbox would escape the opt-out, so it is refused.
        const moved = yield* Effect.result(
          client.contacts.update({
            params: { id: contactId },
            payload: { email: "elsewhere@example.invalid" },
          }),
        );

        expect(Result.isFailure(moved) && moved.failure).toStrictEqual(
          new Errors.AddressOptedOut({ email: address }),
        );

        const second = yield* client.campaigns.create({
          payload: {
            listId: list.id,
            subject: `Emailer unsubscribe skipped ${runId}`,
            text: `This recipient must be skipped.${textFooter}`,
          },
        });

        const resent = yield* sendToSimulatorList(client, list.id, second.id);

        expect(submitted.includes(resent.submission.state)).toBe(true);

        const skipped = yield* awaitCampaignState(client, second.id, "completed", timeout);

        expect(skipped.submission).toMatchObject({
          state: "completed",
          progress: { accepted: 0, rejected: 0, uncertain: 0, skipped: 1 },
        });

        const rows = yield* sendRows(second.id);

        expect(rows).toHaveLength(1);
        expect(rows[0]?.state).toBe("skipped");

        yield* Effect.logInfo("unsubscribe honoured", {
          campaignId: campaign.id,
          skippedCampaignId: second.id,
        });
      }),
      sendTestTimeout,
    );

    test(
      "refuses a forged token without opting anybody out",
      Effect.gen(function* () {
        const settings = yield* configuration;
        const unsubscribe = yield* unsubscribeSettings;
        const storage = yield* liveStorage(settings.tableName);
        const address = yield* uniqueAddress;
        const listId = yield* newIdentifier;

        // Forged for the very address checked below, so a handler that skipped verification would
        // opt it out.
        const forged = mintToken(Redacted.make("not the deployed key"), {
          mailbox: address,
          listId,
        });

        const refused = yield* optOut(
          HttpClientRequest.post(`${unsubscribe.baseUrl}/unsubscribe/${forged}`),
        );

        expect(refused.status).toBe(404);
        expect(yield* storage.addressStatus(address, marketingTopic(listId))).toBe("mailable");
      }),
    );

    /**
     * The property ADR-0007 exists for, against real persistence. The link names the mailbox, so
     * editing the contact, deleting it, or re-importing it must not move the opt-out or break the
     * link — and the consent must outlive every one of them.
     */
    test(
      "keeps naming the same mailbox when the contact is edited, deleted and re-imported",
      Effect.gen(function* () {
        const settings = yield* configuration;
        const unsubscribe = yield* unsubscribeSettings;
        const storage = yield* liveStorage(settings.tableName);

        const original = yield* uniqueAddress;
        const moved = yield* uniqueAddress;

        const listId = yield* newIdentifier;
        const contactId = yield* contactFor(storage, original);
        const token = mintToken(unsubscribe.signingKey, { mailbox: original, listId });
        const link = `${unsubscribe.baseUrl}/unsubscribe/${token}`;

        // Edited to another address *before* the link is used. A link that resolved a contact
        // would now opt out the new address; this one still names the old one.
        expect((yield* storage.updateContact(contactId, { email: moved })).email).toBe(moved);

        expect((yield* optOut(HttpClientRequest.post(link))).status).toBe(200);

        expect(yield* storage.addressStatus(original, marketingTopic(listId))).toBe("unsubscribed");
        expect(yield* storage.addressStatus(moved, marketingTopic(listId))).toBe("mailable");

        // Deleting the contact removes neither the consent nor the link's meaning.
        yield* storage.deleteContact(contactId);
        expect(yield* storage.addressStatus(original, marketingTopic(listId))).toBe("unsubscribed");
        expect((yield* optOut(HttpClientRequest.post(link))).status).toBe(200);

        // Re-imported at the original address: the consent is still there, because it was never
        // the contact's to carry.
        const reimported = yield* contactFor(storage, original);

        expect(yield* storage.addressStatus(original, marketingTopic(listId))).toBe("unsubscribed");
        expect(reimported).not.toBe(contactId);

        // ADR-0006, against the real conditional transaction: the opted-out address cannot be left
        // behind by moving its contact to another one.
        const elsewhere = yield* uniqueAddress;

        expect(
          yield* Effect.flip(storage.updateContact(reimported, { email: elsewhere })),
        ).toStrictEqual(new Errors.AddressOptedOut({ email: original }));
        expect(yield* storage.addressStatus(elsewhere, marketingTopic(listId))).toBe("mailable");
      }),
    );

    /**
     * ADR-0048 through the deployed function and its limited read: a segment's link leaves its
     * topic, and the page's broader choice leaves every marketing topic, one made later too, and
     * the link's own product topic, but no service topic.
     */
    test(
      "leaves a segment's topic, and all marketing from the page's second form",
      Effect.gen(function* () {
        const settings = yield* configuration;
        const unsubscribe = yield* unsubscribeSettings;
        const client = yield* makeEmailerClient(settings.apiUrl, settings.token);
        const storage = yield* liveStorage(settings.tableName);
        const runId = yield* newIdentifier;
        const address = yield* uniqueAddress;

        const create = (payload: Schemas.CreateListPayload) =>
          client.lists.create({ payload: { ...payload, name: `${payload.name}-${runId}` } });

        const newsletter = yield* create({ name: "topic", kind: "topic", category: "marketing" });
        const segment = yield* create({ name: "segment", kind: "segment", topicId: newsletter.id });
        const launch = yield* create({ name: "launch", kind: "topic", category: "marketing" });
        const updates = yield* create({ name: "updates", kind: "topic", category: "product" });
        const accounts = yield* create({ name: "accounts", kind: "topic", category: "service" });

        expect(segment).toMatchObject({ kind: "segment", category: "marketing" });

        const linkTo = (listId: string) =>
          `${unsubscribe.baseUrl}/unsubscribe/${mintToken(unsubscribe.signingKey, { mailbox: address, listId })}`;

        const status = (list: Schemas.ContactList) => storage.addressStatus(address, scopeOf(list));

        expect((yield* optOut(HttpClientRequest.post(linkTo(segment.id)))).status).toBe(200);

        expect(yield* status(newsletter)).toBe("unsubscribed");
        expect(yield* status(segment)).toBe("unsubscribed");
        expect(yield* status(launch)).toBe("mailable");
        expect(yield* status(updates)).toBe("mailable");

        const everything = yield* optOut(
          HttpClientRequest.post(`${linkTo(updates.id)}?scope=marketing`),
        );

        expect(everything.status).toBe(200);

        const later = yield* create({ name: "later", kind: "topic", category: "marketing" });

        expect(yield* status(launch)).toBe("unsubscribed");
        expect(yield* status(later)).toBe("unsubscribed");
        expect(yield* status(updates)).toBe("unsubscribed");
        expect(yield* status(accounts)).toBe("mailable");
        const record = yield* storage.addressRecord(address);

        expect(record.optOuts.toSorted()).toStrictEqual([newsletter.id, updates.id].toSorted());
        expect(record).toMatchObject({ leftAllMarketing: true, rejoinedMarketing: [] });

        // A later consent sign-up brings back that one topic, and no other.
        const key = yield* client.keys.create({
          payload: { name: `live-unsub-${runId}`, lists: [launch.id] },
        });

        const site = yield* makeEmailerClient(settings.apiUrl, Redacted.make(key.key));

        const signUp = {
          listId: launch.id,
          email: address,
          consent: { basis: "consent", source: "Live suite", wording: "Send me launch news." },
          ip: "203.0.113.7",
        } as const;

        expect(yield* site.subscriptions.subscribe({ payload: signUp })).toStrictEqual(
          Schemas.Subscribed.make({ listId: launch.id }),
        );
        expect(yield* status(launch)).toBe("mailable");
        expect(yield* status(later)).toBe("unsubscribed");

        yield* client.keys.revoke({ params: { id: key.id } });
      }),
    );
  });
};
