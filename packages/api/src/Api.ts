import { Context, Data, Schema } from "effect";
import {
  HttpApi,
  HttpApiEndpoint,
  HttpApiError,
  HttpApiGroup,
  HttpApiMiddleware,
  HttpApiSchema,
  HttpApiSecurity,
} from "effect/http-api";

import * as Errors from "./Errors.ts";
import * as Schemas from "./Schemas.ts";

/** The operator's token, which every administrative endpoint requires. */
export class AdminAuthorization extends HttpApiMiddleware.Service<AdminAuthorization>()(
  "emailer/Api/AdminAuthorization",
  {
    requiredForClient: true,
    security: { bearer: HttpApiSecurity.bearer },
    error: Errors.Unauthorized,
  },
) {}

/**
 * How a key's sign-ups join a list (ADR-0037): through a link mailed to the subscriber and
 * confirmed on the site's page, or at once.
 */
export type OptIn = Data.TaggedEnum<{
  Double: { readonly confirmUrl: string };
  Single: {};
}>;

export const OptIn = Data.taggedEnum<OptIn>();

/** The scoped key a request came with: the lists it may act on, and how its sign-ups opt in. */
export class Integration extends Context.Service<
  Integration,
  {
    readonly keyId: string;
    readonly lists: ReadonlyArray<string>;
    readonly optIn: OptIn;
  }
>()("emailer/Api/Integration") {}

/** A scoped key, which only the sign-up endpoints accept. Checking it reads storage. */
export class SubscriptionAuthorization extends HttpApiMiddleware.Service<
  SubscriptionAuthorization,
  { provides: Integration; requires: never }
>()("emailer/Api/SubscriptionAuthorization", {
  requiredForClient: true,
  security: { bearer: HttpApiSecurity.bearer },
  error: [Errors.Unauthorized, Errors.StorageUnavailable],
}) {}

const listingQuery = {
  cursor: Schema.optional(Schemas.EntityCursor),
  limit: Schema.optional(Schemas.PageSize),
};

/** Member listings page by member sort key, which is the contact's identifier. */
const memberQuery = {
  cursor: Schema.optional(Schemas.EntityId),
  limit: Schema.optional(Schemas.PageSize),
};

/**
 * Every endpoint can refuse a malformed request, and every endpoint reads or writes storage. Each
 * adds exactly the other errors it can answer.
 */
const storage = [HttpApiError.BadRequestNoContent, Errors.StorageUnavailable] as const;

class ContactsGroup extends HttpApiGroup.make("contacts")
  .add(
    HttpApiEndpoint.post("create", "/", {
      payload: Schemas.CreateContactPayload,
      success: Schemas.Contact.pipe(HttpApiSchema.status(201)),
      error: [...storage, Errors.EmailAlreadyUsed],
    }),
    HttpApiEndpoint.get("list", "/", {
      query: listingQuery,
      success: Schemas.page(Schemas.Contact, Schemas.EntityCursor),
      error: storage,
    }),
    // Static segments win over ":id" in the router regardless of declaration order.
    HttpApiEndpoint.post("setAttributes", "/attributes", {
      payload: Schemas.SetAttributesPayload,
      success: Schemas.SetAttributesResult,
      error: [...storage, Errors.ContactChanged, Errors.TooManyAttributes],
    }),
    HttpApiEndpoint.get("getByEmail", "/by-email", {
      query: { email: Schemas.EmailAddress },
      success: Schemas.Contact,
      error: [...storage, Errors.ContactNotFound],
    }),
    HttpApiEndpoint.get("get", "/:id", {
      params: { id: Schemas.EntityId },
      success: Schemas.Contact,
      error: [...storage, Errors.ContactNotFound],
    }),
    HttpApiEndpoint.patch("update", "/:id", {
      params: { id: Schemas.EntityId },
      payload: Schemas.UpdateContactPayload,
      success: Schemas.Contact,
      error: [
        ...storage,
        Errors.ContactNotFound,
        Errors.EmailAlreadyUsed,
        Errors.AddressOptedOut,
        Errors.ContactChanged,
        Errors.TooManyAttributes,
      ],
    }),
    HttpApiEndpoint.delete("remove", "/:id", {
      params: { id: Schemas.EntityId },
      success: HttpApiSchema.NoContent,
      error: [...storage, Errors.ContactNotFound, Errors.ContactChanged],
    }),
  )
  .prefix("/contacts") {}

