import * as Schemas from "@emailer/api/Schemas";
import { Cache, Clock, Data, Duration, Effect, ErrorReporter, Predicate, Schedule } from "effect";

import { unsubscribeLink } from "../consent/Unsubscribe.ts";
import { newIdentifier, nowIso } from "../Identifiers.ts";
import { CampaignWake } from "./Dispatch.ts";
import { accepted, failureOutcomes, Mail, Mailer, submissionTimeout } from "./Mailer.ts";
import { postalAddress } from "./Message.ts";
import { RunAlerts } from "./RunAlerts.ts";
import { SendGuard } from "./SendGuard.ts";
import { compileCopy } from "./Templates.ts";
import { chooseVariant, matchesAttributes } from "./Variants.ts";
import { AudienceStore } from "../storage/Audience.ts";
import { CampaignStore } from "../storage/Campaigns.ts";
import { operationTimeout } from "../storage/Items.ts";
import { scopeOf } from "../storage/Lists.ts";

import type { DispatchMessage } from "./Dispatch.ts";
import type { MessageContent } from "./Message.ts";
import type { RunPauseReason } from "./RunAlerts.ts";

/**
 * Members per invocation. One page is the only loop shape, so every two-page
 * campaign exercises continuation.
 */
export const memberPageSize = 50;

/**
 * Per-run bounce and complaint thresholds. Integer arithmetic only.
 */
const breaker = {
  bounce: { minimumAccepted: 200, percent: 5 },
  complaint: { minimumAccepted: 1000, perMille: 1 },
} as const;

/**
 * The first member's limiter delay already exceeds the remaining invocation
 * budget. Returning normally would acknowledge the SQS message and drop the
 * work; failing fails the invocation, so SQS redelivers. That is the expected
 * way out of a saturated limiter, so it is reported as a warning.
 */
export class SliceOverrun extends Data.TaggedError("SliceOverrun") {
  override get [ErrorReporter.severity]() {
    return "Warn" as const;
  }
}

/** A throttled send backs off 1 s, 2 s and 4 s; any other answer is final. */
const throttleBackoff = Schedule.exponential("1 second").pipe(
  Schedule.upTo({ times: 3 }),
  Schedule.while(({ input }) => Predicate.isTagged(input, "SendThrottled")),
);

/**
 * A retry that would run past the deadline. It ends the retries and settles like the throttle it
 * answers, so the row is final before the invocation is.
 */
class RetryOutOfTime extends Data.TaggedError("RetryOutOfTime") {}

/**
 * Whether an attempt that waits `delay` for its slot, then submits, settles and pauses the run,
 * still finishes before `deadline`.
 */
const fitsBefore = (deadline: number, delay: Duration.Duration) =>
  Effect.map(Clock.currentTimeMillis, (now) =>
    Duration.isLessThanOrEqualTo(
      Duration.sum(delay, Duration.sum(submissionTimeout, Duration.times(operationTimeout, 2))),
      Duration.millis(deadline - now),
    ),
  );

/**
 * One page of a campaign run. A write that finds the run is no longer the campaign's ends the slice
 * as `RunSuperseded`: the wake-up that started it was stale, or went stale while it ran. A slice
 * that pauses or completes the run alerts the operator (ADR-0043).
 */
