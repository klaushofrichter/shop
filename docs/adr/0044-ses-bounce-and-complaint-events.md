# ADR-0044: SES bounce and complaint events recorded by the shop

- Status: Accepted
- Date: 2026-11-29
- Decided by: Klaus, 2026-11-29: "Ok on 0044"

## Context

ADR-0038 chose SES e-mail feedback forwarding: bounce and complaint notices go to the
shop's business mailbox and Klaus reads them; the shop itself records nothing. It foresaw
a queue "if bounces become frequent".

The first test-mode run against SES (2026-11-27, the mailbox simulator) showed the weak
spot: the complaint notice arrived, the bounce notice did not (not in spam either), although
SES accepted the message. Whatever the cause (the simulator and the +tag on the address,
Gmail filtering the forwarded bounce, or the forwarding itself), the design cannot tell,
and a lost notice is silent: a customer with a mistyped address hears nothing and nobody
knows. Forwarding also leaves nothing on the order for the admin page or for Claude as
operator (ADR-0043).

SES can publish sending events (bounce, complaint, and optionally delivery) through a
configuration set to an SNS topic. The shop's pod may reach the public internet on 443 only
outbound; its inbound paths go through the preview gate except the webhook paths.

## Options considered

1. **Keep e-mail forwarding only** (ADR-0038). Nothing to build. Silent when a notice is
   lost; nothing recorded on the order.
2. **SNS → HTTPS endpoint** `POST /webhooks/ses`: SES events published to SNS, which posts
   them to the shop; the shop verifies SNS's message signature (certificate from an
   `sns.<region>.amazonaws.com` URL) and confirms the subscription once. Near real time, but
   a new public endpoint, exempt from the preview gate, with its own signature scheme.
3. **SNS → SQS queue polled by a job**: SES events published to SNS, delivered into an SQS
   queue; a job in the shop reads the queue every minute or two over HTTPS (outbound only)
   and deletes what it has recorded. No public endpoint; needs a queue, a subscription and
   an IAM permission (receive and delete on that queue only) for the shop's SES user.

## Decision

**Option 3**, with e-mail forwarding kept as a second path.

- A configuration set (e.g. `shop-events`) with an SNS event destination for BOUNCE and
  COMPLAINT; the shop passes it on every send, with message tags `order` and `kind`, so an
  event names the order and the e-mail without parsing addresses.
- A job `ses.events` polls the queue, records each event on the e-mail
  (`emails.bounced_at` / `complained_at`, the bounce type and the diagnostic in a short,
  scrubbed form), shows it on the admin order page, and alerts Klaus once per order
  ("the confirmation to order 48213 bounced: check the address"). A permanent bounce or a
  complaint stops further e-mails to that order; the account-level suppression list already
  stops them at SES.
- Test mode: the mailbox simulator's bounce and complaint addresses must produce a
  recorded event (checked in the database or on the admin order page).
- As built: `ConfigurationSetName` and `EmailTags` (`order`, `kind`, `ref`) on every send;
  `SES_CONFIGURATION_SET` and `SES_EVENTS_QUEUE_URL` in the ConfigMap; the job `ses.events`
  every minute (`src/email/events.ts`, `src/email/sqs.ts`); migration 6; the IAM policy must
  also allow `ses:SendEmail` on the configuration set's ARN.

## Consequences

- AWS (Klaus, via Cluster): one SNS topic, one SQS queue with its subscription, one
  configuration set with an event destination, and receive/delete permission on the queue
  for the shop's SES user. Cost at this volume: within the free tiers.
- Shop: the configuration-set name and queue URL in the ConfigMap; a migration for the two
  columns; the job; the admin and alert wiring; a mock SQS for CI.
- The mailbox keeps receiving the forwarded notices, so nothing is lost if the queue is
  down; reconciliation alerts if the queue has not been read for an hour.
- Revisit if SES offers event delivery the shop can read more simply.