class ListsGroup extends HttpApiGroup.make("lists")
  .add(
    HttpApiEndpoint.post("create", "/", {
      payload: Schemas.CreateListPayload,
      success: Schemas.ContactList.pipe(HttpApiSchema.status(201)),
      error: [...storage, Errors.TopicNotFound],
    }),
    HttpApiEndpoint.get("get", "/:id", {
      params: { id: Schemas.EntityId },
      success: Schemas.ContactList,
      error: [...storage, Errors.ListNotFound],
    }),
    HttpApiEndpoint.get("list", "/", {
      query: listingQuery,
      success: Schemas.page(Schemas.ContactList, Schemas.EntityCursor),
      error: storage,
    }),
    HttpApiEndpoint.patch("update", "/:id", {
      params: { id: Schemas.EntityId },
      payload: Schemas.UpdateListPayload,
      success: Schemas.ContactList,
      error: [...storage, Errors.ListNotFound],
    }),
    HttpApiEndpoint.delete("remove", "/:id", {
      params: { id: Schemas.EntityId },
      success: HttpApiSchema.NoContent,
      error: [...storage, Errors.ListNotFound],
    }),
    HttpApiEndpoint.get("listMembers", "/:listId/members", {
      params: { listId: Schemas.EntityId },
      query: memberQuery,
      success: Schemas.page(Schemas.Contact, Schemas.EntityId),
      error: [...storage, Errors.ListNotFound],
    }),
    HttpApiEndpoint.put("addContact", "/:listId/members/:contactId", {
      params: { listId: Schemas.EntityId, contactId: Schemas.EntityId },
      success: HttpApiSchema.NoContent,
      error: [...storage, Errors.ContactNotFound, Errors.ListNotFound],
    }),
    HttpApiEndpoint.delete("removeContact", "/:listId/members/:contactId", {
      params: { listId: Schemas.EntityId, contactId: Schemas.EntityId },
      success: HttpApiSchema.NoContent,
      error: [...storage, Errors.ListNotFound],
    }),
    HttpApiEndpoint.post("import", "/:listId/contacts", {
      params: { listId: Schemas.EntityId },
      payload: Schemas.ImportContactsPayload,
      success: Schemas.ImportContactsResult,
      error: [...storage, Errors.ListNotFound, Errors.ContactChanged, Errors.TooManyAttributes],
    }),
  )
  .prefix("/lists") {}