export const runSlice = Effect.fn("Dispatching.runSlice")(
  function* (message: DispatchMessage, deadline: number) {
    const campaigns = yield* CampaignStore;
    const audience = yield* AudienceStore;
    const wake = yield* CampaignWake;
    const guards = yield* SendGuard;
    const alerts = yield* RunAlerts;

    const pause = (reason: RunPauseReason, cursor: string | undefined) =>
      campaigns
        .pauseRun(message.campaignId, message.runToken, reason, cursor)
        .pipe(Effect.flatMap((run) => alerts.paused(run, reason)));

    const complete = nowIso.pipe(
      Effect.flatMap((now) => campaigns.completeRun(message.campaignId, message.runToken, now)),
      Effect.flatMap(alerts.completed),
    );

    // Names this slice on the checkpoint it writes, so a retried checkpoint is recognised as its own.
    const sliceId = yield* newIdentifier;

    const {
      listId,
      subject,
      cursor: previous,
      filter,
      run,
    } = yield* campaigns.beginRun(message.campaignId, message.runToken, yield* nowIso);

    const guard = yield* guards.current;

    if (guard.refusal !== undefined) {
      yield* pause(guard.refusal, previous);

      return;
    }

    if (
      (run.accepted >= breaker.bounce.minimumAccepted &&
        run.bounced * 100 >= run.accepted * breaker.bounce.percent) ||
      (run.accepted >= breaker.complaint.minimumAccepted &&
        run.complained * 1000 >= run.accepted * breaker.complaint.perMille)
    ) {
      yield* pause("feedback", previous);

      return;
    }

    // A list deleted mid-run leaves nobody to send to, so the run completes.
    const members = yield* audience
      .listMembers(listId, memberPageSize, previous)
      .pipe(Effect.catchTag("ListNotFound", () => Effect.undefined));

    if (members === undefined) {
      yield* complete;

      return;
    }

    const { page } = members;
    const scope = scopeOf(members.list);

    // The rules are read once per slice, and a copy is read and compiled the first time a member of
    // the slice gets it: a copy nobody here gets is never read. Copies only change in a draft, so
    // they hold all run.
    const { routes } = yield* campaigns.getRoutes(message.campaignId);
    const postal = yield* postalAddress;

    const copies = yield* Cache.make({
      capacity: Schemas.maxVariants + 1,
      lookup: (key: Schemas.CopyKey) =>
        (key === Schemas.defaultCopy
          ? Effect.map(campaigns.getBody(message.campaignId), (body) => ({ subject, ...body }))
          : campaigns.getVariantContent(message.campaignId, key)
        ).pipe(Effect.flatMap(compileCopy)),
    });

    // ExclusiveStartKey of the last member this slice finished (skip, settle, or
    // already-claimed). A budget overrun before sending N checkpoints here so
    // the next page starts after N-1.
    let lastProcessed: string | undefined;

    const enqueueAfterCheckpoint = (next: string) =>
      campaigns
        .checkpoint(message.campaignId, message.runToken, sliceId, previous, next)
        .pipe(Effect.andThen(wake.enqueue(message.campaignId, message.runToken)));

    for (const member of page.items) {
      // A member the filter excludes is not a recipient, so it gets no row and no
      // counter; re-paging re-evaluates the same pure function, so nothing needs
      // recording; it sits before the status read so a miss costs no read.
      if (filter !== undefined && !matchesAttributes(filter, member.attributes)) {
        lastProcessed = member.id;
        continue;
      }

      const status = yield* audience.addressStatus(member.email, scope);
      const now = yield* nowIso;

      if (status !== "mailable") {
        // Skipped now or settled by an earlier slice, either way this member is done.
        yield* campaigns.skipRecipient(
          message.campaignId,
          message.runToken,
          member.id,
          member.email,
          status,
          now,
        );

        lastProcessed = member.id;
        continue;
      }

      // Chosen from the attributes this slice read and recorded by the claim, so a redelivered page
      // or a later attribute change cannot send this member a second or different copy. Read before
      // the deadline check, so a slow read can only defer a member it has not claimed.
      const variant =
        (yield* chooseVariant(message.campaignId, member, routes))?.key ?? Schemas.defaultCopy;

      // Minted before the claim: a claimed row is only ever settled by a submission, so a link that
      // cannot be minted must stop the slice while the member is still unclaimed. It names the
      // topic, which outlives a segment (ADR-0048).
      const unsubscribeUrl = yield* unsubscribeLink({
        mailbox: member.email,
        listId: scope.topicId,
      }).pipe(Effect.orDie);

      // Rendered before the claim too, so a copy this member's values break is an ordinary skip.
      const rendered = yield* Cache.get(copies, variant).pipe(
        Effect.flatMap((copy) =>
          copy.render({ contact: member, unsubscribeUrl, postalAddress: postal }),
        ),
        Effect.map((content) => ({ content })),
        Effect.catchTags({
          InvalidTemplate: ({ _tag }) => Effect.succeed({ failure: _tag }),
          Unrenderable: ({ _tag }) => Effect.succeed({ failure: _tag }),
        }),
      );

      // The error's message can quote the member's values, so only its kind is logged;
      // `campaigns check` names the recipient and the reason.
      if ("failure" in rendered) {
        yield* Effect.logWarning("recipient unrenderable", {
          campaignId: message.campaignId,
          variant,
          error: rendered.failure,
        });

        yield* campaigns.skipRecipient(
          message.campaignId,
          message.runToken,
          member.id,
          member.email,
          "unrenderable",
          now,
        );

        lastProcessed = member.id;
        continue;
      }

      const delay = yield* guards.slot(guard.limit);

      if (!(yield* fitsBefore(deadline, delay))) {
        if (lastProcessed === undefined) {
          return yield* new SliceOverrun();
        }

        yield* enqueueAfterCheckpoint(lastProcessed);

        return;
      }

      const sendId = yield* newIdentifier;

      const claimed = yield* campaigns.claimRecipient(
        message.campaignId,
        message.runToken,
        member.id,
        member.email,
        variant,
        sendId,
        now,
      );

      if (claimed === "already-claimed") {
        lastProcessed = member.id;
        continue;
      }

      const pauseReason = yield* submitClaimed({
        recipient: member.email,
        content: rendered.content,
        unsubscribeUrl,
        campaignId: message.campaignId,
        sendId,
        variant,
        contactId: member.id,
        limit: guard.limit,
        firstDelay: delay,
        deadline,
      });

      if (pauseReason !== undefined) {
        yield* pause(pauseReason, member.id);

        return;
      }

      lastProcessed = member.id;
    }

    if (page.nextCursor === undefined) {
      yield* complete;

      return;
    }

    yield* enqueueAfterCheckpoint(page.nextCursor);
  },
  (slice, message) =>
    Effect.catchTag(slice, "RunSuperseded", () =>
      Effect.logInfo("stale wake discarded", {
        campaignId: message.campaignId,
        runToken: message.runToken,
        disposition: "stale",
      }),
    ),
);

