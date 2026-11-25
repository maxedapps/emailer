import { DateTime, Effect, Option, Schema, SchemaTransformation } from "effect";

export const maxNameLength = 200;

const maxSubjectLength = 200;

export const maxTextBytes = 64 * 1024;

export const maxHtmlBytes = 256 * 1024;

export const maxEmailLength = 254;

export const maxAttributeEntries = 20;

export const maxAttributeKeyLength = 64;

const maxAttributeValueLength = 512;

/** The most contacts one import or attribute merge call takes: one transaction's worth. */
export const maxBatchEntries = 20;

/**
 * The most recipients one test send reaches. It goes out synchronously inside the API's 60-second
 * budget, and at SES's slowest pace of one message a second twenty still fit.
 */
export const maxTestRecipients = 20;

const minPageSize = 1;

export const maxPageSize = 100;

export const defaultPageSize = 25;

const utf8 = new TextEncoder();

const utf8ByteLength = (value: string): number => utf8.encode(value).length;

export const utf8ByteCeiling = (maxBytes: number) =>
  Schema.makeFilter((value: string) =>
    utf8ByteLength(value) <= maxBytes ? undefined : `Expected at most ${maxBytes} UTF-8 bytes`,
  );

export const normalizeEmailAddress = (value: string): string => {
  const trimmed = value.trim();
  const separator = trimmed.lastIndexOf("@");

  if (separator <= 0) {
    return trimmed;
  }

  return `${trimmed.slice(0, separator)}@${trimmed.slice(separator + 1).toLowerCase()}`;
};

/**
 * The one address derivation every address-keyed item uses: `EMAIL#` uniqueness reservations and
 * the `ADDRESS#` item holding consent and suppression. Both are therefore case-insensitive, while a
 * stored `email` keeps its local-part case.
 */
export const mailboxKey = (email: string): string => email.trim().toLowerCase();

/** Addresses that name one mailbox twice are one recipient named twice. */
const distinctMailboxes = (emails: ReadonlyArray<string>) =>
  new Set(emails.map(mailboxKey)).size === emails.length
    ? undefined
    : "Expected each address to appear at most once";

const mailboxPattern =
  /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;

const isoUtcPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export const EntityId = Schema.String.check(Schema.isUUID(4));

export type EntityId = typeof EntityId.Type;

export const Timestamp = Schema.String.check(
  Schema.isPattern(isoUtcPattern, { message: "Expected an ISO-8601 UTC timestamp" }),
  // Parsing alone can roll an impossible calendar date into the next month.
  Schema.makeFilter((value: string) =>
    Option.exists(DateTime.make(value), (instant) => DateTime.formatIso(instant) === value)
      ? undefined
      : "Expected a valid calendar instant in canonical ISO-8601 UTC format",
  ),
);

export type Timestamp = typeof Timestamp.Type;

export const NormalizedEmailAddress = Schema.String.check(
  Schema.isMaxLength(maxEmailLength),
  Schema.isPattern(mailboxPattern, { message: "Expected an ASCII email address" }),
);

/**
 * An address exactly as the SES account suppression list stores it. SES keeps the case it received
 * and its management APIs require an exact match, so nothing here changes case: only surrounding
 * whitespace is trimmed. Local rows key on `mailboxKey` regardless.
 */
export const ListedEmailAddress = Schema.String.pipe(
  Schema.decodeTo(NormalizedEmailAddress, SchemaTransformation.trim()),
);

export type ListedEmailAddress = typeof ListedEmailAddress.Type;

export const EmailAddress = Schema.String.pipe(
  Schema.decodeTo(
    NormalizedEmailAddress,
    SchemaTransformation.transform({
      decode: normalizeEmailAddress,
      encode: (value: string) => value,
    }),
  ),
);

export type EmailAddress = typeof EmailAddress.Type;

export const EntityName = Schema.String.pipe(
  Schema.decodeTo(
    Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(maxNameLength)),
    SchemaTransformation.trim(),
  ),
);

export type EntityName = typeof EntityName.Type;

export const CampaignSubject = Schema.String.pipe(
  Schema.decodeTo(
    Schema.String.check(
      Schema.isNonEmpty(),
      Schema.isMaxLength(maxSubjectLength),
      Schema.isPattern(/^[^\r\n]*$/, { message: "Expected a single-line subject" }),
    ),
    SchemaTransformation.trim(),
  ),
);

export type CampaignSubject = typeof CampaignSubject.Type;

export const CampaignText = Schema.String.check(Schema.isNonEmpty(), utf8ByteCeiling(maxTextBytes));

export type CampaignText = typeof CampaignText.Type;

export const CampaignHtml = Schema.String.check(Schema.isNonEmpty(), utf8ByteCeiling(maxHtmlBytes));

export type CampaignHtml = typeof CampaignHtml.Type;

