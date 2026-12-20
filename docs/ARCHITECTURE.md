# Architecture

```
INCOMING   other server ──:25──► postfix ──► mailer ──► paid, whitelisted or released ──► dovecot (mailbox)
                                               │
                                               └──────► otherwise held in the database; payment link goes out

OUTGOING   mail program ──:465/587──► postfix ──► mailer ──► signed ──► postfix ──:25──► other server
           webmail ─────:10587──────►    │
                                         └ dovecot checks the password

READING    mail program ──:993──► dovecot ◄──:143── webmail

RULES      webmail ──:4190 (ManageSieve)──► dovecot keeps each user's filter rules and runs them on delivery
           dovecot ──:2527 (redirect)──► mailer ──► send queue ──► postfix ──:25──► other server

WEB        browser ──► proxy (nginx, or your own) ──► mail.     web (React) ──► api ──► database
                                                 └──► webmail.  roundcube
           api ──► x402 facilitator, Algorand node      mailer ──► Algorand indexer, Coinbase rate

TLS        certbot (Let's Encrypt) ──► proxy, and ──► certsync ──► postfix and dovecot (or your own certificate)
```

| Container | Job | Notable |
| --- | --- | --- |
| `postfix` | Talks to other mail servers, and takes mail from users | Asks Dovecot about passwords and the mailer about everything else |
| `dovecot` | The mailboxes, over IMAP | Its database role sees names and password hashes only |
| `roundcube` | Webmail | The official image. Cannot reach the mailer or the API |
| `mailer` | Decides about mail, sends it, watches for payments | Only holder of the DKIM key |
| `api` | Web form, payment pages, portal, admin, x402 | No DKIM key, no access to Postfix |
| `web` | Built web app, and the route to the API | |
| `db` | Users, rules, payments, held mail and the send queue | No internet access |
| `proxy` | nginx reverse proxy with HTTPS: the portal's name to `web`, the webmail's to `roundcube` | Optional (profile `proxy`) |
| `certbot` | Gets and renews the Let's Encrypt certificates for all three names, over port 80 through `proxy` | Optional (profile `proxy`) |
| `certsync` | Copies the mail server's certificate for Postfix and Dovecot | No network. They never see any other key |

## An email's way

1. For each recipient, Postfix asks the mailer over its policy protocol. Unknown mailboxes are refused during the conversation, so no bounce is ever sent to a forged address.
2. Postfix passes the message to the mailer, with the real client address (XFORWARD). The mailer verifies SPF, DKIM, DMARC and ARC.
3. The rules, in this order (`server/src/messages.ts`, `acceptInbound`):
   1. Came back from its own forwarding address: blocked as a loop.
   2. Free alias, or a user who does not charge: delivered.
   3. Whitelisted, and the sender is verified: delivered.
   4. Spam score over the limit: blocked.
   5. Price is 0: delivered.
   6. Everything else is held. If the sender is verified and human, a payment link is queued.
4. Release is a single database update that only works once, so a message cannot be delivered twice.
5. A released message goes into the mailbox over LMTP, unchanged except for the `Authentication-Results` and `X-AlgoMail-Status` headers on top. The database keeps a copy for 30 days, for the portal and for another delivery.
6. In the mailbox, Dovecot runs the user's filter rules (Sieve). Filing into folders happens there. A redirect goes to the mailer on port 2527, which accepts it only from Dovecot's fixed address (`server/src/redirect.ts`). It reads two header fields: `X-AlgoMail-Ref`, a signed reference that the mailer put on the mailbox copy, and Dovecot's `X-Sieve-Redirected-From`. The redirect is accepted only if that mailbox received that message from us. What goes out is the stored original, as in the next step; each address gets the message once, which also stops loops between users' rules.
7. For users who forward instead: forwarding uses the envelope sender `bounce+<signed id>@example.com`. SPF passes at the next server, and a bounce finds its way back to the message. Mail with an intact DKIM signature goes out unchanged with an ARC seal. If the sender's domain enforces DMARC without a usable signature, From is rewritten.

## An email from a user

