import { CampaignNotFound, CampaignStateConflict, SendAtNotInFuture } from "@emailer/api/Errors";
import type * as Schemas from "@emailer/api/Schemas";
import { DateTime, Effect } from "effect";

import { newIdentifier, nowIso } from "../Identifiers.ts";
import { CampaignWake } from "../sending/Dispatch.ts";
import { validateParts } from "../sending/Templates.ts";
import { CampaignSchedule } from "./CampaignSchedule.ts";
import { AudienceStore } from "../storage/Audience.ts";
import { CampaignStore } from "../storage/Campaigns.ts";

import type { CampaignControl } from "../storage/Campaigns.ts";

/** Read only to answer NotFound for a list that does not exist: the campaign's or one it excludes. */
const listsExist = Effect.fn("Campaigns.listsExist")(function* (listIds: ReadonlyArray<string>) {
  const audience = yield* AudienceStore;

  yield* Effect.forEach(listIds, (listId) => audience.getList(listId), { discard: true });
});

export const create = Effect.fn("Campaigns.create")(function* (
  payload: Schemas.CreateCampaignPayload,
) {
  const campaigns = yield* CampaignStore;

  yield* validateParts(payload);
  yield* listsExist([payload.listId, ...(payload.excludeLists ?? [])]);

  const id = yield* newIdentifier;
  const createdAt = yield* nowIso;

  const created: Schemas.Campaign = { id, ...payload, createdAt, submission: { state: "draft" } };

  yield* campaigns.createCampaign(created);

  return created;
});

/**
 * Edits a draft's own copy and settings, each given part validated as a template first: absent
 * fields keep their value, and null removes the HTML body, the filter or the excluded lists. Only
 * while it is still a draft; a campaign that left draft or was deleted meanwhile is refused, as
 * found.
 */
export const update = Effect.fn("Campaigns.update")(function* (
  campaignId: string,
  change: Schemas.UpdateCampaignPayload,
) {
  const campaigns = yield* CampaignStore;

  yield* validateParts(change);
  yield* listsExist([
    ...(change.listId === undefined ? [] : [change.listId]),
    ...(change.excludeLists ?? []),
  ]);

  yield* campaigns.updateDraft(campaignId, change);

  return yield* campaigns.getCampaign(campaignId);
});

/** Adds a variant to a draft, or replaces the one with its key, and answers the campaign. */
export const setVariant = Effect.fn("Campaigns.setVariant")(function* (
  campaignId: string,
  key: string,
  variant: Schemas.VariantPayload,
) {
  const campaigns = yield* CampaignStore;

  yield* validateParts(variant);
  yield* campaigns.setVariant(campaignId, key, variant);

  return yield* campaigns.getCampaign(campaignId);
});

/** Removes a variant from a draft, and answers the campaign; repeating it changes nothing. */
export const removeVariant = Effect.fn("Campaigns.removeVariant")(function* (
  campaignId: string,
  key: string,
) {
  const campaigns = yield* CampaignStore;

  yield* campaigns.removeVariant(campaignId, key);

  return yield* campaigns.getCampaign(campaignId);
});

/**
 * Deletes a draft and all its copies together. A schedule left behind by an earlier cancel is not
 * chased: if it fires, its wake finds no campaign, is discarded as stale, and the schedule deletes
 * itself.
 */
export const remove = Effect.fn("Campaigns.remove")(function* (campaignId: string) {
  const campaigns = yield* CampaignStore;
  const control = yield* campaigns.getCampaignControl(campaignId);

  if (control.state !== "draft") {
    return yield* new CampaignStateConflict({ state: control.state });
  }

  yield* campaigns.deleteDraft(campaignId);
});

/**
 * Re-sends the wake-up for a campaign that is already queued. Both `send` and `resume` reach this
 * when an earlier call wrote `queued` but its enqueue or its response was lost, which is what
 * makes repeating either call the repair. The token is taken from the same control snapshot that
 * observed queued state, so a concurrent cancel or replacement is not woken from this path.
 */
const wakeQueued = Effect.fn("Campaigns.wakeQueued")(function* (
  campaignId: string,
  runToken: string,
) {
  const campaigns = yield* CampaignStore;
  const wake = yield* CampaignWake;

  yield* wake.enqueue(campaignId, runToken);

  return yield* campaigns.getCampaign(campaignId);
});