/** The parts of a copy, each a template rendered per recipient. */
export const TemplatePart = Schema.Literals(["subject", "text", "html"]);

export type TemplatePart = typeof TemplatePart.Type;

const maxLanguageLength = 35;

const canonicalLanguage = (tag: string): string | undefined => {
  try {
    return Intl.getCanonicalLocales(tag)[0];
  } catch {
    return undefined;
  }
};

/**
 * A copy's language as a BCP 47 tag, such as `en` or `de-DE`, which names months and days in its
 * dates. It is stored in canonical case; absent means English.
 */
export const Language = Schema.String.check(
  Schema.isMaxLength(maxLanguageLength),
  Schema.makeFilter((tag: string) =>
    canonicalLanguage(tag) === undefined
      ? "Expected a BCP 47 language tag, such as en or de-DE"
      : undefined,
  ),
).pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transform({
      decode: (tag: string) => canonicalLanguage(tag) ?? tag,
      encode: (tag: string) => tag,
    }),
  ),
);

export type Language = typeof Language.Type;

/** The language of a copy that names none. */
export const defaultLanguage: Language = "en";

const AttributeKey = Schema.String.check(
  Schema.isNonEmpty(),
  Schema.isMaxLength(maxAttributeKeyLength),
);

const AttributeValue = Schema.String.check(Schema.isMaxLength(maxAttributeValueLength));

/**
 * Bounded caller-supplied attributes. The key bound is `isPropertyNames` plus `isMaxProperties`
 * rather than a check on the `Record` key schema: a key check narrows which properties are
 * *selected*, so an over-long key would be silently dropped instead of rejected.
 */
export const ContactAttributes = Schema.Record(Schema.String, AttributeValue).check(
  Schema.isPropertyNames(AttributeKey),
  Schema.isMaxProperties(maxAttributeEntries),
);

export type ContactAttributes = typeof ContactAttributes.Type;

/**
 * A merge patch for a contact's attributes (RFC 7396): a string sets a key, null removes it, and a
 * key left out keeps its value.
 */
export const AttributePatch = Schema.Record(Schema.String, Schema.NullOr(AttributeValue)).check(
  Schema.isPropertyNames(AttributeKey),
  Schema.isMaxProperties(maxAttributeEntries),
);

export type AttributePatch = typeof AttributePatch.Type;

export const Contact = Schema.Struct({
  id: EntityId,
  email: NormalizedEmailAddress,
  name: Schema.optional(EntityName),
  attributes: Schema.optional(ContactAttributes),
  createdAt: Timestamp,
});

export type Contact = typeof Contact.Type;

/** Whether a list's mail is marketing, which an address may leave all of at once, or service. */
export const ListCategory = Schema.Literals(["marketing", "product", "service"]);

export type ListCategory = typeof ListCategory.Type;

const listFields = { id: EntityId, name: EntityName, createdAt: Timestamp };

/** A lasting kind of mail, which an opt-out leaves (ADR-0048). */
const TopicList = Schema.Struct({
  ...listFields,
  kind: Schema.Literal("topic"),
  category: ListCategory,
});

/** A list built for some sends of one topic, whose category it has: its opt-outs leave the topic. */
const SegmentList = Schema.Struct({
  ...listFields,
  kind: Schema.Literal("segment"),
  category: ListCategory,
  topicId: EntityId,
});

export const ContactList = Schema.Union([TopicList, SegmentList]);

export type ContactList = typeof ContactList.Type;

export const RejectionCode = Schema.Literals([
  "message-rejected",
  "identity-not-verified",
  "sending-paused",
  "rate-limited",
  "invalid-request",
]);

export type RejectionCode = typeof RejectionCode.Type;

export const CampaignProgress = Schema.Struct({
  accepted: Schema.Natural,
  rejected: Schema.Natural,
  uncertain: Schema.Natural,
  skipped: Schema.Natural,
});

export type CampaignProgress = typeof CampaignProgress.Type;

export const CampaignFeedback = Schema.Struct({
  bounced: Schema.Natural,
  complained: Schema.Natural,
});

export type CampaignFeedback = typeof CampaignFeedback.Type;

export const PauseReason = Schema.Literals([
  "sending-paused",
  "daily-quota",
  "rate-limited",
  "reputation",
  "feedback",
  "manual",
]);

export type PauseReason = typeof PauseReason.Type;

export const CampaignState = Schema.Literals([
  "draft",
  "scheduled",
  "queued",
  "sending",
  "paused",
  "completed",
]);

export type CampaignState = typeof CampaignState.Type;