class CampaignsGroup extends HttpApiGroup.make("campaigns")
  .add(
    HttpApiEndpoint.post("create", "/", {
      payload: Schemas.CreateCampaignPayload,
      success: Schemas.Campaign.pipe(HttpApiSchema.status(201)),
      error: [...storage, Errors.ListNotFound, Errors.InvalidTemplate],
    }),
    HttpApiEndpoint.get("list", "/", {
      query: listingQuery,
      success: Schemas.page(Schemas.CampaignSummary, Schemas.EntityCursor),
      error: storage,
    }),
    HttpApiEndpoint.get("get", "/:id", {
      params: { id: Schemas.EntityId },
      success: Schemas.Campaign,
      error: [...storage, Errors.CampaignNotFound],
    }),
    HttpApiEndpoint.patch("update", "/:id", {
      params: { id: Schemas.EntityId },
      payload: Schemas.UpdateCampaignPayload,
      success: Schemas.Campaign,
      error: [
        ...storage,
        Errors.CampaignNotFound,
        Errors.ListNotFound,
        Errors.CampaignStateConflict,
        Errors.InvalidTemplate,
      ],
    }),
    HttpApiEndpoint.delete("remove", "/:id", {
      params: { id: Schemas.EntityId },
      success: HttpApiSchema.NoContent,
      error: [
        ...storage,
        Errors.CampaignNotFound,
        Errors.CampaignStateConflict,
        Errors.DraftChanged,
      ],
    }),
    HttpApiEndpoint.get("getVariant", "/:id/variants/:key", {
      params: { id: Schemas.EntityId, key: Schemas.VariantKey },
      success: Schemas.Variant,
      error: [...storage, Errors.CampaignNotFound, Errors.VariantNotFound],
    }),
    HttpApiEndpoint.put("setVariant", "/:id/variants/:key", {
      params: { id: Schemas.EntityId, key: Schemas.VariantKey },
      payload: Schemas.VariantPayload,
      success: Schemas.Campaign,
      error: [
        ...storage,
        Errors.CampaignNotFound,
        Errors.CampaignStateConflict,
        Errors.DraftChanged,
        Errors.TooManyVariants,
        Errors.SplitOverfull,
        Errors.InvalidTemplate,
      ],
    }),
    HttpApiEndpoint.delete("removeVariant", "/:id/variants/:key", {
      params: { id: Schemas.EntityId, key: Schemas.VariantKey },
      success: Schemas.Campaign,
      error: [
        ...storage,
        Errors.CampaignNotFound,
        Errors.CampaignStateConflict,
        Errors.DraftChanged,
      ],
    }),
    HttpApiEndpoint.post("preview", "/:id/preview", {
      params: { id: Schemas.EntityId },
      success: Schemas.PreviewLink,
      error: [...storage, Errors.CampaignNotFound],
    }),
    HttpApiEndpoint.post("render", "/:id/render", {
      params: { id: Schemas.EntityId },
      payload: Schemas.RenderPayload,
      success: Schemas.RenderedCopy,
      error: [
        ...storage,
        Errors.CampaignNotFound,
        Errors.VariantNotFound,
        Errors.ContactNotFound,
        Errors.RenderFailed,
      ],
    }),
    HttpApiEndpoint.post("check", "/:id/check", {
      params: { id: Schemas.EntityId },
      payload: Schemas.CheckPayload,
      success: Schemas.CheckPage,
      // A variant the rules named can be removed by a draft edit while the check runs.
      error: [...storage, Errors.CampaignNotFound, Errors.ListNotFound, Errors.VariantNotFound],
    }),
    HttpApiEndpoint.post("test", "/:id/test", {
      params: { id: Schemas.EntityId },
      payload: Schemas.TestSendPayload,
      success: Schemas.TestSendResult,
      // A send checks the account and its reputation alarms before anything goes out.
      error: [
        ...storage,
        Errors.EmailServiceUnavailable,
        Errors.AlarmsUnavailable,
        Errors.CampaignNotFound,
        // The campaign's list names the topic the copy's unsubscribe link leaves (ADR-0048).
        Errors.ListNotFound,
        Errors.VariantNotFound,
        Errors.ContactNotFound,
        Errors.RenderFailed,
        Errors.SendingPaused,
      ],
    }),
    HttpApiEndpoint.get("opens", "/:id/opens", {
      params: { id: Schemas.EntityId },
      query: { cursor: Schema.optional(Schemas.EntityId) },
      success: Schemas.OpenersPage,
      error: [...storage, Errors.CampaignNotFound],
    }),
    HttpApiEndpoint.post("send", "/:id/send", {
      params: { id: Schemas.EntityId },
      success: Schemas.Campaign,
      error: [...storage, Errors.CampaignNotFound, Errors.QueueUnavailable],
    }),
    HttpApiEndpoint.post("resume", "/:id/resume", {
      params: { id: Schemas.EntityId },
      success: Schemas.Campaign,
      error: [...storage, Errors.CampaignNotFound, Errors.QueueUnavailable],
    }),
    HttpApiEndpoint.post("schedule", "/:id/schedule", {
      params: { id: Schemas.EntityId },
      payload: Schemas.ScheduleCampaignPayload,
      success: Schemas.Campaign,
      error: [
        ...storage,
        Errors.CampaignNotFound,
        Errors.SendAtNotInFuture,
        Errors.SchedulerUnavailable,
      ],
    }),
    HttpApiEndpoint.post("cancel", "/:id/cancel", {
      params: { id: Schemas.EntityId },
      success: Schemas.Campaign,
      error: [...storage, Errors.CampaignNotFound, Errors.CampaignStateConflict],
    }),
  )
  .prefix("/campaigns") {}

class AddressesGroup extends HttpApiGroup.make("addresses")
  .add(
    HttpApiEndpoint.get("status", "/status", {
      query: { email: Schemas.ListedEmailAddress },
      success: Schemas.AddressRecord,
      error: [...storage, Errors.EmailServiceUnavailable],
    }),
    HttpApiEndpoint.post("unsuppress", "/unsuppress", {
      payload: Schema.Struct({ email: Schemas.ListedEmailAddress }),
      success: Schemas.AddressRecord,
      error: [...storage, Errors.EmailServiceUnavailable],
    }),
  )
  .prefix("/addresses") {}

