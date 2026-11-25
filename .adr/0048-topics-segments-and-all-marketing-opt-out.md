# ADR-0048: Topics, segments and an opt-out from all marketing

- Status: Proposed
- Date: 2026-11-25
- Authority: On 2026-11-25 (task 4797) the operator decided the topic and segment model: every list is a topic or a segment of one, and marketing, product or service; an unsubscribe from a segment's mail leaves its topic; the unsubscribe page offers to leave all marketing, present and future, never a product or service list; and a later consent sign-up brings the address back to one topic only. The same day he put product news (new courses, customer news) outside marketing, as a category of its own. He set three conditions on the move: no mail is sent, no contact is lost, and every list is copied over cleanly.
- Amends:
  - [ADR-0045](0045-per-list-opt-outs-legal-bases-and-status-read.md), decision 1: an opt-out applies to the topic of the list it came from, and the unsubscribe page offers an opt-out from all marketing. Topics stay independent of each other.
  - [ADR-0047](0047-old-opt-outs-cover-every-list.md), decision 2: a consent sign-up that lifts an opt-out lifts it from its topic.
  - [ADR-0004](0004-sender-owned-one-click-unsubscribe.md): the public unsubscribe function reads the list a link names, and nothing else, to find its topic.
- Plan: [0048-topics-segments-and-all-marketing-opt-out.plan.md](0048-topics-segments-and-all-marketing-opt-out.plan.md)

## Context