export const CampaignSubmission = Schema.Union([
  Schema.Struct({ state: Schema.Literal("draft") }),
  Schema.Struct({
    state: Schema.Literal("scheduled"),
    sendAt: Timestamp,
  }),
  Schema.Struct({
    state: Schema.Literal("queued"),
    queuedAt: Timestamp,
  }),
  Schema.Struct({
    state: Schema.Literal("sending"),
    queuedAt: Timestamp,
    startedAt: Timestamp,
    progress: CampaignProgress,
    feedback: CampaignFeedback,
  }),
  Schema.Struct({
    state: Schema.Literal("paused"),
    queuedAt: Timestamp,
    startedAt: Timestamp,
    progress: CampaignProgress,
    feedback: CampaignFeedback,
    reason: PauseReason,
  }),
  Schema.Struct({
    state: Schema.Literal("completed"),
    queuedAt: Timestamp,
    startedAt: Timestamp,
    finishedAt: Timestamp,
    progress: CampaignProgress,
    feedback: CampaignFeedback,
  }),
]);

export type CampaignSubmission = typeof CampaignSubmission.Type;

export const CampaignSummary = Schema.Struct({
  id: EntityId,
  listId: EntityId,
  subject: CampaignSubject,
  createdAt: Timestamp,
  submission: CampaignSubmission,
  /** AND of attribute equalities; absent or `{}` means the whole list. */
  filter: Schema.optionalKey(ContactAttributes),
});

export type CampaignSummary = typeof CampaignSummary.Type;

export const CampaignBody = Schema.Struct({
  text: CampaignText,
  html: Schema.optionalKey(CampaignHtml),
  language: Schema.optionalKey(Language),
});

export type CampaignBody = typeof CampaignBody.Type;

/** The key the campaign's own copy — its subject, text and HTML — is sent and recorded under. */
export const defaultCopy = "default";

export const maxVariants = 50;

const maxTargetingEntries = 4;

/**
 * A `when` as stored, in UTF-8 JSON. Every rule of ASCII within the entry bounds fits, even one of
 * quotes, which JSON escapes; the cap only stops control characters and wide characters from
 * pushing fifty rules past one item.
 */
const maxRuleBytes = 5 * 1024;

export const maxPercent = 100;

/**
 * Which copy a recipient got. Short, and a valid SES tag value, which allows only ASCII letters,
 * digits, `_` and `-`.
 */
export const CopyKey = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_-]{1,32}$/, {
    message: "Expected 1 to 32 ASCII letters, digits, _ or -",
  }),
);

export type CopyKey = typeof CopyKey.Type;

/** An alternate copy's key: any copy key but the one the campaign's own copy holds. */
export const VariantKey = CopyKey.check(
  Schema.makeFilter((key: string) =>
    key === defaultCopy ? `"${defaultCopy}" names the campaign's own copy` : undefined,
  ),
);

/**
 * How a variant is chosen: `when` targets contacts whose attributes equal every entry, `percent`
 * takes that share of everyone no `when` targeted. Each branch declares the other selector as
 * `Never`, so a rule naming both, which would otherwise decode as the first branch with the second
 * selector dropped, is refused.
 */
const targeted = {
  when: Schema.Record(Schema.String, AttributeValue).check(
    Schema.isPropertyNames(AttributeKey),
    Schema.isMinProperties(1),
    Schema.isMaxProperties(maxTargetingEntries),
    Schema.makeFilter((when: Readonly<Record<string, string>>) =>
      utf8ByteLength(JSON.stringify(when)) <= maxRuleBytes
        ? undefined
        : `Expected the rule to encode to at most ${maxRuleBytes} bytes`,
    ),
  ),
  percent: Schema.optionalKey(Schema.Never),
};

const split = {
  percent: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxPercent })),
  when: Schema.optionalKey(Schema.Never),
};

/** A variant's rule without its content: what a campaign's default body records. */
export const VariantRoute = Schema.Union([
  Schema.Struct({ key: VariantKey, ...targeted }),
  Schema.Struct({ key: VariantKey, ...split }),
]);

export type VariantRoute = typeof VariantRoute.Type;

const variantContent = {
  subject: CampaignSubject,
  text: CampaignText,
  html: Schema.optionalKey(CampaignHtml),
  language: Schema.optionalKey(Language),
};

/** A variant as set: its rule and content, under the key its path names. */
export const VariantPayload = Schema.Union([
  Schema.Struct({ ...targeted, ...variantContent }),
  Schema.Struct({ ...split, ...variantContent }),
]);

export type VariantPayload = typeof VariantPayload.Type;

export const Variant = Schema.Union([
  Schema.Struct({ key: VariantKey, ...targeted, ...variantContent }),
  Schema.Struct({ key: VariantKey, ...split, ...variantContent }),
]);

export type Variant = typeof Variant.Type;

/** The percent variants' shares together; the default copy takes what is left of 100. */
export const splitPercent = (routes: ReadonlyArray<{ readonly percent?: number }>) =>
  routes.reduce((sum, route) => sum + (route.percent ?? 0), 0);

/**
 * A campaign's variant rules, in the order they are tried. Keys name one copy each. Setting a
 * variant checks the count and the percents against the stored rules, so their refusals are typed.
 */