/** Scoped keys are created and revoked by the operator; a key never manages keys. */
class KeysGroup extends HttpApiGroup.make("keys")
  .add(
    HttpApiEndpoint.post("create", "/", {
      payload: Schemas.CreateApiKeyPayload,
      success: Schemas.CreatedApiKey.pipe(HttpApiSchema.status(201)),
      error: storage,
    }),
    // Keys are few, and all of them sit in one partition, so the listing is not paged.
    HttpApiEndpoint.get("list", "/", {
      success: Schema.Array(Schemas.ApiKey),
      error: storage,
    }),
    HttpApiEndpoint.delete("revoke", "/:id", {
      params: { id: Schemas.EntityId },
      success: HttpApiSchema.NoContent,
      error: [...storage, Errors.ApiKeyNotFound],
    }),
  )
  .prefix("/keys") {}

/**
 * What an integrating site calls with its scoped key: a sign-up, which a double opt-in key confirms
 * through the link it mails and a single opt-in key joins at once; an opt-out from the site's own
 * unsubscribe link or settings; and a status read for a signed-in user's own address. A public
 * form shows one message for every sign-up answer and never reads the status, so it never tells a
 * visitor whether an address is subscribed.
 */
class SubscriptionsGroup extends HttpApiGroup.make("subscriptions")
  .add(
    HttpApiEndpoint.post("subscribe", "/", {
      payload: Schemas.SubscribePayload,
      success: [
        Schemas.ConfirmationSent.pipe(HttpApiSchema.status(202)),
        Schemas.Subscribed.pipe(HttpApiSchema.status(201)),
        Schemas.AlreadySubscribed,
      ],
      // A confirmation mail checks the account and its reputation alarms before it goes out; a
      // single opt-in joins as a confirmation does. `Forbidden` also answers an existing customer
      // sent through a double opt-in key.
      error: [
        ...storage,
        Errors.Forbidden,
        Errors.ListNotFound,
        Errors.AddressUndeliverable,
        Errors.AddressOptedOut,
        Errors.ContactChanged,
        Errors.ConfirmationRecentlySent,
        Errors.SendingPaused,
        Errors.EmailServiceUnavailable,
        Errors.AlarmsUnavailable,
      ],
    }),
    // The site's confirm page calls this on the subscriber's POST, never on a GET: link scanners
    // fetch every link in a mail.
    HttpApiEndpoint.post("confirm", "/confirm", {
      payload: Schemas.ConfirmPayload,
      success: Schemas.Subscribed,
      error: [
        ...storage,
        Errors.Forbidden,
        Errors.ConfirmationNotFound,
        Errors.ListNotFound,
        Errors.AddressOptedOut,
        Errors.ContactChanged,
      ],
    }),
    // The same opt-out as the unsubscribe link in the service's own mail, and as idempotent.
    HttpApiEndpoint.post("optOut", "/opt-out", {
      payload: Schemas.ListAddressPayload,
      success: HttpApiSchema.NoContent,
      error: [...storage, Errors.Forbidden],
    }),
    // A POST, so the address stays out of URLs and access logs.
    HttpApiEndpoint.post("status", "/status", {
      payload: Schemas.ListAddressPayload,
      success: Schemas.SubscriptionStatus,
      error: [...storage, Errors.Forbidden, Errors.ListNotFound],
    }),
  )
  .prefix("/subscriptions")
  .middleware(SubscriptionAuthorization) {}

/**
 * `middleware` applies to the groups added before it and to none added after, so the order is the
 * access rule: everything above it takes the admin token only, and the sign-up endpoints after it
 * take a scoped key only. Undeclared fields are refused everywhere: in a payload or a query (400),
 * in a response the handler builds, and in what the client decodes (ADR-0022).
 */
export class EmailerApi extends HttpApi.make("emailer")
  .add(ContactsGroup)
  .add(ListsGroup)
  .add(CampaignsGroup)
  .add(AddressesGroup)
  .add(KeysGroup)
  .middleware(AdminAuthorization)
  .add(SubscriptionsGroup)
  .annotate(HttpApi.ParseOptions, { onExcessProperty: "error" }) {}