export const send = Effect.fn("Campaigns.send")(function* (campaignId: string) {
  const campaigns = yield* CampaignStore;
  const wake = yield* CampaignWake;
  const control = yield* campaigns.getCampaignControl(campaignId);

  switch (control.state) {
    case "draft":
    case "scheduled": {
      const runToken = yield* newIdentifier;
      const now = yield* nowIso;

      // A run another command started first is not woken again: the campaign answers as it is.
      yield* campaigns
        .newRun(
          campaignId,
          { state: control.state, runToken: control.runToken },
          runToken,
          "queued",
          now,
        )
        .pipe(
          Effect.andThen(wake.enqueue(campaignId, runToken)),
          Effect.catchTag("CampaignChanged", () => Effect.void),
        );

      return yield* campaigns.getCampaign(campaignId);
    }

    case "queued":
      return yield* wakeQueued(campaignId, control.runToken);

    default:
      return yield* campaigns.getCampaign(campaignId);
  }
});

export const resume = Effect.fn("Campaigns.resume")(function* (campaignId: string) {
  const campaigns = yield* CampaignStore;
  const wake = yield* CampaignWake;
  const control = yield* campaigns.getCampaignControl(campaignId);

  switch (control.state) {
    case "paused": {
      const runToken = yield* newIdentifier;
      const now = yield* nowIso;

      yield* campaigns
        .newRun(
          campaignId,
          { state: "paused", runToken: control.runToken },
          runToken,
          "queued",
          now,
        )
        .pipe(
          Effect.andThen(wake.enqueue(campaignId, runToken)),
          Effect.catchTag("CampaignChanged", () => Effect.void),
        );

      return yield* campaigns.getCampaign(campaignId);
    }

    case "queued":
      return yield* wakeQueued(campaignId, control.runToken);

    default:
      return yield* campaigns.getCampaign(campaignId);
  }
});

export const schedule = Effect.fn("Campaigns.schedule")(function* (
  campaignId: string,
  sendAt: string,
) {
  const campaigns = yield* CampaignStore;
  const schedules = yield* CampaignSchedule;
  const control = yield* campaigns.getCampaignControl(campaignId);

  if (!(yield* DateTime.isFuture(DateTime.makeUnsafe(sendAt)))) {
    return yield* new SendAtNotInFuture({ sendAt });
  }

  switch (control.state) {
    case "draft":
    case "scheduled": {
      const runToken = yield* newIdentifier;

      // Durable scheduled intent may precede a create failure. The predecessor's schedule, and
      // this one if a cancel lands first, fire stale and delete themselves.
      yield* campaigns
        .newRun(
          campaignId,
          { state: control.state, runToken: control.runToken },
          runToken,
          "scheduled",
          sendAt,
        )
        .pipe(
          Effect.andThen(schedules.create(campaignId, runToken, sendAt)),
          Effect.catchTag("CampaignChanged", () => Effect.void),
        );

      return yield* campaigns.getCampaign(campaignId);
    }

    default:
      return yield* campaigns.getCampaign(campaignId);
  }
});

type Pending = Extract<CampaignControl, { readonly state: "scheduled" | "queued" }>;

const cancellationReachedDestination = (source: Pending, current: CampaignControl) => {
  if (current.runToken !== source.runToken) {
    return false;
  }

  if (source.state === "scheduled" || source.startedAt === undefined) {
    return current.state === "draft";
  }

  return current.state === "paused" && current.pausedReason === "manual";
};

/** Withdraws a pending run. Only the campaign changes: its schedule fires stale and deletes itself. */
export const cancel = Effect.fn("Campaigns.cancel")(function* (campaignId: string) {
  const campaigns = yield* CampaignStore;
  const control = yield* campaigns.getCampaignControl(campaignId);

  switch (control.state) {
    case "draft":
    case "paused":
      return yield* campaigns.getCampaign(campaignId);

    case "sending":
    case "completed":
      return yield* new CampaignStateConflict({ state: control.state });

    case "scheduled":
    case "queued": {
      const source =
        control.state === "scheduled"
          ? { state: "scheduled" as const, runToken: control.runToken }
          : {
              state: "queued" as const,
              runToken: control.runToken,
              started: control.startedAt !== undefined,
            };

      // A refused cancel decides from the campaign as the refusal found it: a concurrent cancel of
      // the same run already reached where this one was going, anything else is a conflict.
      yield* campaigns.cancelCampaign(campaignId, source).pipe(
        Effect.catchTag("CampaignChanged", ({ current }) =>
          Effect.gen(function* () {
            if (current === undefined) {
              return yield* new CampaignNotFound();
            }

            if (!cancellationReachedDestination(control, current)) {
              return yield* new CampaignStateConflict({ state: current.state });
            }
          }),
        ),
      );

      return yield* campaigns.getCampaign(campaignId);
    }
  }
});