export const VariantRoutes = Schema.Array(VariantRoute).check(
  Schema.isMaxLength(maxVariants),
  Schema.makeFilter((routes: ReadonlyArray<{ readonly key: string }>) =>
    new Set(routes.map((route) => route.key)).size === routes.length
      ? undefined
      : "Expected each variant key at most once",
  ),
  Schema.makeFilter((routes: ReadonlyArray<{ readonly percent?: number }>) =>
    splitPercent(routes) <= maxPercent
      ? undefined
      : `Expected the percents to add up to at most ${maxPercent}`,
  ),
);

export type VariantRoutes = typeof VariantRoutes.Type;

/** How often a copy, or a whole campaign, was opened: by how many recipients, and in all. */
export const OpenCounts = Schema.Struct({ unique: Schema.Natural, total: Schema.Natural });

export type OpenCounts = typeof OpenCounts.Type;

/** A started campaign's opens, in all and for each of its copies, opened or not (ADR-0042). */
export const CampaignOpens = Schema.Struct({
  ...OpenCounts.fields,
  copies: Schema.Record(CopyKey, OpenCounts),
});

export type CampaignOpens = typeof CampaignOpens.Type;

/**
 * A campaign is its summary, which `list` answers alone, plus its own copy's body, the rules of
 * any alternate copies and, once it has started sending, its opens; each variant's content is read
 * on its own.
 */
export const Campaign = Schema.Struct({
  ...CampaignSummary.fields,
  ...CampaignBody.fields,
  variants: Schema.optionalKey(VariantRoutes),
  opens: Schema.optionalKey(CampaignOpens),
});

export type Campaign = typeof Campaign.Type;

/** Whether a mailbox takes mail at all, whichever list sends it. */
export const MailboxStatus = Schema.Literals(["mailable", "suppressed", "bouncing"]);

export type MailboxStatus = typeof MailboxStatus.Type;

/** Whether a mailbox takes mail from one list: `unsubscribed` means it opted out of that list. */
export const AddressStatus = Schema.Literals([
  "mailable",
  "unsubscribed",
  "suppressed",
  "bouncing",
]);

export type AddressStatus = typeof AddressStatus.Type;

/** Why an address takes no mail from a list. */
export const UnmailableStatus = AddressStatus.pick(["unsubscribed", "suppressed", "bouncing"]);

export type UnmailableStatus = typeof UnmailableStatus.Type;

/**
 * Why a campaign recipient got no message: the address takes no mail from the list, or their copy
 * could not be rendered for them.
 */
export const SkipReason = Schema.Literals([...UnmailableStatus.literals, "unrenderable"]);

export type SkipReason = typeof SkipReason.Type;

export const SuppressionReason = Schema.Literals(["bounce", "complaint"]);

export type SuppressionReason = typeof SuppressionReason.Type;

const maxConsentWordingLength = 1000;

/** IPv6 in its longest textual form, with an embedded IPv4 address, is 45 characters. */
const maxIpLength = 45;

/** What the subscriber agreed to, exactly as the site showed it. */
export const ConsentWording = Schema.String.check(
  Schema.isNonEmpty(),
  Schema.isMaxLength(maxConsentWordingLength),
);

/** An address as the calling site saw it, kept as consent evidence rather than parsed. */
export const IpAddress = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(maxIpLength));

/**
 * Why a member may be mailed, where it happened (the form, page or checkout the caller names) and,
 * where something was shown, the wording, exactly (ADR-0045, ADR-0046). On `consent` they agreed;
 * an `existingCustomer` bought and was told they may object (§7(3) UWG); an `accountHolder` has an
 * account, which only service notices may go to, so no wording is claimed. Only consent brings back
 * an address that left a list.
 */
const shown = { source: EntityName, wording: ConsentWording };

const ConsentBasis = Schema.Struct({ basis: Schema.Literal("consent"), ...shown });

const ExistingCustomerBasis = Schema.Struct({
  basis: Schema.Literal("existingCustomer"),
  ...shown,
});

const AccountHolderBasis = Schema.Struct({
  basis: Schema.Literal("accountHolder"),
  source: EntityName,
});

/** The basis an import names for each member it adds: always explicit (ADR-0046). */
export const LegalBasis = Schema.Union([ConsentBasis, ExistingCustomerBasis, AccountHolderBasis]);

export type LegalBasis = typeof LegalBasis.Type;

/**
 * The basis a sign-up names. It is `consent` unless named, the only one a double opt-in key takes,
 * which is what a public sign-up form sends.
 */
export const SignUpBasis = Schema.Union([
  Schema.Struct({
    basis: Schema.Literal("consent").pipe(Schema.withDecodingDefaultKey(Effect.succeed("consent"))),
    ...shown,
  }),
  ExistingCustomerBasis,
  AccountHolderBasis,
]);

