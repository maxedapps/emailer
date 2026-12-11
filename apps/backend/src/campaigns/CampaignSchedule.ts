import type * as scheduler from "@distilled.cloud/aws/scheduler";
import { SchedulerUnavailable } from "@emailer/api/Errors";
import * as AWS from "@alchemy.run/aws";
import { Context, Effect, Layer } from "effect";

import {
  dispatchQueue,
  encodeDispatchMessage,
  scheduleGroup,
  schedulerRole,
} from "../sending/Dispatch.ts";
import { unavailable } from "../Errors.ts";

export const campaignSchedule = (
  createSchedule: (
    request: AWS.Scheduler.CreateScheduleRequest,
  ) => Effect.Effect<scheduler.CreateScheduleOutput, scheduler.CreateScheduleError>,
) =>
  ({
    create: (campaignId: string, runToken: string, sendAt: string) =>
      encodeDispatchMessage({ campaignId, runToken }).pipe(
        Effect.orDie,
        Effect.flatMap((Input) =>
          createSchedule({
            Name: runToken,
            // at() takes seconds; the contract's timestamp carries milliseconds.
            ScheduleExpression: `at(${sendAt.slice(0, 19)})`,
            ScheduleExpressionTimezone: "UTC",
            ActionAfterCompletion: "DELETE",
            ClientToken: runToken,
            // The binding fills in the dispatch queue's ARN and the execution role.
            Target: { Input },
          }),
        ),
        Effect.mapError(unavailable(SchedulerUnavailable, "schedule")),
        Effect.asVoid,
      ),
  }) as const;

/**
 * One-shot EventBridge schedules that wake a campaign at its send time, each named by its run
 * token. Nothing deletes one: it deletes itself once it has fired, and the fire of a schedule its
 * campaign has moved on from is discarded as stale.
 */
export class CampaignSchedule extends Context.Service<CampaignSchedule>()(
  "emailer/backend/CampaignSchedule",
  {
    make: Effect.gen(function* () {
      return campaignSchedule(
        yield* AWS.Scheduler.CreateSchedule(yield* dispatchQueue, {
          group: yield* scheduleGroup,
          role: yield* schedulerRole,
        }),
      );
    }),
  },
) {
  static readonly layer = Layer.effect(CampaignSchedule)(CampaignSchedule.make).pipe(
    Layer.provide(AWS.Scheduler.CreateScheduleHttp),
  );
}
