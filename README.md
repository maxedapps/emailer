# Emailer

Self-hosted marketing email over Amazon SES. Deploy it to your own AWS account, then manage contacts, lists and campaigns from the command line.

## What you get

- **Audience:** contacts with up to 20 `key=value` attributes, lists, and JSON or CSV imports.
- **Campaigns** written in Markdown and rendered to email-safe HTML and plain text, or supplied as your own text and HTML files.
- **Personalization:** subject and body are templates filled in per recipient from the contact's name and attributes, with fallbacks for missing values ([Personalized templates](#personalized-templates)).
- **Targeting:** send to a whole list, or only to members whose attributes match a filter, leaving out the people other lists reach.
- **Variants:** up to 50 alternate copies in one campaign, sent by contact attribute or as a random or weighted split ([Different copies for different members](#different-copies-for-different-members)).
- **Drafting:** preview links that open on any device, the copy one contact would get, `[Test]` copies to up to 20 addresses, and a dry run that renders every recipient without sending.
- **Delivery:** send now or schedule for later; cancel a pending send and resume a paused one.
- **Sign-ups:** an API for your website's newsletter form or account settings, with double or single opt-in per key, consent or existing-customer evidence, a status read and an opt-out endpoint for the site's own unsubscribe links, reached with scoped keys ([Sign-ups from your website](#sign-ups-from-your-website)).
- **Compliance:** one-click unsubscribe (`List-Unsubscribe` and `List-Unsubscribe-Post`) that keeps the list's campaigns away, and your postal address in every message.
- **Opens:** unique and total opens per campaign and per copy, and who opened when ([Opens](#opens)).
- **List hygiene:** bounced and complaining addresses are suppressed automatically. A campaign pauses itself when its list bounces or complains too much, and all sending stops when the whole SES account's reputation alarms fire or SES puts the account under review.
- **Pacing:** sends stay within your SES rate and daily quota, with an optional daily cap of your own.
- **Alerts:** CloudWatch alarms, and a message whenever a campaign pauses or completes, delivered by email.
- **Optional:** DNS records (DKIM, SPF, DMARC, MAIL FROM) managed in Route 53 or Cloudflare, and a display name on the From address.

## What it does not do

- There is no web interface. You manage everything from the CLI.
- There are no hosted sign-up or confirm pages. Your site hosts both and calls the sign-up API.
- There is no click tracking: tag your links for your site's analytics ([Personalized templates](#personalized-templates)). Opens are tracked for campaign mail only ([Opens](#opens)).
- Markdown campaigns share one fixed layout. For any other design, supply your own HTML.
- There is no dark mode: campaigns are light only ([Light only](#light-only)).

## How it works

- **Two stacks**, both deployed with [Alchemy](https://alchemy.run):
  - `stacks/sending-identity.ts` owns the SES domain identity and, optionally, its DNS records. You deploy it once per AWS account and Region.
  - `alchemy.run.ts` is the service. You deploy it once per stage, such as `prod`.
- **API:** a Lambda behind a public Function URL, authorized with a bearer token: the admin token for everything the CLI does, or a scoped key for the sign-up endpoints only.
- **Sending:** `campaigns send`, or a one-time EventBridge Scheduler schedule, queues the campaign on SQS. A dispatcher Lambda then sends one message per recipient through SES, paced within your quota.
- **Feedback:** SES bounce, complaint and open events reach a feedback Lambda through EventBridge and an SQS queue. It suppresses a bounced or complaining address and counts the event against its campaign, and records an open on the recipient's send row.
- **Public pages:** the unsubscribe page and the preview page are separate Lambdas that accept only signed links.
- **Storage and alerts:** one DynamoDB table holds contacts, lists, campaigns, sends, scoped keys, pending sign-ups and consent records. Pending sign-ups expire through DynamoDB TTL. CloudWatch alarms notify an SNS topic, and so does the dispatcher when a campaign pauses or completes.

## Requirements

- Node.js **24.22.3** (see `.node-version`) and pnpm **12.21.0**
- An AWS account with **SES production access** in the Region you will deploy to (sandbox can only mail verified addresses and the SES mailbox simulator)
- A domain you control
- [Alchemy](https://alchemy.run) **2.0.0-beta.87**, pinned in this repo with Effect **4.1.4**

```sh
pnpm install --frozen-lockfile
```

Do not skip lifecycle scripts. There is no build step: Node 24 runs the TypeScript directly.

## First deployment at a glance

1. Get SES production access in your Region.
2. Fill in `.env.prod` ([Configure](#configure)).
3. Create the Alchemy profile and bootstrap the account ([One-time setup](#one-time-setup)).
4. Set up the sending identity ([Sending identity](#sending-identity-once-per-account-and-region)):
   - without `EMAILER_DNS`, publish its MAIL FROM and DMARC records first;
   - deploy the identity stack, then publish its DKIM records if DNS is manual;
   - wait until SES reports it verified.
5. Deploy the service and put `apiUrl` into `.env.prod` ([Deploy the service](#deploy-the-service)).
6. If you set `EMAILER_ALERT_EMAIL`, confirm the subscription mail it receives.
7. Send your first campaign ([Your first campaign](#your-first-campaign)).

Nothing is manual outside the CLI when `EMAILER_DNS` manages your zone, except a DMARC report authorization record on another domain. Without it, you publish DNS by hand:

- six records for a domain without DMARC;
- five if it already has one;
- one more if DMARC reports go to another domain.

## Configure

Every command reads its configuration from the process environment ([ADR-0039](.adr/0039-secrets-from-the-process-environment.md)). `.env.example` lists the names. Supply them in either way:

- **Env files:** copy `.env.example` to an untracked `.env.prod` for your deployment, and to `.env.test` for test stages ([Develop and test](#develop-and-test)). `pnpm emailer` loads `.env.prod`; `pnpm stages` and `pnpm test:integration` load `.env.test`. A variable already set in your shell wins, and a missing file is no error. Neither file interpolates `$OTHER`.
- **A secrets manager** that injects variables into a command, such as `op run`, `infisical run` or `doppler run`: prefix any command with it, e.g. `<tool> run -- pnpm emailer …`, and keep no env file.

Do not keep a plain `.env` in the repository root. Alchemy reads `./.env` as a fallback for every key the environment lacks, so its values would reach test deploys; the live suite refuses to start while one exists.

| Variable                     | Required | Purpose                                                                                                                                                                                                                                                                                                   |
| ---------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `EMAILER_API_TOKEN`          | yes      | Admin bearer token for every route but the sign-up endpoints. 32 random bytes, base64url (43 characters). Generate with `node -e 'import("node:crypto").then(c => console.log(c.randomBytes(32).toString("base64url")))'`                                                                                 |
| `EMAILER_SENDER_IDENTITY`    | yes      | SES domain identity, e.g. `mail.example.com`. Both stacks must use the same value. Changing it on the identity stack **replaces** the identity and leaves the old one retained but untracked.                                                                                                             |
| `EMAILER_FROM_EMAIL`         | yes      | From address. Must belong to `EMAILER_SENDER_IDENTITY`. The domain does not need a mailbox.                                                                                                                                                                                                               |
| `EMAILER_POSTAL_ADDRESS`     | yes      | Physical postal address every template places with `{{ postal_address }}` (CAN-SPAM). Empty fails closed at function construction.                                                                                                                                                                        |
| `AWS_REGION`                 | yes      | Region for both stacks. Never guessed.                                                                                                                                                                                                                                                                    |
| `EMAILER_FROM_NAME`          | no       | Name shown beside the From address, e.g. `Example News`. At most 45 UTF-8 bytes; quotes, backslashes and line breaks fail the deploy's plan. Unset or empty: the bare address.                                                                                                                            |
| `EMAILER_DNS`                | no       | `route53` or `cloudflare`: the identity stack publishes its DNS records in the Route 53 hosted zone of the same account, or in the enclosing Cloudflare zone. Unset: you publish them by hand.                                                                                                            |
| `EMAILER_DMARC_REPORTS`      | no       | Only with `EMAILER_DNS`: also publish `_dmarc.<identity>`, reporting to this address, or to [Cloudflare DMARC Management](#automatic-dns) with `cloudflare`. Set it only if the stack may own the domain's DMARC record. A report address on another domain still needs its authorization record by hand. |
| `EMAILER_DMARC_POLICY`       | no       | Only with `EMAILER_DMARC_REPORTS`: `none` (default), `quarantine` or `reject`. Move it one step at a time, after the reports show every legitimate sender passing.                                                                                                                                        |
| `EMAILER_IDENTITY_SPF`       | no       | Only with `EMAILER_DNS`: the From domain's own SPF record, e.g. `v=spf1 include:spf.your-mail-host.example ~all`, for its other senders. SES needs none there; it uses `bounce.<identity>`.                                                                                                               |
| `EMAILER_DAILY_SEND_CEILING` | no       | Positive integer cap on the SES account's sends over the last 24 hours; any other value fails the deploy. SES counts the whole account, so every stage and any other sender on it draw from the same cap.                                                                                                 |
| `EMAILER_ALERT_EMAIL`        | no       | Alarm notifications. SNS sends one confirmation per stage; follow the `SubscribeURL` before expecting mail.                                                                                                                                                                                               |
| `EMAILER_API_URL`            | CLI      | API Function URL from the `apiUrl` stack output.                                                                                                                                                                                                                                                          |
| `ALCHEMY_PROFILE`            | deploy   | Alchemy profile from [One-time setup](#one-time-setup). AWS credentials exported into the environment take precedence over its AWS entry.                                                                                                                                                                 |

Do not set `EMAILER_UNSUBSCRIBE_SECRET` or `EMAILER_PREVIEW_SECRET`. Alchemy mints both, binds them into the functions, and **rotates them when the stage is destroyed**, which invalidates every unsubscribe link already sent and every preview link.

## One-time setup

**Once per machine.** Alchemy profiles are not AWS CLI profiles. Put the profile's name into your configuration as `ALCHEMY_PROFILE=emailer`, so the deploy commands pick it up:

```sh
pnpm exec alchemy profile create emailer
pnpm exec alchemy profile edit --profile emailer --add AWS --method sso --set ssoProfile=<your-aws-sso-profile>
```

**Once per AWS account and Region.** A deploy fails with `Assets bucket not found` until this exists. Leave the bootstrap and state buckets in place; `alchemy destroy` does not remove them.

```sh
pnpm exec alchemy provider aws bootstrap --aws-profile <your-aws-sso-profile> --region <region>
```

**Only for `EMAILER_DNS=cloudflare`.** Add Cloudflare to the profile, with OAuth or an API token that has Zone Read and DNS Edit on the zone, and for `EMAILER_DMARC_REPORTS=cloudflare` also write access to DMARC reports (OAuth scope `email-security-dmarcreports.write`). A `CLOUDFLARE_API_TOKEN` together with `CLOUDFLARE_ACCOUNT_ID`, in the environment or `.env.prod`, takes precedence over the profile.

```sh
pnpm exec alchemy profile edit --profile emailer --add Cloudflare
```

## Sending identity (once per account and Region)

The identity stack owns the SES domain identity. With `EMAILER_DNS` set, it also owns the DNS records the identity needs. Without it, you publish them by hand, partly before the deploy.

### Automatic DNS

The stack writes the MAIL FROM MX and SPF records at `bounce.<identity>` first, and sets the identity's MAIL FROM only after both writes finish. The three DKIM `CNAME`s follow, read from SES. The DMARC record is written only when `EMAILER_DMARC_REPORTS` is set, and the From domain's SPF record only when `EMAILER_IDENTITY_SPF` is, independently of the others.

Records are kept when the stack is destroyed, like the identity.

- **`route53`:** the public hosted zone in the same AWS account that contains the domain. **An existing record with the same name and type is overwritten without warning.**
- **`cloudflare`:** the Cloudflare zone that encloses the domain. An existing record with the same name and type stops the deploy until you adopt it (see below). Switching this mode off later is not a configuration change: the records' state still needs the Cloudflare provider.
- **Cloudflare reports:** with `EMAILER_DMARC_REPORTS=cloudflare`, the stack turns on Cloudflare DMARC Management for the zone and writes the DMARC record with Cloudflare's report address alone. Cloudflare parses the reports and shows each sending source in its dashboard, at no cost. It works only when the identity is the zone apex; a subdomain identity fails the deploy before anything changes. Enabling it on a zone without a DMARC record makes Cloudflare create one, beside which the stack would add a second, so deploy once with a mailbox address first, then switch to `cloudflare`.
- **Reports to another domain:** if `EMAILER_DMARC_REPORTS` is an address on another organizational domain, its authorization record, `<identity>._report._dmarc.<report host>` → `"v=DMARC1"`, stays manual.

### Manual DNS

Publish MX, SPF and DMARC **before** the first deploy, so SES never finds the MAIL FROM record missing. Replace `mail.example.com` with your `EMAILER_SENDER_IDENTITY` and `us-east-1` with your `AWS_REGION`. A root domain works the same way, e.g. `bounce.example.com` and `_dmarc.example.com`.

- MX `bounce.mail.example.com` → `10 feedback-smtp.us-east-1.amazonses.com`
- TXT `bounce.mail.example.com` → `"v=spf1 include:amazonses.com ~all"`
- TXT `_dmarc.mail.example.com` → `"v=DMARC1; p=none; rua=mailto:dmarc@your-reports.example"`
- If `rua` is on a different organizational domain, also publish TXT `mail.example.com._report._dmarc.<rua-host>` → `"v=DMARC1"`

### Deploy and verify

```sh
pnpm exec alchemy deploy --config stacks/sending-identity.ts --stage shared --env-file .env.prod --yes --no-input
```

In `cloudflare` mode, the stack stops at startup without Cloudflare credentials. Renew an expired OAuth login with `pnpm exec alchemy profile refresh --env-file .env.prod --provider Cloudflare`. A `CLOUDFLARE_API_TOKEN` in your shell that belongs to another Cloudflare account overrides the profile: run the deploy as `env -u CLOUDFLARE_API_TOKEN pnpm exec alchemy deploy …`.

1. **Manual DNS only:** publish the three `CNAME`s from the stack output `dkimRecords` (`name` → `value`). Copy their target: the zone differs by Region and by identity.
2. Wait for `DkimStatus=SUCCESS` and `MailFromDomainStatus=SUCCESS`, usually minutes and at most 72 hours.
   - Until DKIM verifies, SES refuses to send.
   - Until MAIL FROM verifies, SES uses its own bounce domain, so SPF does not align.
3. On a delivered message, confirm `spf=pass`, `dkim=pass` and `dmarc=pass`.

### Rules for either way

- **A name can hold only one DMARC record.** If `_dmarc.<your domain>` already exists, which is common on a root domain, keep it instead of adding a second one. It must not set `aspf=s`.
- Do not use the `bounce.` subdomain as a From address.
- Never destroy stack `EmailerSending`.
- With any config, exclude `AWS.SES.*` from `alchemy unsafe nuke`.
- Never run `alchemy unsafe nuke` with this stack's config at all: it enumerates the SES identity and every DNS record the credentials reach.

**If the identity (or, in `cloudflare` mode, one of its records) already exists**, for example set up by another email service, the deploy stops with `OwnedBySomeoneElse`:

- Keep that identity; recreating it can break DKIM.
- Deploy this stack once with `--adopt`. It takes over the identity and every existing record it declares. The existing DKIM records keep their values.
- Remove the old MAIL FROM subdomain's records after `MailFromDomainStatus=SUCCESS`.
- Never pass `--adopt` with `alchemy.run.ts`, where it applies to every resource.
- To move a deployed `EmailerSending` onto such a domain, destroy it first. Changing `EMAILER_SENDER_IDENTITY` in place plans a replacement, and that path takes over the existing identity without the ownership check.

## Deploy the service

The identity stack must already be deployed. Pick a durable `--stage` (for example `prod`). Omitting it falls back to `live_$USER`.

```sh
pnpm exec alchemy plan   --config alchemy.run.ts --stage prod --env-file .env.prod
pnpm exec alchemy deploy --config alchemy.run.ts --stage prod --env-file .env.prod --yes --no-input
```

With a secrets manager, drop `--env-file .env.prod` and prefix the command instead (`<tool> run -- pnpm exec alchemy …`). Alchemy lets the file named by `--env-file` win over your shell, unlike the `pnpm` scripts.

Do not pass `--detailed`: it prints bound secrets, including `EMAILER_API_TOKEN` and the signing keys. Treat a secret you have printed as exposed and replace it.

The three Function URLs are public (`authType: NONE`): the API authorizes with the bearer token; the unsubscribe and preview pages authorize with the signed token in their links.

Outputs: `apiUrl`, `unsubscribeUrl`, `previewUrl`, `alertsTopicArn`. Put `apiUrl` in `EMAILER_API_URL`.

```sh
pnpm exec alchemy destroy --config alchemy.run.ts --stage prod --env-file .env.prod --yes --no-input
```

Destroying a stage deletes its resources and rotates the unsubscribe and preview keys, so every unsubscribe link already sent stops working. The sending identity and Alchemy bootstrap/state buckets stay.

Stage `prod` keeps its DynamoDB table when destroyed, because it holds every opt-out and suppression. The table stays in AWS but Alchemy stops tracking it: a new deploy of `prod` creates a fresh, empty table, and recovering the old data is manual. Every other stage deletes its table.

## Use

`pnpm emailer` runs the CLI with `.env.prod` ([Configure](#configure)); variables already set in your shell take precedence. For another file, run Node directly, e.g. `EMAILER_API_URL=<apiUrl> node --env-file=.env.test apps/cli/src/main.ts …` for a test stage.

```sh
pnpm emailer --help
pnpm emailer campaigns create --help
```

Successful commands print JSON on **stdout** and exit **0**. Diagnostics go to stderr. A usage error prints help on stdout and exits nonzero, so stdout is machine-readable only when the exit status is zero.

Every command also accepts:

- `--wizard`: builds the command by asking for each argument and flag.
- `--log-level <level>`: how much diagnostic output to write to stderr.
- `--completions <bash|zsh|fish|sh>`: prints a completion script for a command named `emailer`, e.g. an alias for `pnpm emailer`.

### Your first campaign

1. Create a list and note the `id` it prints:

   ```sh
   pnpm emailer lists create --name "Readers"
   ```

2. Put your contacts in a JSON file outside this repository, so their addresses never end up in a commit. `name` and `attributes` are optional:

   ```json
   {
     "contacts": [
       { "email": "ada@example.com", "name": "Ada", "attributes": { "plan": "pro" } },
       { "email": "grace@example.com" }
     ]
   }
   ```

   A CSV file (`.csv`) works too, such as a spreadsheet export. Its header row names the columns: `email` is required, `name` is optional, and every other column becomes an attribute:

   ```csv
   email,name,plan
   ada@example.com,Ada,pro
   grace@example.com,,
   ```

   Import it, whatever its size:

   ```sh
   pnpm emailer lists import <listId> --file ~/emailer/contacts.json
   ```

3. Write the campaign as one Markdown file ([`apps/cli/test/newsletter.md`](apps/cli/test/newsletter.md) is a sample), with `{{ unsubscribe_url }}` and `{{ postal_address }}` where the unsubscribe link and your address go ([Personalized templates](#personalized-templates)), and create a draft from it:

   ```sh
   pnpm emailer campaigns create --list <listId> --subject "What's new" --markdown newsletter.md
   ```

4. Open a preview. The link works for 24 hours in any browser, including on a phone or from a headless machine; `--open` also opens it locally:

   ```sh
   pnpm emailer campaigns preview <campaignId> --open
   ```

5. Edit the file, update the draft, and reload the same link:

   ```sh
   pnpm emailer campaigns update <campaignId> --markdown newsletter.md
   ```

6. Check what one contact gets, render every recipient without sending, and send yourself a `[Test]` copy as that contact:

   ```sh
   pnpm emailer campaigns preview <campaignId> --as ada@example.com
   pnpm emailer campaigns check <campaignId>
   pnpm emailer campaigns test <campaignId> --to you@example.com --as ada@example.com
   ```

7. Send it now, or schedule it:

   ```sh
   pnpm emailer campaigns send <campaignId>
   pnpm emailer campaigns schedule <campaignId> --at 2030-01-15T09:00Z
   ```

8. Follow its progress with `pnpm emailer campaigns get <campaignId>`.

**Writing in Markdown.** The CLI renders both parts from the same file: HTML with inline styles in a 600px layout, and plain text. Images must load from absolute `https://` URLs: saving a draft refuses any other `<img src>`, such as `hero.png`, and names it. Raw HTML passes through unstyled. The service stores only the rendered result, so keep your Markdown file. For your own design, pass `--text` and `--html` files instead of `--markdown`.

### Light only

Every campaign goes out light ([ADR-0049](.adr/0049-campaigns-are-light-only.md)). The Markdown layout declares `color-scheme: light`. Your own HTML may declare `light` or nothing, but saving a draft or variant refuses one that declares dark support, and names the declaration:

- a `color-scheme` or `supported-color-schemes` meta tag or CSS property that names `dark`, such as `light dark`;
- a `prefers-color-scheme: dark` media query or `media` attribute.

To fix a body, delete its dark rules and declare `light` in both places:

```html
<meta name="color-scheme" content="light" />
<meta name="supported-color-schemes" content="light" />
<style>
  :root {
    color-scheme: light;
    supported-color-schemes: light;
  }
</style>
```

### Personalized templates

Every copy's subject, text and HTML is a [Liquid](https://liquidjs.com/) template, filled in per recipient when it is sent. A template reads:

- `contact.name`, `contact.email` and each attribute as `contact.<key>`, or `contact["member since"]` for a key with spaces. A missing or blank value counts as missing.
- `unsubscribe_url`, the recipient's own one-click unsubscribe link, and `postal_address`, your `EMAILER_POSTAL_ADDRESS`. **Every text and HTML part must carry both**: a draft without them is refused, and nothing is appended for you.

Give every value a fallback, with `default` for a word and `{% if %}` for a whole sentence:

```liquid
Hi {{ contact.name | default: "there" }},

{% if contact.joined %}You have been with us since {{ contact.joined | date: "%B %Y" }}.{% else %}You have been with us for a long time.{% endif %}

[See what's new](https://example.com/news?utm_source=emailer&utm_medium=email&utm_campaign=thank-you&utm_content=default-news)

[Unsubscribe]({{ unsubscribe_url }}) · {{ postal_address }}
```

Ada, who joined on `2024-03-15`, reads "Hi Ada," and "You have been with us since March 2024."; a contact with neither value reads "Hi there," and "You have been with us for a long time."

- **Track clicks per campaign, never per person.** Tag each link with `utm_source=emailer`, `utm_medium=email`, `utm_campaign=<campaign slug>` and `utm_content=<copy or link>`, and read them in your site's analytics. Never put a contact value (email, name, attribute) or any per-person code into a link: everyone getting a copy gets the same links, apart from their unsubscribe link.
- Only the HTML part escapes the values it inserts; the subject and text get them as they are.
- `date` takes an ISO date such as `2024-03-15` and [strftime](https://liquidjs.com/filters/date.html) formats. Months and days are in the copy's `--language` (a BCP 47 tag such as `de-DE`, English when absent), times in UTC. A value `date` cannot read is not printed as it is: that recipient is skipped.
- Saving a draft or variant checks every template and answers **422** `InvalidTemplate` with the part, line and column of a syntax error, an unknown filter, tag or variable, or a missing `unsubscribe_url` or `postal_address`. `include`, `render` and `layout` are refused: a copy is one template.
- A recipient whose copy cannot be rendered when it is sent, such as one with an unreadable date, is skipped with reason `unrenderable`; the campaign goes on.

Before sending, see what people get:

- `campaigns preview <campaignId>` links to every copy rendered with no contact values, so every fallback shows.
- `campaigns preview <campaignId> --as <email>` prints the copy that contact gets, chosen by the variant rules as a send chooses it (`--variant <key>` picks one, `--open` opens its HTML). The unsubscribe link is a placeholder.
- `campaigns check <campaignId>` renders the copy of every member the campaign would mail, sending nothing. It counts members, those the filter leaves out, those the excluded lists leave out, those it would skip and why, and the renders per copy, and names each recipient whose copy fails, whose fallback shows (`fallbacks`, grouped by copy and field) or whose value has surrounding whitespace or a line break (`oddValues`).

### Different copies for different members

A campaign's own subject and body are its **default** copy. Add up to 50 **variants**, each with its own subject and body:

```sh
pnpm emailer campaigns variants set <campaignId> beginners --subject "Start here" --markdown beginners.md --when level=beginner
pnpm emailer campaigns variants set <campaignId> b --subject "Release notes" --markdown b.md --percent 50
```

- **Who gets which copy:** the first `--when` variant, in the order you added them, whose `key=value` entries all match the member's attributes. Everyone else is split: each `--percent` variant takes its share, and the default copy takes the rest. So `--when` alone gives segment copies with a default, `--percent` alone an A/B or weighted test, and both together "these segments get their copy, everyone else is split".
- **The split is fresh per campaign and stable within it:** a member lands in the same share on every delivery of that campaign, but may land in another share in the next campaign.
- **Attributes count until the member is reached.** A change before the dispatcher gets to a member changes their copy; after that, the copy is fixed.
- **Compare copies** by their opens in `campaigns get`, and through your site's analytics: give each copy's links their own `utm_content`. Each send row, and each bounce or complaint, records the copy's key, and every message carries it as the SES tag `variant`.
- `campaigns get` shows the variants' rules; `campaigns variants get <campaignId> <key>` shows one variant's content. The preview page shows the default copy and lists every variant with its rule, each linking to its own page. `campaigns test --variant <key>` sends one of them, and `--as <email>` sends the one that contact gets.
- Each copy has its own `--language` for its dates, which a Markdown copy's HTML also declares as its `lang`. `campaigns update --markdown` keeps the draft's language unless `--language` changes it.
- To get a segment attribute onto existing contacts, use `contacts set-attributes --file segments.csv`.

### Opens

emailer's SES configuration set publishes open events, so SES adds a tracking image to the HTML part of campaign mail. Test copies and sign-up confirmations turn it off for themselves ([ADR-0042](.adr/0042-open-tracking.md)).

- `campaigns get` shows `opens` from `sending` on: unique and total, for the campaign and for each copy. `campaigns opens <campaignId>` lists everyone who opened, with their first open time and open count.
- **Opens are a rough signal.** Apple Mail Privacy Protection loads the image when the mail arrives, so unread mail counts as opened. Image blocking hides real opens, and a text-only copy records none. Compare copies sent to similar audiences; an open does not prove the mail was read. Opens SES judges likely bots are dropped.
- **Who opened is personal data.** It stays on the campaign's send rows as long as the campaign exists. A tracking image may need your recipients' consent under EU rules; that is your call. The IP address and user agent SES reports are neither stored nor logged.
- Test copies and sign-up confirmations carry no tracking image.
- There is no open rate per copy: emailer does not count sends per copy.

### Commands

Each command below is run as `pnpm emailer <command>`. `[…]` marks an optional flag, `a | b` marks alternatives, and `…` marks a flag you can repeat.

**Contacts**

| Command                                                                                                                                       | What it does                                                                    |
| --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `contacts create --email <address> [--name <name>] [--attr key=value …]`                                                                      | Create a contact                                                                |
| `contacts get <contactId>`                                                                                                                    | Show a contact                                                                  |
| `contacts by-email --email <address>`                                                                                                         | Find the contact that holds an address                                          |
| `contacts list [--limit <n>] [--cursor <cursor>]`                                                                                             | List contacts in the order they were created                                    |
| `contacts update <contactId> [--email <address>] [--name <name> \| --clear-name] [--attr key=value …] [--unset <key> …] [--clear-attributes]` | Change a contact; an omitted flag leaves its field alone                        |
| `contacts set-attributes --file <csv>`                                                                                                        | Set each row's name and merge its attributes into the contact holding its email |
| `contacts delete <contactId>`                                                                                                                 | Delete a contact and remove it from every list                                  |

**Lists**

| Command                                                                                      | What it does                                                                                                           |
| -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `lists create --name <name>`                                                                 | Create a list                                                                                                          |
| `lists get <listId>`                                                                         | Show a list                                                                                                            |
| `lists list [--limit <n>] [--cursor <cursor>]`                                               | List lists in the order they were created                                                                              |
| `lists members <listId> [--limit <n>] [--cursor <cursor>]`                                   | List a list's contacts                                                                                                 |
| `lists rename <listId> --name <name>`                                                        | Rename a list                                                                                                          |
| `lists add-contact <listId> <contactId>`                                                     | Add a contact to a list; repeating it changes nothing                                                                  |
| `lists remove-contact <listId> <contactId>`                                                  | Remove a contact from a list; repeating it changes nothing                                                             |
| `lists import <listId> --file <file> [--basis <basis> --source <source> [--wording <text>]]` | Create or find the contacts in a JSON or CSV file and add them to the list, recording the evidence for each new member |
| `lists delete <listId>`                                                                      | Delete a list and its memberships; its contacts stay                                                                   |

**Campaigns**

| Command                                                                                                                                                                                                                                       | What it does                                                                        |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `campaigns create --list <listId> --subject <subject> (--markdown <file> \| --text <file> [--html <file>]) [--language <tag>] [--filter key=value …] [--exclude-list <listId> …]`                                                             | Create a draft                                                                      |
| `campaigns update <campaignId> [--list <listId>] [--subject <subject>] [--markdown <file> \| --text <file> [--html <file>]] [--language <tag>] [--filter key=value … \| --clear-filter] [--exclude-list <listId> … \| --clear-exclude-lists]` | Change a draft; an omitted flag leaves its field alone                              |
| `campaigns preview <campaignId> [--open]`                                                                                                                                                                                                     | Create a 24-hour preview link                                                       |
| `campaigns preview <campaignId> --as <email> [--variant <key>] [--open]`                                                                                                                                                                      | Print the copy that contact gets, rendered                                          |
| `campaigns check <campaignId>`                                                                                                                                                                                                                | Render every recipient without sending, and name failures, fallbacks and odd values |
| `campaigns variants set <campaignId> <key> --subject <subject> (--markdown <file> \| --text <file> [--html <file>]) [--language <tag>] (--when key=value … \| --percent <n>)`                                                                 | Add a variant to a draft, or replace the one with this key                          |
| `campaigns variants get <campaignId> <key>`                                                                                                                                                                                                   | Show one variant with its rule and content                                          |
| `campaigns variants remove <campaignId> <key>`                                                                                                                                                                                                | Remove a variant from a draft                                                       |
| `campaigns test <campaignId> --to <address> … [--as <email>] [--variant <key>]`                                                                                                                                                               | Send a `[Test]` copy now                                                            |
| `campaigns send <campaignId>`                                                                                                                                                                                                                 | Queue the campaign for sending now                                                  |
| `campaigns schedule <campaignId> --at <date-time>`                                                                                                                                                                                            | Send the campaign at a future time                                                  |
| `campaigns cancel <campaignId>`                                                                                                                                                                                                               | Withdraw a scheduled or queued send                                                 |
| `campaigns resume <campaignId>`                                                                                                                                                                                                               | Continue a paused campaign                                                          |
| `campaigns get <campaignId>`                                                                                                                                                                                                                  | Show a campaign with its body, variant rules, progress and opens                    |
| `campaigns opens <campaignId>`                                                                                                                                                                                                                | List who opened the campaign, first opener first                                    |
| `campaigns list [--limit <n>] [--cursor <cursor>]`                                                                                                                                                                                            | List campaigns in the order they were created, without bodies                       |
| `campaigns delete <campaignId>`                                                                                                                                                                                                               | Delete a draft                                                                      |

**Addresses**

| Command                                  | What it does                                                                                                 |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `addresses status --email <address>`     | Show the lists an address left, its consents and pending sign-ups, and its local and SES account suppression |
| `addresses unsuppress --email <address>` | Clear an address's local and SES account suppression                                                         |

**Keys**

| Command                                                                                      | What it does                                                                             |
| -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `keys create --name <name> --list <listId> … (--confirm-url <https-url> \| --single-opt-in)` | Create a scoped key for a site's sign-up form, double or single opt-in; it is shown once |
| `keys list`                                                                                  | List the scoped keys, without their secrets                                              |
| `keys revoke <keyId>`                                                                        | Revoke a scoped key; it stops working at once                                            |

### What commands print

- **A contact:** `{ id, email, name?, attributes?, createdAt }`. **A list:** `{ id, name, createdAt }`.
- **Listings:** `{ items, nextCursor? }`. Pass `nextCursor` as `--cursor` to get the next page.
- **`lists add-contact` / `remove-contact`:** `{ listId, contactId, member }`. **Deletes:** `{ id, deleted: true }`.
- **`lists import`:** `{ contacts: [{ email, contactId, member }] }`, one entry per imported address, in file order.
- **`contacts set-attributes`:** `{ contacts: [{ email, outcome, contactId? }] }` in file order. `outcome` is `updated`, with the `contactId`, or `not-found` when no contact holds the address.
- **A campaign:** `{ id, listId, subject, createdAt, filter?, excludeLists?, submission, text, html?, variants?, opens? }`; `campaigns list` leaves out `text`, `html`, `variants` and `opens`.
  - `variants` holds each variant's rule, in the order they are tried: `{ key, when }` or `{ key, percent }`. `campaigns variants get` prints one variant with its content: `{ key, subject, text, html?, when }` or `{ key, subject, text, html?, percent }`.
  - `submission.state` is `draft`, `scheduled` (with `sendAt`), `queued`, `sending`, `paused` (with a `reason`) or `completed`.
  - From `sending` on, it carries `progress` (`accepted`, `rejected`, `uncertain`, `skipped`) and `feedback` (`bounced`, `complained`), and the campaign carries `opens`: `{ unique, total, copies: { <key>: { unique, total } } }`, with every copy listed, `default` included.
- **`campaigns opens`:** `[{ contactId, email, copy, firstOpenedAt, opens }]`, everyone who opened, first opener first. It reads every send row of the campaign, so it takes longer on a large list.
- **`campaigns test`:** `{ recipients: [{ email, outcome, … }] }`. The `outcome` is one of:
  - `accepted`, with the SES `messageId`;
  - `skipped`, with a `reason`: `unsubscribed`, `suppressed` or `bouncing` (a campaign's own send rows also know `unrenderable`);
  - `rejected`, with a `rejectionCode`;
  - `uncertain`: SES's answer was lost.
- **`campaigns preview`:** `{ url, expiresAt }`; with `--as`, `{ copy, subject, text, html? }`.
- **`campaigns check`:** `{ members, filteredOut, excluded, skipped, rendered, failures, fallbacks, oddValues, showOne }`. `skipped` counts `unsubscribed`, `suppressed` and `bouncing`; `rendered` counts per copy; `failures` lists `{ email, copy, message }`; `fallbacks` maps `"<copy>: contact.<field>"` to the addresses it falls back for; `oddValues` lists `{ email, copy, field, problem }`; `showOne` is the command that shows one recipient's copy.
- **`addresses status` / `unsuppress`:** `{ email, status, optOuts, leftAllLists, rejoined, suppression?, transientBounces, consents, pending, accountSuppression }`.
  - `status` is the mailbox's: `mailable`, `suppressed` or `bouncing`. `optOuts` lists the lists the address left; their campaigns don't mail it, whatever `status` says. `leftAllLists` marks an address that opted out while an opt-out still covered every list: no list mails it but those in `rejoined`, which it joined again on consent.
  - `consents` holds one record per opt-in: a confirmed double opt-in as `{ listId, source, wording, ip?, requestedAt, confirmedAt, confirmIp }`, a single opt-in or an import on consent as `{ listId, source, wording, ip?, subscribedAt }`, an existing customer as `{ basis: "existingCustomer", listId, source, wording, ip?, subscribedAt }`, an account holder as `{ basis: "accountHolder", listId, source, ip?, subscribedAt }`. `pending` holds the sign-ups still waiting for confirmation: `{ listId, requestedAt, expiresAt }`.
- **`keys create`:** `{ id, name, lists, confirmUrl, createdAt, key }`, without `confirmUrl` for a single opt-in key. `keys list` prints the same without `key`. **`keys revoke`:** `{ id, revoked: true }`.
- **A failure** goes to stderr as the error the API answered, named by its `_tag`, and the command exits non-zero:
  - **400** for a request the contract refuses, including a value over a limit below;
  - **401** `Unauthorized` for a missing or wrong API token;
  - **404** `ContactNotFound` (also for an `--as` address no contact holds), `ListNotFound`, `CampaignNotFound`, `VariantNotFound` or `ApiKeyNotFound`;
  - **409** for a conflict: `EmailAlreadyUsed`, `AddressOptedOut`, `ContactChanged`, `DraftChanged`, `CampaignStateConflict` or `SendAtNotInFuture`;
  - **422** `InvalidTemplate` for a template a draft or variant cannot be saved with, `RenderFailed` when a preview or test cannot render the copy for its contact, `TooManyAttributes` when a merge would leave a contact with more than 20 attributes, `TooManyVariants` when a campaign already has 50 variants, or `SplitOverfull` when the percents would add up to more than 100;
  - **503** when sending is halted (`SendingPaused`) or a dependency is unavailable: `StorageUnavailable`, `EmailServiceUnavailable`, `QueueUnavailable`, `SchedulerUnavailable` or `AlarmsUnavailable`, each naming the `operation` and the `failure`.

### Limits

| What                                      | Limit                                                                                                                                                   |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Subject                                   | 200 characters                                                                                                                                          |
| Contact and list names                    | 200 characters                                                                                                                                          |
| Text body                                 | 64 KB (UTF-8), including a body rendered from Markdown                                                                                                  |
| HTML body                                 | 256 KB (UTF-8), including a body rendered from Markdown                                                                                                 |
| Contact attributes                        | 20 entries; keys up to 64 characters, values up to 512                                                                                                  |
| Variants                                  | 50 per campaign; keys 1–32 letters, digits, `_` or `-`, not `default`; `--when` 1–4 entries, at most 5 KB as JSON; percents 1–100, at most 100 together |
| `lists import`, `contacts set-attributes` | any file size, sent 20 contacts per call; one address may not appear twice in a file                                                                    |
| `campaigns test`                          | 20 recipients                                                                                                                                           |
| Listings                                  | `--limit` 1–100, default 25                                                                                                                             |
| Sign-up consent                           | `wording` 1,000 characters, `source` 200, `ip` 45                                                                                                       |
| Key confirm page                          | an absolute `https:` URL, 2,000 characters                                                                                                              |

### Behavior

- An address identifies at most one contact, case-insensitively. Creating or updating onto an address another contact holds answers **409** `EmailAlreadyUsed`.
- An update, delete or import that races another change to the same contact tries again twice, then answers **409** `ContactChanged`; run it again.
- `contacts update --attr` sets the attributes it names and keeps the others; repeat it per entry. `--unset <key>` removes one attribute and `--clear-attributes` removes them all. `--clear-name` removes the name.
- `lists import` rejects a file with a key the format does not declare, such as a misspelled `attributs`, before anything is sent, and names the key's path. It reports where each address stands after the import, not what changed, so running the same file again is safe and returns the same answer. An address that already has a contact gains the membership; a name in the file replaces the contact's name, its attributes merge into the contact's, and what the file leaves out stays as it was.
- `contacts set-attributes` reads a CSV file with an `email` column, an optional `name` column and one column per attribute. It sets each row's name and merges its attributes into the contact holding that address, keeping that contact's other attributes; a blank cell changes nothing. It adds no one to a list and creates no contact: an address no contact holds is reported `not-found`. It sends the file like `lists import`, and running it again is safe.
- `lists import` sends the file 20 contacts per call, 4 calls at a time: about 250 contacts a second into one list, near the most DynamoDB takes for one list without throttling. A call that fails in transit, times out or answers 408, 429 or 5xx is sent again for about two minutes. Progress goes to stderr every 1,000 contacts. If the import stops, stderr says how many contacts went in; running the same file again completes it.
- A `.csv` file is read as CSV. The header's `email` and `name` columns match in any case, and every other column becomes an attribute named by its header, so delete export columns you don't want first. Empty cells are left out. A missing `email` column or a column named twice is rejected, and a row that fails the checks is named by its line.
- `--filter` keeps members whose attributes equal every `key=value` (AND). Omit it for the whole list. Members that don't match are left out entirely and are not counted in `skipped`.
- `--exclude-list <listId>` leaves out every member who is also on that list and has not opted out of it, that is, everyone that list's mail reaches ([ADR-0052](.adr/0052-campaign-excluded-lists.md)); someone who left the other list still gets this campaign. Repeat it for up to 5 lists. Like the filter, it leaves members out entirely, uncounted in `skipped`; `campaigns check` counts them as `excluded`. Each list must exist when the draft is saved (**404** `ListNotFound`). Membership is read as each part of the send runs: a contact added to an excluded list mid-send is left out from then on, and deleting an excluded list mid-send stops it excluding anyone, so keep it until the campaign completes. Test sends and previews ignore it.
- An opt-out keeps its own list's campaigns away ([ADR-0045](.adr/0045-per-list-opt-outs-legal-bases-and-status-read.md)): a campaign's unsubscribe link records the campaign's list as left, and from then on no campaign or test send to that list mails the address; other lists still do. An opt-out recorded before that rule (prod, 25 Nov 2026) covers every list, existing and future, as it promised ([ADR-0047](.adr/0047-old-opt-outs-cover-every-list.md)); the address's own consent to one list brings it back onto that list only. An opt-out holds the address, not the contact, so deleting the contact and creating another at the same address does not make it mailable there. While an address has an opt-out from any list or left them all, moving its contact onto a different address answers **409** `AddressOptedOut`. Imports and the CLI never lift an opt-out; only the address's own sign-up to that list on consent does: a confirmed double opt-in, or a single opt-in sign-up. An existing customer's or account holder's sign-up never does.
- `lists import` with evidence records it for each contact the import newly adds to the list ([ADR-0046](.adr/0046-account-holder-basis-and-explicit-import-basis.md)). The basis is always named: `--basis consent` or `existingCustomer` with `--source` and `--wording`, or `accountHolder` with `--source` only; any other mix is refused before a request. A contact already on the list gets none, so running the file again records nothing new.
- `addresses unsuppress` clears local suppression, the transient-bounce window and the SES **account** suppression list (one list per account and Region, shared with every other sender there). Redrive failed feedback first (see [Operate](#operate)): older feedback processed after the clear can restore the suppression or the transient-bounce window. SES stores suppression entries case-sensitively, so pass the address in the case SES stored it: as the contact holds it (`contacts by-email` shows it) or as `aws sesv2 list-suppressed-destinations` lists it. `addresses status` echoes the address you pass, so another case shows no account entry rather than an error. It never clears an opt-out.
- Deleting a contact removes it from every list; deleting a list removes every membership in it. Neither deletes the other side. A delete that times out on a large list is safe to repeat.
- Listings page in created order. A page's `nextCursor` is absent when there is nothing more; a full last page may still carry one that leads to an empty page.
- `campaigns send` exits zero when the campaign is **queued**. Poll `campaigns get` for `progress`, `feedback`, `opens` and a `paused` reason; with `EMAILER_ALERT_EMAIL` set, you also get mail when the campaign pauses or completes ([Operate](#operate)).
- `campaigns schedule` exits zero when the campaign is `scheduled`. `--at` is an ISO date (`YYYY-MM-DD`) or date-time; no zone means UTC. Past instants are **409**. The scheduler fires with 60-second precision. `campaigns send` on a scheduled campaign sends now.
- `campaigns cancel` withdraws a pending send. A `scheduled` campaign, or a `queued` first send that never started, returns to `draft`. A `queued` resume returns to `paused` with reason `manual`. A campaign that is `sending` or `completed`, or whose send another command replaced in the meantime, answers **409** `CampaignStateConflict`. Cancel does not stop messages already handed to SES, or recall mail.
- `campaigns variants set` adds a variant, or replaces the one with the same key where it stands; `remove` drops one, and repeating it changes nothing. Each sends one variant, so every copy can use the full body limits. Both edit drafts only, and a variant edit racing another one on the same draft is re-read and applied again.
- `campaigns delete` removes a draft's variants one at a time, then the draft. With many large variants it can take half a minute; a delete that times out is safe to repeat.
- `campaigns update` and `campaigns delete` apply to drafts only; any other state is **409** `CampaignStateConflict`. Cancel a scheduled campaign to edit it. Content flags replace the whole body: `--text` without `--html` drops an earlier HTML body. `--markdown` excludes `--text`/`--html`. `--clear-filter` sends to the whole list again. `--exclude-list` on update replaces the excluded lists; `--clear-exclude-lists` removes them.
- `campaigns preview`: anyone holding the link sees that campaign until it expires, so share it like a password. It always renders the campaign as it is now, with every contact value falling back and a placeholder instead of the recipient's unsubscribe link. A single link cannot be revoked; destroying the stage revokes all of them.
- `campaigns test` sends right away to the `--to` addresses and no one else; the campaign's filter and excluded lists do not apply. The subject gets a `[Test] ` prefix. Without `--as`, every contact value falls back; `--as <email>` renders the copy, and its values, that contact gets, but still sends only to `--to`. `--variant <key>` sends that variant's copy instead; an unknown key is **404** `VariantNotFound`. Unsubscribed, suppressed and bouncing addresses are skipped, and each address gets one attempt. It uses the account's daily quota and send pacing, and answers **503** `SendingPaused` while a reputation halt, a paused SES account or the daily budget stops sending. **The unsubscribe link in a test message is real**: clicking it opts the test address out, which keeps every campaign away from it. Addresses that opted out are skipped for the same reason. A hard bounce or complaint from a test copy suppresses the address but never counts against the campaign; a soft bounce from a test copy or a sign-up confirmation counts toward `bouncing` like any other.
- An individual recipient is never retried automatically. A recipient whose SES response was lost stays `uncertain`.

Every campaign and test message carries the unsubscribe link and postal address its template places, plus `List-Unsubscribe` and one-click `List-Unsubscribe-Post` headers. Campaign messages carry SES's open tracking image in their HTML part; test messages and sign-up confirmations carry none, and no link is rewritten for click tracking.

## Sign-ups from your website

Your site's newsletter form can add subscribers. The site calls the API server to server with a scoped key, and the key decides how a sign-up opts in ([ADR-0037](.adr/0037-single-opt-in-keys-and-integration-opt-out.md)):

- **Double opt-in** (a key with `--confirm-url`): the emailer mails a confirmation link, and the subscriber joins once they use it. The site hosts both the form and the confirm page.
- **Single opt-in** (a key with `--single-opt-in`): the subscriber joins at once and no mail goes out, even when the address left the list before. Use it only where the sign-up itself is the consent you need, such as a signed-in user's own settings; a public form without sign-in should use double opt-in, since anyone can type any address into it.

Both store the consent evidence. Check for bots on your side (for example with a CAPTCHA) before calling.

### Scoped keys

```sh
pnpm emailer keys create --name "Website" --list <listId> --confirm-url https://www.example.com/newsletter/confirm
pnpm emailer keys create --name "Waitlist" --list <listId> --single-opt-in
```

- `keys create` takes exactly one of `--confirm-url <https-url>` (double opt-in) and `--single-opt-in`. A key's mode never changes; to switch, create a new key and revoke the old one.
- The output's `key` (`emk.<id>.<secret>`) is shown **once**. Store it as the site's secret. The service keeps only its hash.
- A key reaches only the sign-up, status and opt-out endpoints below, only for its `--list`s (repeat the flag for several), and a double opt-in key's links point to its `--confirm-url`. The admin token is refused there, and a key is refused everywhere else.
- Keys neither expire nor change. To rotate one, create a new key, switch the site to it, then `keys revoke <keyId>`. A revoked key stops working at once.

### Sign up: `POST /subscriptions`

Send the key as `Authorization: Bearer <key>` and a JSON body:

```json
{
  "listId": "<listId>",
  "email": "ada@example.com",
  "name": "Ada",
  "attributes": { "plan": "pro" },
  "consent": {
    "basis": "consent",
    "source": "Website footer",
    "wording": "Send me the monthly newsletter. I can unsubscribe at any time."
  },
  "ip": "203.0.113.7"
}
```

`name`, `attributes` and `ip` are optional. Attributes are stored only on a new contact; an address that already has one keeps its own, so a public form never overwrites what you set. `consent.basis` is the legal basis: `consent` (the default when left out), `existingCustomer` for a buyer enrolled after a purchase whose checkout told them so and offered to object, or `accountHolder` for a user enrolled with their account onto a list that only carries service notices ([ADR-0046](.adr/0046-account-holder-basis-and-explicit-import-basis.md)). `consent.wording` is the text the subscriber agreed to or was shown; `accountHolder` takes none and answers 400 to one sent. `consent.source` names the form or flow, and `ip` is the subscriber's address as your server saw it. All are stored as evidence.

| Status | `_tag`                                                                                  | Meaning                                                                                                |
| ------ | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| 202    | `ConfirmationSent`                                                                      | Double opt-in: the confirmation mail went out                                                          |
| 201    | `Subscribed`                                                                            | Single opt-in: the subscriber is on the list (`listId`)                                                |
| 200    | `AlreadySubscribed`                                                                     | The address is already on the list; no mail went out                                                   |
| 400    |                                                                                         | The body breaks the contract, for example a missing `consent` or a value over a limit                  |
| 401    | `Unauthorized`                                                                          | A missing, wrong or revoked key                                                                        |
| 403    | `Forbidden`                                                                             | The list is not one of the key's, or `existingCustomer` or `accountHolder` through a double opt-in key |
| 404    | `ListNotFound`                                                                          | The list is gone                                                                                       |
| 409    | `AddressOptedOut`                                                                       | `existingCustomer` or `accountHolder`: the address left this list, and stays out                       |
| 409    | `ContactChanged`                                                                        | Single opt-in: the contact changed while joining; try again                                            |
| 422    | `AddressUndeliverable`                                                                  | The address is `suppressed` or `bouncing` (`reason`) until the operator unsuppresses it                |
| 429    | `ConfirmationRecentlySent`                                                              | Double opt-in: a confirmation for this address and list went out within the hour; see `retryAfter`     |
| 503    | `SendingPaused`, `EmailServiceUnavailable`, `AlarmsUnavailable` or `StorageUnavailable` | Try again later                                                                                        |

Show one "check your inbox" message for 202, 200 and 429 (double opt-in), or one "you're on the list" message for 201 and 200 (single opt-in), so the form never tells a visitor whether an address is subscribed.

A single opt-in sign-up joins the list as an import does, creating the contact (with `name` and `attributes`) if no one holds the address, and records the evidence (`basis` unless consent, `source`, `wording` unless an account holder, `ip`, `subscribedAt`), which `addresses status` shows. It mails nothing: no welcome and no confirmation. On consent it also lifts the address's opt-out from that list, so a user who turns a list back on in their settings receives it again. An existing customer or account holder is enrolled only through a single opt-in key and never lifts an opt-out: one who left the list answers 409 and stays out.

The double opt-in confirmation mail is neutral and in English. It names the list and links to the key's confirm page with a `token` query parameter added (the page's own query is kept). The link works for 7 days; the mail says to ignore it if the reader did not sign up, and carries your postal address.

### Confirm: `POST /subscriptions/confirm`

The confirm page must **never confirm on GET**: mail scanners and link previews open every link in a mail. On GET, show a button. The URL carries the subscriber's address and the link's one-time secret, so the page should load no analytics or third-party scripts, or should remove `token` from the URL before they run. On its POST, call the API with the same key:

```json
{ "token": "<the token query parameter>", "ip": "203.0.113.7" }
```

| Status | `_tag`                 | Meaning                                                                               |
| ------ | ---------------------- | ------------------------------------------------------------------------------------- |
| 200    | `Subscribed`           | The subscriber is on the list (`listId`)                                              |
| 400    |                        | The body breaks the contract                                                          |
| 401    | `Unauthorized`         | A missing, wrong or revoked key                                                       |
| 403    | `Forbidden`            | The token's list is not one of the key's                                              |
| 404    | `ConfirmationNotFound` | The link is not valid, has expired or was already used; the subscriber signs up again |
| 404    | `ListNotFound`         | The list was deleted since the sign-up                                                |
| 409    | `ContactChanged`       | The contact changed while joining; try again                                          |
| 503    | `StorageUnavailable`   | Try again later                                                                       |

Confirming joins the list as an import does, creating the contact if no one holds the address. It records the consent, which `addresses status` shows, and makes the address mailable again on that list, and only that list, despite an earlier opt-out.

### Opt out: `POST /subscriptions/opt-out`

For the unsubscribe links in mail your site sends itself: any key, of either mode, may opt an address out of its lists. On the site's unsubscribe page, call the API with the key:

```json
{ "listId": "<listId>", "email": "ada@example.com" }
```

| Status | `_tag`               | Meaning                              |
| ------ | -------------------- | ------------------------------------ |
| 204    |                      | The address is opted out of the list |
| 400    |                      | The body breaks the contract         |
| 401    | `Unauthorized`       | A missing, wrong or revoked key      |
| 403    | `Forbidden`          | The list is not one of the key's     |
| 503    | `StorageUnavailable` | Try again later                      |

It is the same opt-out as a campaign's unsubscribe link: it keeps that list's campaigns from mailing the address, whether or not it was a member and even after an import adds it again, and only the address's own sign-up to that list on consent makes it mailable there again. Repeating it changes nothing and still answers 204.

### Status: `POST /subscriptions/status`

For a signed-in user's own settings page: where an address stands with one of the key's lists, as a sign-up would find it. Call it server to server with any key, never from a public form, since it tells whether an address is on a list:

```json
{ "listId": "<listId>", "email": "ada@example.com" }
```

| Status | `_tag`               | Meaning                                                                                                                      |
| ------ | -------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| 200    |                      | `{ "status": … }`: `subscribed`, `notSubscribed`, `optedOut` (left the list) or `undeliverable` (`suppressed` or `bouncing`) |
| 400    |                      | The body breaks the contract                                                                                                 |
| 401    | `Unauthorized`       | A missing, wrong or revoked key                                                                                              |
| 403    | `Forbidden`          | The list is not one of the key's                                                                                             |
| 503    | `StorageUnavailable` | Try again later                                                                                                              |

### Example: a single opt-in waitlist

Create the list and its key once, with the CLI against the deployment the site uses:

```sh
pnpm emailer lists create --name "Waitlist"                                        # prints its id: the listId
pnpm emailer keys create --name "Waitlist site" --list <listId> --single-opt-in  # prints the key, once
```

Store `listId` and `key` as the site's secrets. The site's form then sends `POST /subscriptions` with `attributes` such as `{ "page_path": "/waitlist" }`, and its unsubscribe page sends `POST /subscriptions/opt-out`.

Send only the fields documented here: a field or query parameter the API does not declare answers **400** ([ADR-0022](.adr/0022-api-contract-rejects-undeclared-fields.md)).

## Operate

**Pause reasons.**

- `reputation`: an account-wide alarm is in `ALARM` or SES has the account under review. Check the account, wait for the alarm to clear or the account to heal, then `campaigns resume`. Without new readings an alarm stays in `ALARM` under `TreatMissingData: ignore` until reset (`aws cloudwatch set-alarm-state --state-value OK …`), and a halt stops our own readings ([ADR-0036](.adr/0036-only-account-wide-signals-halt-sending.md)).
- `feedback`: this campaign's list bounced or complained too much (5% hard bounces after 200 accepted, or 0.1% complaints after 1,000 accepted). Clean the list before resuming.
- `rate-limited` / `daily-quota`: wait, then resume.
- `sending-paused`: SES has sending paused for the account or the configuration set. Resume once it is enabled again (`aws sesv2 get-account` shows `SendingEnabled`).

**Campaign alerts.** The dispatcher publishes to the stage's alert topic when it pauses a campaign (subject `emailer: campaign paused (<reason>)`) or completes one (`emailer: campaign completed`). The body names the campaign, its counters and, for a pause, what the reason means and the `campaigns resume` command. A pause through `campaigns cancel` sends none. A publish that fails is only logged (`run alert not published`); `campaigns get` stays the record ([ADR-0043](.adr/0043-campaign-run-alerts.md)).

**Alarms** all notify the stage's alert topic.

| Alarm                                        | Meaning                                                                                                      |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `FeedbackFailuresVisible`                    | A bounce, complaint or open event could not be processed five times. Redrive it.                             |
| `DispatchFailuresVisible`                    | The dispatcher failed on a campaign's queue message five times. The campaign is stuck `sending`; redrive it. |
| `SetBounceRate` / `SetComplaintRate`         | This configuration set at 2% bounces / 0.05% complaints. A warning only; silent until the set has sent.      |
| `AccountBounceRate` / `AccountComplaintRate` | The whole account at 5% / 0.1%, including every other SES sender in the account. Halts all sending.          |

A fresh stage with `EMAILER_ALERT_EMAIL` set can mail several `OK:` notifications on deploy (`OKActions` fire `INSUFFICIENT_DATA` → `OK`). Those actions stay: an alarm returning to OK is the signal to resume a `reputation` pause.

**Redrive failed feedback:**

```sh
aws sqs start-message-move-task \
  --source-arn <FeedbackFailures ARN> \
  --destination-arn <FeedbackEvents ARN>
```

A redriven event never counts twice on a campaign. It does apply to the address again: if the address was cleared with `addresses unsuppress` since, a redriven hard bounce or complaint suppresses it again, and a transient bounce re-enters the window ([ADR-0030](.adr/0030-event-keyed-mailbox-feedback-and-conservative-replay.md)).

**Redrive before you clear a suppression.** Before `addresses unsuppress`, redrive `FeedbackFailures` until it is empty and let `FeedbackEvents` drain; both counts below must be 0 on each queue:

```sh
aws sqs get-queue-attributes --queue-url <queue URL> \
  --attribute-names ApproximateNumberOfMessages ApproximateNumberOfMessagesNotVisible
```

This clears the feedback known to be pending, not all of it: the counts are eventually consistent, EventBridge retries a failed delivery for up to 24 hours, and SQS can deliver a message twice. Feedback that still arrives after the clear can restore the suppression or the window; clear it again.

**Redrive a campaign stuck `sending`:**

```sh
aws sqs start-message-move-task \
  --source-arn <DispatchFailures ARN> \
  --destination-arn <Dispatch ARN>
```

`campaigns resume` does not apply to `sending`. The dispatcher continues where it stopped.

**A campaign stuck `scheduled`.** Passing the scheduled minute is not proof of failure: the scheduler fires within 60 seconds, and the queue adds a delay. If it needs to start now, run `campaigns send`; the scheduled trigger is then ignored when it arrives.

Gmail sends no complaint feedback loop to SES. Watch the domain in Google Postmaster Tools, and read DMARC aggregate reports at the `rua` address you published.

The account suppression list survives `alchemy destroy`. A test run can leave `simulator.amazonses.com` entries; remove them with `addresses unsuppress`, passing each address as `aws sesv2 list-suppressed-destinations` lists it.

## Develop and test

`pnpm check` checks formatting, runs lint (including unused-suppression reporting), knip (unused files, exports and dependencies), typecheck, the unit tests and an import probe. Vitest runs at most 4 workers.

The live integration suite deploys a fresh test stage, runs against it, and destroys it. Automated sends go only to SES mailbox-simulator addresses.

1. Fill `.env.test`, or your secrets manager's test environment, with the deploy keys `.env.prod` holds (API token, sender identity, From address, postal address, Region), as [Configure](#configure) shows. Nothing is copied out of a deployment.
2. Export CLI credentials and the Region, because the test bodies call AWS through the SDK's default chain, which cannot read an SSO cache:

   ```sh
   eval "$(aws configure export-credentials --profile <profile> --format env)"
   export AWS_REGION=<the Region in your test configuration>
   ```

3. Run `pnpm test:integration`. It loads `.env.test` when present, deploys a stage named `test-<UTC yyMMddHHmm>-<4 base36>` and logs the name. Add `--tags-filter=<group>` to run one group (`api`, `cancellation`, `drafting`, `variants`, `unsubscribe`, `subscriptions`, `feedback`), or `-t "<test name>"` for single tests.

Before landing, run `pnpm gate` ([ADR-0033](.adr/0033-landing-gate-scoped-to-the-change.md)): it runs `pnpm check`, then the live suite for only the groups the change against `origin/main` reaches. A docs, CLI or tooling change deploys no stage.

`pnpm stages` manages test stages with the same configuration and credentials ([ADR-0031](.adr/0031-own-test-stage-per-worker.md)):

```sh
pnpm stages up            # deploy a fresh test stage and print its name
pnpm stages up <stage>    # redeploy it after a change
pnpm stages list          # every test stage with its age
pnpm stages down <stage>  # destroy one, e.g. the stage a killed live run left
pnpm stages sweep         # destroy every test stage older than 4 hours
```

The sweep and `down` act only on names in the test stage format, never on `prod` or the identity stack.

## License and credits

[MIT](LICENSE).

This repository vendors [anti-slop](https://github.com/dmmulroy/anti-slop) by Dillon Mulroy, MIT licensed, for its Oxlint rules. The copy lives at `tools/oxlint/anti-slop` with its [LICENSE](tools/oxlint/anti-slop/LICENSE) and [provenance](tools/oxlint/anti-slop/UPSTREAM.md).