/** Where the member joined, from which address when the caller saw one. */
const joinEvidence = {
  listId: EntityId,
  source: EntityName,
  ip: Schema.optional(IpAddress),
};

/** What the member agreed to or was told, whichever way they joined. */
const consentEvidence = { ...joinEvidence, wording: ConsentWording };

/** A double opt-in: asked for on the site, then confirmed through the mailed link. */
const DoubleOptInConsent = Schema.Struct({
  ...consentEvidence,
  requestedAt: Timestamp,
  confirmedAt: Timestamp,
  confirmIp: IpAddress,
});

/** A single opt-in, or an import on consent: the member joined at once (ADR-0037). */
const SingleOptInConsent = Schema.Struct({ ...consentEvidence, subscribedAt: Timestamp });

/** An existing customer enrolled after a purchase, or imported as one (ADR-0045). */
const ExistingCustomerRecord = Schema.Struct({
  basis: Schema.Literal("existingCustomer"),
  ...consentEvidence,
  subscribedAt: Timestamp,
});

/** An account holder enrolled with their account, or imported as one (ADR-0046). */
const AccountHolderRecord = Schema.Struct({
  basis: Schema.Literal("accountHolder"),
  ...joinEvidence,
  subscribedAt: Timestamp,
});

/**
 * The evidence a member may be mailed. Each way of joining has its own shape, which tells them
 * apart; the existing customer's comes first, since it holds a single opt-in's fields too.
 */
export const ConsentRecord = Schema.Union([
  ExistingCustomerRecord,
  AccountHolderRecord,
  DoubleOptInConsent,
  SingleOptInConsent,
]);

export type ConsentRecord = typeof ConsentRecord.Type;

/** A sign-up waiting for its confirmation link to be used. */
export const PendingConfirmation = Schema.Struct({
  listId: EntityId,
  requestedAt: Timestamp,
  expiresAt: Timestamp,
});

export type PendingConfirmation = typeof PendingConfirmation.Type;

/**
 * Account-list presence is always reported: `null` means SES has no entry. `optOuts` names the
 * topics the address left, which none of their lists may mail (ADR-0045, ADR-0048); a segment's ID
 * there is from before ADR-0048 and counts no more. `leftAllLists` marks an address that opted out
 * before ADR-0045, which no list may mail but those of the topics in `rejoined`, joined again on
 * consent since (ADR-0047). `leftAllMarketing` keeps every marketing list away but those of the
 * topics in `rejoinedMarketing` (ADR-0048). The local suppression is an optional key because it
 * may not exist.
 */
export const AddressRecord = Schema.Struct({
  email: ListedEmailAddress,
  status: MailboxStatus,
  optOuts: Schema.Array(EntityId),
  leftAllLists: Schema.Boolean,
  rejoined: Schema.Array(EntityId),
  leftAllMarketing: Schema.Boolean,
  rejoinedMarketing: Schema.Array(EntityId),
  suppression: Schema.optionalKey(
    Schema.Struct({
      reason: SuppressionReason,
      suppressedAt: Timestamp,
      bounceSubType: Schema.optionalKey(Schema.String),
      complaintFeedbackType: Schema.optionalKey(Schema.String),
      complaintSubType: Schema.optionalKey(Schema.String),
    }),
  ),
  transientBounces: Schema.Array(Schema.String),
  consents: Schema.Array(ConsentRecord),
  pending: Schema.Array(PendingConfirmation),
  accountSuppression: Schema.NullOr(
    Schema.Struct({
      reason: SuppressionReason,
      lastUpdateTime: Timestamp,
    }),
  ),
});

export type AddressRecord = typeof AddressRecord.Type;

export const CreateContactPayload = Schema.Struct({
  email: EmailAddress,
  name: Schema.optional(EntityName),
  attributes: Schema.optional(ContactAttributes),
});

export type CreateContactPayload = typeof CreateContactPayload.Type;

/** A topic names its category; a segment names its topic and takes the topic's category. */
export const CreateListPayload = Schema.Union([
  Schema.Struct({ name: EntityName, kind: Schema.Literal("topic"), category: ListCategory }),
  Schema.Struct({ name: EntityName, kind: Schema.Literal("segment"), topicId: EntityId }),
]);

export type CreateListPayload = typeof CreateListPayload.Type;

export const CreateCampaignPayload = Schema.Struct({
  listId: EntityId,
  subject: CampaignSubject,
  text: CampaignText,
  html: Schema.optionalKey(CampaignHtml),
  language: Schema.optionalKey(Language),
  /** AND of attribute equalities; absent or `{}` means the whole list. */
  filter: Schema.optionalKey(ContactAttributes),
});

export type CreateCampaignPayload = typeof CreateCampaignPayload.Type;

export const ScheduleCampaignPayload = Schema.Struct({ sendAt: Timestamp });

export type ScheduleCampaignPayload = typeof ScheduleCampaignPayload.Type;

