# ADR-0052: A campaign can leave out the people another list reaches

- Status: Accepted
- Date: 2026-12-16
- Authority: Task 7410. The operator asked for a way to send to one list minus the people on another, without building a combined list each time; the design was left to the agent.
- Amends: [ADR-0011](0011-open-recipient-set-and-paced-dispatch.md)'s campaign-segmentation amendment. Besides the filter, a campaign's excluded lists also decide who is a recipient, and a member they leave out likewise gets no row and no count.
- Plan: [0052-campaign-excluded-lists.plan.md](0052-campaign-excluded-lists.plan.md)

## Context

- **The first real use**: a newsletter to a list of about 23,300 that leaves out the about 272 contacts of a product-updates list, who get their own customer mail the same week. Today the only way is a third list holding the difference, built by hand and deleted afterwards.
- **A campaign has one list and an optional filter**, an AND of attribute equalities (ADR-0028). The dispatcher pages the list 50 members a slice and applies the filter before the address read, so a member the filter leaves out costs no read and gets no row and no count (ADR-0011's segmentation amendment). `campaigns check` runs the same decisions dry and counts `filteredOut`.
- **The recipient set is open** (ADR-0011): each slice reads membership and standing as they are when it runs, so a member who joins or leaves mid-run is taken as they are then.
- **Membership has a direct key** `LIST#<listId>/MEMBER#<contactId>` (ADR-0005): whether a contact is on list X is one read, and a list's members sort by contact ID. A page of `listMembers` is therefore a contiguous range of contact IDs.
- **Opt-outs are per list** (ADR-0045, ADR-0047): leaving a list keeps the membership item and adds the list to the address item's `optOuts`. The address item is read for every member a send considers anyway.
- **Low running cost is a hard rule** (ADR-0032).

## Decision

1. **A campaign has an optional `excludeLists`**: one to five distinct list IDs, stored as a string set on its `META` item. `POST /campaigns` takes it; `PATCH /campaigns/:id` replaces it, and `null` removes it, as with `filter`. `campaigns get` and `list` show it. Each list must exist when it is saved: a missing one answers `404 ListNotFound`, as the campaign's own list does.
2. **A member is excluded when they are on an excluded list and have not opted out of it**, that is, when that list would mail them. Someone who left the other list is not reached by it, so this campaign still reaches them. Their mailbox standing does not matter here: a suppressed address is excluded like any other.
3. **The audience is decided before standing, in this order**: the filter (no read), then exclusion, then the opt-out and mailbox status for the campaign's list. An excluded member gets no row and no count and is not in `skipped`, like a filtered one. The dispatcher and `campaigns check` decide through one shared function (`sending/Recipients.ts`). Test sends and previews ignore exclusion, as they ignore the filter.
4. **Exclusion is read live, per slice**: the members of each excluded list between the lowest and the highest contact ID the filter keeps on the page, in one strongly consistent range query per list (paged if it runs past 1 MB), keeping only the page's kept members; the opt-outs come from the address item the slice reads anyway. A contact added to an excluded list mid-run is left out from then on, and one removed is mailed, like any membership change (ADR-0011).
5. **An excluded list deleted mid-run excludes nobody from then on**, as deleting its members one by one would. Its people stay members of the campaign's list with their own standing there, so nobody who opted out is mailed; at worst they get this campaign as well as the other list's mail. `campaigns get` still names the deleted list's ID.
6. **`campaigns check` counts `excluded`** beside `filteredOut`, so the operator sees how many members the exclusion takes out before sending.
7. **The CLI** takes `--exclude-list <listId>` on `campaigns create` and `update` (repeat it per list; on update it replaces the set) and `--clear-exclude-lists` on update.

## Alternatives

- **Build the difference as a list** (the status quo). Works with no code, but it is manual, error-prone, and costs about 8 transactional write units per existing contact to import (two membership items and two checks, 2 units each) and 4 to delete: about 280,000 write units for the December send, against about 470 read units for this design, which are five times cheaper each.
- **Exclude on membership alone, ignoring opt-outs.** Simpler by one condition, and "on the list" read literally. Rejected: someone who left the other list gets neither mail, which defeats the point of leaving out only the people the other mail reaches. Opting out of the excluded list costs no extra read, since the address item is read anyway.
- **Exclude the recipients of earlier campaigns** (no send row on campaign X). The same cost per member, but it depends on send order: the customer mail may go out after the newsletter. Not asked for; a later decision can add it beside `excludeLists`.
- **A general audience expression** (unions, intersections, negated filters). The dispatcher pages exactly one list, and a union would need dedup across lists, which the open, per-slice recipient set (ADR-0011) cannot do without a read per member per list and a row per contact rather than per membership. No need for it.
- **Fold exclusion into `filter`** (a pseudo-attribute such as `!list=<id>`). `filter` is an attribute equality with no reads; mixing a membership read into it would blur both, and its CLI syntax would hide a cost.
- **Sibling campaigns** (ADR-0028's workaround for splits). They split one list's audience; they cannot subtract another list.
- **Fail closed when an excluded list is deleted mid-run** (read each excluded list's `META` every slice and pause). The delete cascade removes members before `META`, so a slice can still see the list and miss members; closing that needs a "deleting" mark on the list and a pause reason no resume can clear. That is a lot of machinery for a rare mistake whose worst case is one extra mail to people who are already subscribed to the campaign's list. Rejected.
- **Refuse deleting a list that a pending campaign excludes.** It needs a reverse reference from list to campaigns, written on every create, update, delete and completion. Rejected for the same reason.
- **Refuse a campaign that excludes its own list.** That campaign would send to nobody, and `campaigns check` shows that plainly (`excluded` equals the members). An update changes one field without reading the other, so the refusal could only be partial. Not done.
- **Read each kept member's membership by key** (`BatchGetItem` of `LIST#<excluded>/MEMBER#<contactId>`, split at 100 keys). Built first and rejected in review: a batch read is charged one read unit per key whether the item exists or not, so the December send would pay about 23,300 read units, nearly all for members of the big list who are not on the small one. The range query pays per 4 KB returned (about 20 membership items a unit): about one unit a slice when the excluded list is much smaller than the campaign's. It costs more only when the excluded list is more than about 20 times denser in the page's ID range than the campaign's list (a small list minus a much bigger one), where both stay a fraction of a cent. Choosing per page between the two would need a member count it does not have; not done.
- **Read memberships through the reverse key** (`CONTACT#<id>/LISTOF#…`, one query per member for all lists). At least 1 read unit per member, and 50 requests a slice. Rejected.

## Consequences

- **Running cost:**
  - a campaign without `excludeLists`: unchanged: the same single address read per member, no new resource, index, permission, queue, invocation or log line;
  - a campaign with it: one strongly consistent range query per excluded list per slice, run concurrently, charged per 4 KB of the excluded list's members it returns (at least one read unit). The December send: about 470 read units (466 slices, about 0.6 excluded members each), a few milliseconds more Lambda time per slice. Excluding a list much denser than the campaign's costs up to one unit per 20 of its members in each page's range. No write, no index, no stored row per excluded member;
  - `campaigns check`: the same query per excluded list per page of 100, on demand only (about 235 read units for the December list);
  - storage: the campaign `META` item grows by about 40 bytes per excluded list.
- **An excluded member leaves no trace in the campaign's rows or counters**; `campaigns check` beforehand is where their number shows, as for the filter.
- **A deleted excluded list stops excluding**: the operator should not delete it while a campaign that excludes it is pending.
- **Deploy:** a normal prod deploy. No stored data changes: a campaign without the attribute decodes as before.

## Confirmation

- `pnpm check`: unit tests for the shared decision (filter, exclusion, opt-out of the excluded list, status), the dispatcher (no row, no count, no send for an excluded member; one range query per excluded list a slice), the check's `excluded` count, the range query and its paging, storage of `excludeLists` (create, update, clear), the schema's bounds and the CLI flags.
- The live `api` suite on its own stage: a campaign excluding a second list is created, checked and sent; only the member not on the excluded list gets mail, and a member who opted out of the excluded list does too.
- A hand check on a fresh test stage through the CLI with SES simulator addresses.
