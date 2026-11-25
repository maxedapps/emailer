# Plan: Topics, segments and an opt-out from all marketing (ADR-0048)

## Goal

Every list is a topic or a segment of one, marketing, product or service. An opt-out from a segment's mail leaves its topic; the page offers "Unsubscribe from all marketing"; a consent sign-up brings back one topic. Prod's lists move over with no mail sent and nothing lost. Non-goals: changing campaigns, the token format or Infinite's integration payloads.

## Tasks

1. **Lists:** `ContactList` and `CreateListPayload` as topic or segment, with `category` (marketing, product or service); storage writes and reads them; a segment's creation reads its topic (`TopicNotFound`). CLI `lists create --category | --topic`. Unit tests.
2. **The rule:** `optedOutOf(state, scope)` with the list's topic and category (`OptOutScope`); `leftAllMarketing` and `rejoinedMarketing` on the address item; `addressStatus(email, scope)`; `listMembers` returns the list it reads. Unit tests for every branch.
3. **Callers:** dispatcher, `campaigns check` and test sends pass the list's scope; links name the topic. Unit tests.
4. **Sign-ups:** `subscriptionState` reads the list with the address; the rejoin lifts the topic; a segment's sign-up never lifts; the status read; the API opt-out records on the topic; the contact move refuses an address that left all marketing. Unit tests.
5. **Public function:** resolves the list's topic with an IAM-limited `GetItem`; the page's second form posts `?scope=marketing`, which writes `leftAllMarketing` and the link's topic; three IAM denies limit the read. Unit tests of the page; `aws iam simulate-principal-policy` on the stage.
6. **API and CLI:** `addresses status` returns the new attributes; README.
7. **Live suites** (`subscriptions`, `unsubscribe`): the segment link, all marketing, a later topic, a service topic, a rejoin. Every live fixture creates lists with a kind.
8. **Migration script** with a unit-tested plan of its writes; dry run on prod once the operator confirms the mapping; then backup, run, recount, deploy; then delete the script.

## Evidence

The unsubscribe page's two states on the test stage (screenshots), the key files and snippets, and the migration's counts (per list: kind, category, topic, members, opt-outs to copy; before and after).

## Open questions

- The operator's final mapping (orchestrator), after his answers on the product topics.

## Settled findings

- medium bug: `topicOf` reads eventually consistently, so an opt-out right after a segment's creation could miss the item and record the segment's own ID, which no check reads — investigated: links minted from now on name the topic, and a missed read of a topic records that same ID; links already sent name segments created days before. What remains is an API opt-out within about a second of the segment's creation, through a key created in between, which no operator flow produces.
- medium bug: the decision raises steady-state cost (status read and unanswered sign-ups +1 RRU, opt-outs +0.5 RRU plus one serial round trip, test sends +1 RRU) against ADR-0032 — open: asked the operator (task 4797) whether the key carries each list's topic and category, which makes status, sign-ups and API opt-outs cost what they do today, and whether ADR-0032 takes an exception for the click and test-send reads that links already sent require.