/** Submits a claimed member and settles its row; answers why the run must pause, if it must. */
const submitClaimed = Effect.fn("Dispatching.submitClaimed")(function* (input: {
  readonly recipient: string;
  readonly content: MessageContent;
  readonly unsubscribeUrl: string;
  readonly campaignId: string;
  readonly sendId: string;
  readonly variant: Schemas.CopyKey;
  readonly contactId: string;
  readonly limit: number;
  readonly firstDelay: Duration.Duration;
  readonly deadline: number;
}) {
  const mailer = yield* Mailer;
  const campaigns = yield* CampaignStore;
  const guards = yield* SendGuard;

  const { recipient, content, unsubscribeUrl, campaignId, sendId, variant, contactId } = input;

  const mail = Mail.Campaign({ content, unsubscribeUrl, campaignId, contactId, sendId, variant });

  // One attempt waits for its pacing slot and sends. The first attempt's slot is the one already
  // checked against the time budget; a retry reserves its own once it has backed off, and checks it
  // the same way.
  const sendOnce = Effect.gen(function* () {
    const { attempt } = yield* Schedule.CurrentMetadata;

    if (attempt === 0) {
      yield* Effect.sleep(input.firstDelay);
    } else {
      const delay = yield* guards.slot(input.limit);

      if (!(yield* fitsBefore(input.deadline, delay))) {
        return yield* new RetryOutOfTime();
      }

      yield* Effect.sleep(delay);
    }

    return yield* mailer.send(recipient, mail);
  });

  const settlement = yield* Effect.retry(sendOnce, throttleBackoff).pipe(
    Effect.map(accepted),
    Effect.catchTags({ ...failureOutcomes, RetryOutOfTime: failureOutcomes.SendThrottled }),
  );

  const finishedAt = yield* nowIso;

  // Another attempt settled this row, or the campaign is gone: the send happened either way.
  yield* campaigns
    .settleRecipient(campaignId, sendId, contactId, settlement, finishedAt)
    .pipe(
      Effect.catchTag("SettlementNotApplied", () =>
        Effect.logWarning("settlement not applied", { campaignId, sendId }),
      ),
    );

  return settlement.outcome === "rejected" &&
    (settlement.rejectionCode === "rate-limited" || settlement.rejectionCode === "sending-paused")
    ? settlement.rejectionCode
    : undefined;
});