/**
 * `optionalKey(NullOr(...))` rather than `optional`: absent leaves the field alone and an explicit
 * null clears it. Plain `optional` would additionally admit `{ name: undefined }`, a third state
 * with no meaning that the typed client can genuinely construct.
 */
export const UpdateContactPayload = Schema.Struct({
  email: Schema.optionalKey(EmailAddress),
  name: Schema.optionalKey(Schema.NullOr(EntityName)),
  /** Merged into the contact's attributes; null removes them all. */
  attributes: Schema.optionalKey(Schema.NullOr(AttributePatch)),
});

export type UpdateContactPayload = typeof UpdateContactPayload.Type;

/**
 * A draft edit of the campaign's own copy and settings, with `UpdateContactPayload`'s convention:
 * absent leaves a field alone, and null removes an optional one — the HTML body, the language so
 * dates are English, or the filter so the campaign goes to the whole list. Variants are set and removed one at a time.
 */
export const UpdateCampaignPayload = Schema.Struct({
  listId: Schema.optionalKey(EntityId),
  subject: Schema.optionalKey(CampaignSubject),
  text: Schema.optionalKey(CampaignText),
  html: Schema.optionalKey(Schema.NullOr(CampaignHtml)),
  language: Schema.optionalKey(Schema.NullOr(Language)),
  filter: Schema.optionalKey(Schema.NullOr(ContactAttributes)),
});

export type UpdateCampaignPayload = typeof UpdateCampaignPayload.Type;

export const UpdateListPayload = Schema.Struct({
  name: EntityName,
});

export type UpdateListPayload = typeof UpdateListPayload.Type;

export const PageSize = Schema.Int.check(
  Schema.isBetween({ minimum: minPageSize, maximum: maxPageSize }),
);

export type PageSize = typeof PageSize.Type;

const isTimestamp = Schema.is(Timestamp);

const isEntityId = Schema.is(EntityId);

/**
 * Entity listings page in created order, so the cursor is the two domain values that order is
 * built from, joined: `<createdAt>#<id>`. It is validated here, at the boundary, rather than
 * parsed into a pair — the value a page reports is then exactly the value the next request
 * accepts, at every layer, and a database key is still never taken from a caller.
 */
export const EntityCursor = Schema.String.check(
  Schema.makeFilter((value: string) => {
    const separator = value.indexOf("#");

    return separator > 0 &&
      isTimestamp(value.slice(0, separator)) &&
      isEntityId(value.slice(separator + 1))
      ? undefined
      : "Expected a <createdAt>#<id> cursor";
  }),
);

export type EntityCursor = typeof EntityCursor.Type;

export const page = <Item extends Schema.Top, Cursor extends Schema.Top>(
  item: Item,
  cursor: Cursor,
) => Schema.Struct({ items: Schema.Array(item), nextCursor: Schema.optional(cursor) });

export const ImportContactEntry = Schema.Struct({
  email: EmailAddress,
  name: Schema.optional(EntityName),
  attributes: Schema.optional(ContactAttributes),
});

const importEntries = Schema.Array(ImportContactEntry).check(Schema.isNonEmpty());

/**
 * Two entries sharing a mailbox key are rejected rather than sent: in one call they would become two
 * actions against one item, which `TransactWriteItems` refuses outright, and across calls the second
 * would only repeat the first.
 */
const eachMailboxOnce = Schema.makeFilter(
  (file: { readonly contacts: ReadonlyArray<{ readonly email: string }> }) =>
    distinctMailboxes(file.contacts.map((entry) => entry.email)),
);

/** A whole import file as the CLI reads it, of any size; it sends the file in payloads. */
export const ImportContactsFile = Schema.Struct({ contacts: importEntries }).check(eachMailboxOnce);

/**
 * One batch of an import. `consent`, when given, is the basis recorded for each contact the batch
 * newly adds to the list (ADR-0045, ADR-0046).
 */
export const ImportContactsPayload = Schema.Struct({
  contacts: importEntries.check(Schema.isMaxLength(maxBatchEntries)),
  consent: Schema.optionalKey(LegalBasis),
}).check(eachMailboxOnce);

export type ImportContactsPayload = typeof ImportContactsPayload.Type;

/**
 * Converged state, not a delta: for every submitted address this reports the contact it resolves
 * to and that the contact is now a member, so a repeated import returns an identical body.
 */
export const ImportContactsResult = Schema.Struct({
  contacts: Schema.Array(
    Schema.Struct({ email: NormalizedEmailAddress, contactId: EntityId, member: Schema.Boolean }),
  ),
});

export type ImportContactsResult = typeof ImportContactsResult.Type;

/** A new name and an attribute patch for the contact holding an address; absent changes nothing. */
export const AttributeUpdate = Schema.Struct({
  email: EmailAddress,
  name: Schema.optionalKey(EntityName),
  attributes: Schema.optionalKey(AttributePatch),
});