1. The mail program or the webmail signs in at Postfix, which asks Dovecot whether the password is right.
2. For each recipient, Postfix asks the mailer whether the sender address belongs to that login.
3. Postfix passes the message on while the program is still connected (`smtpd_proxy_filter`). The mailer checks the From header and the daily limit (`server/src/sending.ts`), so any refusal appears in the program at once.
4. Bcc and the user's own network address are removed. Other users of this server get the message directly. Each outside recipient becomes one entry in the send queue and lands on the sender's whitelist.
5. The queue signs the message with DKIM and hands it to Postfix on port 10025. The envelope sender is `bounce+<signed id>@example.com`, so a failure finds its way back and becomes a "Not delivered" message in the user's mailbox.

## Payments by people

The payment page shows a fixed quote per asset. A payment is an ordinary transfer with the note `algomail:<message id>`. It can come from Pera, a QR code or any wallet. Three paths report it: the page itself, a pasted transaction id, and a watcher that reads the indexer every 15 seconds. All end in one function (`bookTransfer`) that checks receiver, asset, amount and note. A unique index on the transaction id makes each transfer count once. Part payments in the same asset add up.

**Service fee.** Every postage payment on Algorand also pays a service fee of 0.1 ALGO to the developer of AlgoMail (`SCPNGRT5VK7DQIIVCCCRXKUIVTPCRGWZAYORIED3YE2H33OWHQAEUX6GCM`), as a separate transfer with the note `algomail-fee:<message id>`. A message is released only when both the postage and the fee have arrived. With Pera, the server builds the two transfers as one atomic group, so both confirm or neither does, and the group's network fee of 0.003 ALGO is pooled on the fee transfer: 0.103 ALGO on top of the postage. From another wallet they are two transfers, shown as two QR codes. The watcher also reads the fee account for fee notes, and a pasted transaction id may be either transfer. Fees are kept in the `service_fees` table. Payments by agents through x402 carry no service fee, because x402 makes exactly one transfer.

## Payments by agents (x402 version 2)

`POST /api/x402/send` with JSON:

| Field | |
| --- | --- |
| `to` | A `example.com` address |
| `reply_to` | The sender's address; replies go there |
| `subject` | |
| `text`, `html` | At least one |
| `from_name` | Optional |

| Status | Meaning |
| --- | --- |
| 402 | Payment needed or refused. `PAYMENT-REQUIRED` header, same content in the body |
| 200 | Accepted: `id`, `status_url`, `transaction`, and a `PAYMENT-RESPONSE` header |
| 202 | Outcome unknown. Do not pay again; poll `status_url` |
| 400, 404, 409, 422, 503 | Bad input, unknown mailbox, payment already used, spam, payments unavailable. Nothing was charged for this email |

The order protects both sides. The server checks the signed transfer itself, asks the facilitator to verify it, stores the email with the **transaction id it computed beforehand**, and only then asks the facilitator to settle. If the answer gets lost, the mailer looks for that id on chain. It declares the payment failed only after the transaction's last valid round has passed. Repeating a request with the same payment returns the first result.

Mail from agents and the web form is sent as `"Name via <SITE_NAME>" <send@example.com>` with Reply-To set, because this server cannot speak for other domains.

## Code

| Path | |
| --- | --- |
| `server/src/messages.ts` | Rules, hold, release, cleanup |
| `server/src/mime.ts` | Parsing, sender checks, signing, forwarding |
| `server/src/payments.ts`, `x402.ts`, `algorand.ts`, `pricing.ts` | Money |
| `server/src/sending.ts` | Mail from users |
| `server/src/smtp-in.ts`, `policy.ts`, `outbox.ts` | Between Postfix, Dovecot and the rules |
| `server/src/redirect.ts` | Forwarding asked for by users' filter rules |
| `server/src/http/` | API |
| `server/migrations/` | Database. Add a new numbered file; never edit one that has run |
| `web/src/` | Web app |
| `postfix/entrypoint.sh`, `master.cf` | Postfix |
| `dovecot/dovecot.conf` | Mailboxes, passwords and filter rules |
| `roundcube/config.php` | Webmail |
| `proxy/sites.conf.template`, `40-algomail.sh` | The bundled reverse proxy |
| `proxy/certbot.sh` | Getting and renewing the certificates |
| `postgres/roles.sh` | Database roles |