- **One-off lists.** The operator builds a list per send (the core members, the launch waitlist, active Pro members, customers, a checkout fix). Under ADR-0045 an opt-out from such a list applies to that list only, so whoever unsubscribes from a launch mail stays mailable through the next launch list, and an opt-out is gone with the list it named.
- **No way out of everything.** The page offers only "this list"; someone who wants no marketing at all has to unsubscribe once per list, and a list created later mails them again.
- **Not all mail is marketing.** Account mail (Infinite's accounts list) must still reach an address that wants no marketing, and so must product news: what changed in a product someone uses or bought, as opposed to promotion.
- **Links already sent name the list they came from.** About 27,000 mails from segment lists went out before this decision; their links name the segment, not its topic.
- **Constraints:** running cost is a hard rule (ADR-0032); the send path keeps one read per recipient; the public unsubscribe function holds the narrowest permission that does its job (ADR-0004).

## Decision

1. **Every list has a kind and a category.** A **topic** is a lasting kind of mail (a newsletter, a product's updates, account mail); a **segment** is a list built for some sends of exactly one topic, and has that topic's category. The category is **marketing** (promotion: a newsletter, a launch), **product** (news about a product the address uses or bought) or **service** (account and transactional notices). Both are fixed when the list is created: `POST /lists` takes `{ name, kind: "topic", category }` or `{ name, kind: "segment", topicId }` (`TopicNotFound` unless `topicId` names a topic), and every list read returns them. The CLI's `lists create` takes `--category` for a topic or `--topic` for a segment.
2. **An opt-out is recorded on the topic.** The signed link, one-click and `POST /subscriptions/opt-out` add the topic of the list they name to `optOuts`; a link minted from now on names the topic itself. An address is opted out of list L when `optOuts` holds L's topic, when it left all lists (ADR-0047) and has not rejoined L's topic, or when L is in the marketing category and the address left all marketing and has not rejoined L's topic. Sends, test sends, `campaigns check`, sign-ups and the status read decide by this one function, given the list's topic and category. A segment ID already in `optOuts` no longer counts: the migration copies it to the topic. Topics stay independent of each other.
3. **"Unsubscribe from all marketing"** is the unsubscribe page's second form. It posts `?scope=marketing` to the same signed link, and one `UpdateItem` sets `leftAllMarketing` on the address item, clears `rejoinedMarketing` and adds the link's topic to `optOuts`. It keeps every marketing list away, including ones created later, and never a product or service list other than the one the link came from: whoever leaves everything from a product mail leaves that product's topic too. The one-click header and the first form opt out of the topic only.
4. **A consent sign-up to a topic brings the address back to that topic only**: it removes the topic from `optOuts` and, for an address that left all lists or all marketing, adds it to `rejoined` or `rejoinedMarketing`, in the same update as today (ADR-0045 §3, ADR-0047 §2). A sign-up to a segment never lifts an opt-out: an address opted out of its topic answers `409 AddressOptedOut` and is not mailed, whatever the basis or key. An existing customer or account holder still never lifts one.
5. **The public unsubscribe function resolves the topic.** It reads the named list's `topicId` and the record version `v` every read checks (one eventually consistent `GetItem` projecting those two) and records the opt-out on the topic; a topic, which names none, and a list that no longer exists record it on the ID the link names. Three IAM denies, as in AWS's fine-grained access examples, limit its `GetItem` to `LIST#` partitions, to the attributes `pk`, `sk`, `v` and `topicId`, and to projected reads, so a read without a projection is refused too. This is what makes the links already sent from segments leave their topic.
6. **The status reads.** `POST /subscriptions/status` answers `optedOut` by the rule above. `addresses status` also returns `leftAllMarketing` and `rejoinedMarketing`. Moving a contact onto an address that left all marketing answers `409 AddressOptedOut`, as for any opt-out.
7. **Prod moves over in a one-off migration**, after an on-demand backup and a dry run: it gives every list its kind, category and topic by the operator's mapping, creates the topics the mapping adds, and copies each opt-out recorded on a segment to its topic. It deletes nothing and leaves campaigns and drafts as they are. It runs before the deploy, since the old code ignores the new attributes and the new code requires them, and is deleted after its prod run.

## Alternatives

- **The simplest: per-list opt-outs as they are, plus a page option that writes every existing list into `optOuts`.** Rejected: lists created later would mail those people, and one-off lists would keep needing per-list opt-outs.
- **A topic as a tag on contacts instead of on lists.** Moves the opt-out off the list a send uses, so every send would have to read tags per recipient. Rejected for cost and complexity.
- **New links name the topic, and the public function reads nothing.** No read per unsubscribe, but the 27,000 links already sent name segments, so their opt-outs would land on lists that sends to the topic ignore. Rejected: it would mail people who unsubscribed.
- **Decide at send time against the topic and all its segments** (the topic item listing its segments). No read in the public function, but every send to a segment reads its topic too, the decision checks a set per recipient, and a deleted segment's opt-outs drop out of it. Rejected.
- **Links keep naming the list sent from, and the function always resolves it.** A deleted segment would turn its links' opt-outs into dead IDs. Rejected; new links name the topic, so deleting a segment loses nothing.
- **A segment's sign-up lifting its topic's opt-out.** Segments are built by import for one send; a sign-up form that brings someone back belongs to a topic. Rejected.
- **Reusing `leftAllLists` and `rejoined` for all marketing.** A second "all marketing" opt-out must clear the rejoined marketing topics but keep the other rejoined topics. Rejected for separate attributes.
- **Two categories, product news counted as marketing or as service.** As marketing, "all marketing" would end the news a customer expects about what they bought; as service, a product list would never offer a way out but its own topic. Rejected for a third category that an opt-out from all marketing leaves alone.
- **A `scope` field in the token.** The page's second button would need a second signed link per mail. Rejected: the page's form posts `?scope=marketing` to the same link.

## Consequences

- **Leaving a launch mail leaves the launch topic,** and every later segment of it; leaving all marketing is one click.
- **A segment deleted while links minted before this decision still point at it** loses those links' way to its topic: they then record an opt-out on the dead ID. The migration's six pre-topic segments should stay until their mail is old.
- **The public function can now read** with `GetItem`: only a list item's topic and version, enforced by IAM.
- **A deleted topic still counts.** Lists can be deleted; a segment keeps the `topicId` of a topic deleted after it, so its sends and links still use the opt-outs recorded on that ID. No new segment can name it (`TopicNotFound`).
- **Running cost:**
  - sends and `campaigns check`: none; the member listing already reads the list item and now returns it; the send path keeps one read per recipient;
  - test sends: one strongly consistent list read per call (1 RRU), operator only;
  - sign-ups: the state read now reads the list with the address, and the confirmation mail and the single opt-in no longer read it again, so a sign-up that joins or mails costs the same; one answered without either (already subscribed, undeliverable, refused) and the status read gain one list read (1 RRU). Confirmations: none, they read the list already. Each answer depends on the list's topic and category, so the decision itself brings these;
  - opt-outs: `POST /subscriptions/opt-out` and each public click (signed link, one-click or either form) read the list's topic once, eventually consistent (0.5 RRU), besides their one `UpdateItem`;
  - a consent rejoin of an address that left all marketing: the same `UpdateItem` with one more `ADD`; about 40 bytes per rejoined topic;
  - storage: about 30 bytes per list item, about 20 bytes per address item that leaves all marketing; list items carry no new index attribute, so no index write or storage;
  - creating a segment: one read of its topic;
  - the migration: a one-off strongly consistent scan, one update per list and per copied opt-out, and an on-demand backup kept until the operator removes it;
  - no new resource, index, queue, Lambda or log volume.
- **Deploy:** the migration, then a prod deploy with `--force`, then the migration's dry run again to show nothing is left to move.

## Confirmation

- `pnpm check`: unit tests for the rule (topic, segment, all marketing on marketing, product and service lists, rejoins), the list kinds and their creation, the opt-out writes, the page's two forms, the sign-up refusals, the status records and the migration's planning.
- The live `subscriptions` and `unsubscribe` suites on their own stage: a segment's signed link leaves its topic and the other segment; "all marketing" keeps a marketing topic created later away and a product and a service topic mailable; a consent sign-up brings back one topic; the status read answers each.
- The migration's dry run and its counts after the run on prod.