const attributeUpdates = Schema.Array(AttributeUpdate).check(Schema.isNonEmpty());

/** A whole attribute file as the CLI reads it, of any size; it sends the file in payloads. */
export const SetAttributesFile = Schema.Struct({ contacts: attributeUpdates }).check(
  eachMailboxOnce,
);

/** Patches merged into the contacts holding these addresses. */
export const SetAttributesPayload = Schema.Struct({
  contacts: attributeUpdates.check(Schema.isMaxLength(maxBatchEntries)),
}).check(eachMailboxOnce);

export type SetAttributesPayload = typeof SetAttributesPayload.Type;

/** One entry per address, in payload order: its contact, or that no contact holds it. */
export const SetAttributesResult = Schema.Struct({
  contacts: Schema.Array(
    Schema.Union([
      Schema.Struct({
        email: NormalizedEmailAddress,
        outcome: Schema.Literal("updated"),
        contactId: EntityId,
      }),
      Schema.Struct({ email: NormalizedEmailAddress, outcome: Schema.Literal("not-found") }),
    ]),
  ),
});

export type SetAttributesResult = typeof SetAttributesResult.Type;

/**
 * Who a copy is rendered for: the contact holding `as`, and the copy named by `variant`, or else
 * the copy the campaign's rules choose for that contact.
 */
const renderedAs = { as: EmailAddress, variant: Schema.optional(CopyKey) };

/** A copy rendered for one contact, as they would get it. */
export const RenderPayload = Schema.Struct(renderedAs);

export type RenderPayload = typeof RenderPayload.Type;

export const RenderedCopy = Schema.Struct({
  copy: CopyKey,
  subject: Schema.String,
  text: Schema.String,
  html: Schema.optional(Schema.String),
});

export type RenderedCopy = typeof RenderedCopy.Type;

/**
 * A test goes only to the addresses named here, each at most once. It is rendered as the contact
 * holding `as`, or with no contact, so every fallback shows; `variant` picks the copy, else the
 * campaign's own (or, with `as`, the one its rules choose).
 */
export const TestSendPayload = Schema.Struct({
  to: Schema.Array(EmailAddress).check(
    Schema.isNonEmpty(),
    Schema.isMaxLength(maxTestRecipients),
    Schema.makeFilter(distinctMailboxes),
  ),
  as: Schema.optional(EmailAddress),
  variant: Schema.optional(CopyKey),
});

export type TestSendPayload = typeof TestSendPayload.Type;

export const TestSendOutcome = Schema.Union([
  Schema.Struct({
    email: NormalizedEmailAddress,
    outcome: Schema.Literal("accepted"),
    messageId: Schema.String,
  }),
  Schema.Struct({
    email: NormalizedEmailAddress,
    outcome: Schema.Literal("skipped"),
    reason: UnmailableStatus,
  }),
  Schema.Struct({
    email: NormalizedEmailAddress,
    outcome: Schema.Literal("rejected"),
    rejectionCode: RejectionCode,
  }),
  Schema.Struct({ email: NormalizedEmailAddress, outcome: Schema.Literal("uncertain") }),
]);

export type TestSendOutcome = typeof TestSendOutcome.Type;

/** One entry per recipient, in the order they were given. */
export const TestSendResult = Schema.Struct({ recipients: Schema.Array(TestSendOutcome) });

export type TestSendResult = typeof TestSendResult.Type;

const maxConfirmUrlLength = 2000;

/**
 * The page on the integrating site that confirms a sign-up. Absolute and `https:`, since the link
 * carries the confirmation's secret.
 */
export const ConfirmUrl = Schema.String.check(
  Schema.isMaxLength(maxConfirmUrlLength),
  Schema.makeFilter((value: string) =>
    URL.parse(value)?.protocol === "https:" ? undefined : "Expected an absolute https: URL",
  ),
);

/**
 * A scoped API key as listed: what it may do, never its secret. A key with a confirm page signs up
 * with double opt-in; one without adds subscribers at once, single opt-in (ADR-0037).
 */
export const ApiKey = Schema.Struct({
  id: EntityId,
  name: EntityName,
  lists: Schema.NonEmptyArray(EntityId),
  confirmUrl: Schema.optionalKey(ConfirmUrl),
  createdAt: Timestamp,
});

export type ApiKey = typeof ApiKey.Type;

export const CreateApiKeyPayload = Schema.Struct({
  name: EntityName,
  // Stored as a string set, which DynamoDB refuses outright when it holds a value twice.
  lists: Schema.NonEmptyArray(EntityId).check(
    Schema.makeFilter((lists: ReadonlyArray<string>) =>
      new Set(lists).size === lists.length ? undefined : "Expected each list at most once",
    ),
  ),
  confirmUrl: Schema.optionalKey(ConfirmUrl),
});

export type CreateApiKeyPayload = typeof CreateApiKeyPayload.Type;

