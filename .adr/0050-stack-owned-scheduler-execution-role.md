# ADR-0050: The stack keeps owning the scheduler execution role

## Status

Accepted

## Context

Alchemy 2.0.0-beta.88 changed the runtime `AWS.Scheduler.CreateSchedule` binding. It used to take the execution role and the group (`CreateSchedule(role, group)`). Now it binds to the schedule's target, `CreateSchedule(queue, { group, role? })`. Without a `role`, it declares its own execution role (`<target>ScheduleExecutionRole`, allowed `sqs:SendMessage` on the queue). Either way, it fills in each request's `Target.Arn` and `Target.RoleArn`.

That generated role does exactly what emailer's `SchedulerRole` ([ADR-0015](0015-one-shot-scheduler-per-campaign.md)) does. But every pending one-shot schedule in prod stores the `RoleArn` it was created with, and EventBridge Scheduler assumes that role when the schedule fires.

## Decision

`CampaignSchedule` binds `CreateSchedule(dispatchQueue, { group: scheduleGroup, role: schedulerRole })` and sends only `Target: { Input }`. The binding fills in the queue ARN and the role. `SchedulerRole` stays a resource of the stack.

## Alternatives

- **Let the binding generate the role and delete `SchedulerRole`** (the simplest code). The next prod deploy would create the generated role and delete `SchedulerRole`. Every campaign scheduled before that deploy and firing after it would then fail to assume its role, so its wake-up would never reach the dispatch queue. Avoiding that would take a one-off migration that rewrites every pending schedule's `RoleArn` right after the deploy. Some wake-ups could still fail in the gap between the deploy and the migration. The role's name and logical id would also follow Alchemy's internal naming, which a later beta could change, and that would break pending schedules again.
- **Keep passing the queue ARN by hand.** This is redundant now that the binding injects it.

## Consequences

- No prod data moves, and the deploy changes no IAM role. The API function's policy keeps `scheduler:CreateSchedule` on the group and `iam:PassRole` on `SchedulerRole`.
- Cost unchanged: IAM roles are free, and requests, invocations and logs are the same.
- The role's permissions stay in `Dispatch.ts`. A change to what Scheduler delivers to (for example, a dead-letter queue) must also update `SchedulerRole`'s policy, since a passed role is not extended by the binding.