/** A key as created: the only time its credential is shown. */
export const CreatedApiKey = Schema.Struct({ ...ApiKey.fields, key: Schema.String });

export type CreatedApiKey = typeof CreatedApiKey.Type;

/**
 * A sign-up from an integrating site. `ip` is the subscriber's address as the site saw it, kept as
 * evidence; a server-side enrolment that saw none leaves it out.
 */
export const SubscribePayload = Schema.Struct({
  listId: EntityId,
  email: EmailAddress,
  name: Schema.optional(EntityName),
  attributes: Schema.optional(ContactAttributes),
  consent: SignUpBasis,
  ip: Schema.optional(IpAddress),
});

export type SubscribePayload = typeof SubscribePayload.Type;

/** A confirmation mail went out; the subscriber joins once they use its link. */
export const ConfirmationSent = Schema.TaggedStruct("ConfirmationSent", {});

/** The address is already on the list, so no mail went out. */
export const AlreadySubscribed = Schema.TaggedStruct("AlreadySubscribed", {});

/** `<mailbox>.<listId>.<secret>`, where the secret is 43 base64url characters. */
const maxConfirmationTokenLength = maxEmailLength + 1 + 36 + 1 + 43;

/**
 * The token from a confirmation link, exactly as the site received it. The service parses it, so a
 * token that is not one answers `ConfirmationNotFound` like any other link that does not work.
 */
const ConfirmationToken = Schema.String.check(
  Schema.isNonEmpty(),
  Schema.isMaxLength(maxConfirmationTokenLength),
);

/** A confirmation from the site's page. `ip` is the subscriber's address as the site saw it. */
export const ConfirmPayload = Schema.Struct({ token: ConfirmationToken, ip: IpAddress });

export type ConfirmPayload = typeof ConfirmPayload.Type;

/** The subscriber is on the list. */
export const Subscribed = Schema.TaggedStruct("Subscribed", { listId: EntityId });

/** An address on one of the key's lists: to opt out, or to read its status. */
export const ListAddressPayload = Schema.Struct({ listId: EntityId, email: EmailAddress });

export type ListAddressPayload = typeof ListAddressPayload.Type;

/**
 * Where an address stands with a list, as a sign-up would find it. `undeliverable` (suppressed or
 * bouncing) answers ahead of `optedOut`.
 */
export const SubscriptionStatus = Schema.Struct({
  status: Schema.Literals(["subscribed", "notSubscribed", "optedOut", "undeliverable"]),
});

export type SubscriptionStatus = typeof SubscriptionStatus.Type;

/** Where a campaign check continues: after the member it last read. */
export const CheckPayload = Schema.Struct({ cursor: Schema.optional(EntityId) });

export type CheckPayload = typeof CheckPayload.Type;

/** What a check found about one recipient's render. */
export const CheckFinding = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("failure"),
    email: NormalizedEmailAddress,
    copy: CopyKey,
    message: Schema.String,
  }),
  /** A contact field the copy uses is missing or blank, so its fallback shows. */
  Schema.Struct({
    kind: Schema.Literal("fallback"),
    email: NormalizedEmailAddress,
    copy: CopyKey,
    field: Schema.String,
  }),
  /** A contact field the copy uses holds a value that renders oddly. */
  Schema.Struct({
    kind: Schema.Literal("odd-value"),
    email: NormalizedEmailAddress,
    copy: CopyKey,
    field: Schema.String,
    problem: Schema.Literals(["surrounding-whitespace", "line-break"]),
  }),
]);

export type CheckFinding = typeof CheckFinding.Type;

/**
 * One page of a campaign check: how many members it read, how many the filter left out, how many
 * it would skip and why, how many it rendered per copy, and what it found. `nextCursor` continues.
 */
export const CheckPage = Schema.Struct({
  members: Schema.Int,
  filteredOut: Schema.Int,
  skipped: Schema.Record(UnmailableStatus, Schema.Int),
  rendered: Schema.Record(CopyKey, Schema.Int),
  findings: Schema.Array(CheckFinding),
  nextCursor: Schema.optional(EntityId),
});

export type CheckPage = typeof CheckPage.Type;

/** One recipient who opened a campaign: who, which copy, when first and how often. */
export const Opener = Schema.Struct({
  contactId: EntityId,
  email: NormalizedEmailAddress,
  copy: CopyKey,
  firstOpenedAt: Timestamp,
  opens: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
});

export type Opener = typeof Opener.Type;

/**
 * One page of a campaign's send rows, filtered to those opened: a page can hold no opener and still
 * name a next cursor, which is the last row's contact.
 */
export const OpenersPage = page(Opener, EntityId);

export type OpenersPage = typeof OpenersPage.Type;

/** A short-lived public link to a campaign's rendered preview. */
export const PreviewLink = Schema.Struct({ url: Schema.String, expiresAt: Timestamp });

export type PreviewLink = typeof PreviewLink.Type;
