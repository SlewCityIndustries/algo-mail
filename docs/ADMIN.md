# Administration guide

Everything in the first part happens at `https://mail.example.com/admin`. Every change is written to the **Audit log**.

- [Users and mailboxes](#users-and-mailboxes)
- [Invitations](#invitations)
- [Users' own prices and accounts](#users-own-prices-and-accounts)
- [Phones and mail programs](#phones-and-mail-programs)
- [Sending](#sending)
- [Whitelists](#whitelists)
- [Prices and payment addresses](#prices-and-payment-addresses)
- [Held mail and payments](#held-mail-and-payments)
- [Backup and restore](#backup-and-restore)
- [Updates](#updates)
- [Sending through a relay](#sending-through-a-relay)
- [Troubleshooting](#troubleshooting)

## Users and mailboxes

**Create a user:** Users, Create user. Enter the name before the `@`, and choose what happens to delivered email:

- **Keep in the mailbox on this server.** The normal choice. Mail stays until the user deletes it.
- **Forward to another address instead.** For somebody who wants their mail elsewhere. Nothing goes into the mailbox here.

You get a password link to pass on. With it they choose their password, which then works for the portal, the webmail and mail programs. For forwarding users the link is also mailed to their address. It works once, for 3 days. **Edit, New password link** makes another one; that is also the answer to a forgotten password.

Other options per user:

- **May send email:** see [Sending](#sending).
- **Unknown senders must pay:** off means all mail is delivered, without a spam check.
- **Own price in USD:** replaces the global price. 0 means free, but spam is still blocked.
- **Other addresses:** extra names for the same user, such as `sales@`. *Accept everything without payment* suits addresses that must always work.
- **Account is active:** off refuses new mail and signs the user out, but keeps their data. *Delete user* removes the mailbox and all messages within a few minutes. Only a backup brings them back.

`name+anything@example.com` reaches `name`. The names `bounce`, `send`, `relay`, `payments`, `noreply`, `no-reply` and `mailer-daemon` are used by the system.

## Invitations

To let somebody open an account themselves, go to **Invitations** (or **Users → Invite by email**) and enter their current email address. They get an email from `noreply@example.com`; answers to it go to you.

- **Their address:** they choose it on the sign-up page, which shows at once whether a name is free. To decide it yourself, fill in *Address to keep for them*; nobody else can take that name while the invitation is open.
- People cannot choose names that look official, such as `admin`, `support`, `info` or `postmaster`. You can still give them out by keeping them in an invitation or with *Create user*.
- **Settings:** a new account gets a mailbox here, may send email, and asks unknown senders for the global price. Change that under Users afterwards.
- **The link** works once and expires after 14 days. *Send again* mails a fresh link and the old one stops working. *Withdraw* stops it at once.
- The link is also shown to you once, in case the email lands in spam.
- Every invitation, and who accepted it, is in the Audit log.

## Users' own prices and accounts

Users can set their own price and Algorand address under **Payments** in the portal. Payments for email to them then go straight to their wallet, never through yours.

- **Price:** between $0.01 and $10 by default (System, *Users' own prices*). Empty means the global price. *Own price* in the user dialog sets the same value.
- **Address:** changing or removing it needs the user's password, and is in the Audit log. On saving, the server checks which coins the account can receive: USDC needs an opt-in, ALGO needs at least 0.1 ALGO in the account. Only those coins are offered to senders, and an account that can receive none is refused, so no sender gets a link that cannot be paid. The check repeats every hour, so a later opt-in is picked up.
- **Other chains:** a user with an own address is paid on Algorand only, as they gave no EVM address.
- **Revenue:** the Overview and Payments pages count payments to users' wallets too. The *To* address of each payment shows where it went.
- **Off switch:** clear *Users may set their own price and Algorand account* under System. Payments then go to your account again, and users see their price but cannot change it. Mail already waiting keeps the address it was quoted with.

## Phones and mail programs

Users find these settings under **Account** in the portal. Choose the account type "IMAP" or "Other":

| | |
| --- | --- |
| User name | the full address, such as `lena@example.com` |
| Password | the same as for the portal |
| Incoming (IMAP) | `mx.example.com`, port 993, SSL/TLS |
| Outgoing (SMTP) | `mx.example.com`, port 465, SSL/TLS (or 587 with STARTTLS), with the same user name and password |

All devices and the webmail show the same folders. After a password change, every device needs the new password. POP3 is not offered.

## Sending

- **From which address:** users can send only from their own name and their *Other addresses*. To use another address in the webmail, add it there under Settings, Identities.
- **Answers are free:** whoever a user writes to lands on that user's whitelist, marked "You wrote to them". This also holds when you answer somebody who paid. System, *Whitelist everyone a user writes to* turns it off.
- **Between users of this server,** mail arrives at once and costs nothing.
- **Limit:** 500 recipients per user and day (System). It limits the damage if a password is stolen. This is not a newsletter server: mass mail would ruin your address's reputation.
- **Failures:** if a message cannot be delivered, the sender gets a "Not delivered" message with the reason. After 4 hours of failed attempts they get a "Delayed" message; the server gives up after 5 days.

## Filter rules

**Several messages at once:** tick them in the webmail's list, then choose Archive, Delete, Move or Read above it. *All* takes the whole page; Select, All in the list's menu takes the whole folder. Select, Selection hides the check boxes on that device.

In the webmail, **Settings, Filters** holds each user's own rules. A rule looks at From, To, Subject, any other header, the size or the text, and can match a whole address, a domain (*advanced options, domain part*), or words. It can then move the message into a folder, copy it there, mark it, delete it, forward it, or forward a copy and keep it. **Settings, Forwarding** is the short way to forward everything.

- **They run on the server,** when a message is delivered, so they work for phones and mail programs too. They only see mail that is delivered: held mail meets the rules once it is paid or whitelisted. They do not touch mail that is already in the mailbox.
- **Forwarding** sends the original, as received, the same way as for forwarding users: our envelope sender, an ARC seal, and "*Name (address) via AlgoMail*" where the sender's domain requires it. A user who may not send (*Can send* off) can forward only to other users here. Forwards count toward the daily limit under [Sending](#sending). Each address gets a message once, so rules that forward between users cannot loop. A failed forward leaves the message in the inbox.
- **No automatic answers.** Out-of-office replies and "reject" are switched off: they would answer forged senders. The payment rules decide who hears back.
- Rules live with the mailbox, in the `mailboxes` volume, and the backup includes them. A user can see the rules as text with *Actions, Edit filter set*.

## Whitelists

Whitelist, then enter an address (`alice@example.com`) or a domain (`example.com`), and choose **Everyone** or one user. Users also manage their own list. Adding an entry at once delivers mail that is already held from that sender.

**Whitelisted senders must prove who they are.** Anybody can write any From address, so an entry counts only if SPF, DKIM or DMARC confirm the sender's domain. Nearly all mail services do this. If a genuine sender is held with "Whitelisted, but the sender could not be verified", ask them to fix their SPF or DKIM. As a last resort, remove the entry and add it again with *Accept without sender verification*. Anybody who forges that address then gets in for free.

**After a first payment**, the recipient is asked whether to whitelist the sender. The question appears in the portal under *Incoming*, and forwarding users get it by email. It is asked once per sender. System, *Ask to whitelist after the first payment* turns it off.

The web form and the agent API always cost money, also for whitelisted addresses, because an address typed into a form proves nothing.

## Prices and payment addresses

All under **Pricing**.

- **Service fee:** on top of your price, every sender who pays on Algorand also pays 0.1 ALGO to the developer of AlgoMail, plus a network fee of 0.003 ALGO. It does not reduce what you receive. Mail is released only once the postage and the service fee have both arrived. Agents paying through x402 are not charged. See [Service fee](../README.md#service-fee).
- **Algorand payment address:** where the money goes. Left empty, it is `SCPNGRT5VK7DQIIVCCCRXKUIVTPCRGWZAYORIED3YE2H33OWHQAEUX6GCM` (slewcity.algo). The account must be opted in to every ASA you accept. Changing it asks for your password. Held mail whose sender was already shown the old address can still be paid there, so keep access to the old account for as long as mail is held (14 days by default).
- **Price in USD:** for new mail. Held mail keeps the price its sender was told. The USD price is turned into USDC 1:1, and into ALGO at Coinbase's market rate, refreshed every 10 minutes. If there has been no fresh rate for 24 hours, ALGO is not offered until there is one.
- **Charge more for large or suspicious email:** adds an amount per full MB, and multiplies the price from a chosen spam score on.
- **Accepted assets:** switch assets on and off, or add your own ASA with a fixed number of tokens per email, or a USD rate you set. **Check the decimals on chain.** With wrong decimals, senders pay 10 or 100 times too much or too little.

**Other chains for agents:** USDC on Base is prepared but off. Enter an EVM address under *Payment address on other chains*, then enable the asset. The facilitator must support the chain. Receipts on other chains are the facilitator's word: this server confirms only Algorand payments on chain itself.

**Facilitator:** System, *x402 facilitator*. The default is GoPlausible's public one, which also pays agents' network fees. To run your own, see the [x402 facilitator example](https://github.com/x402-foundation/x402) and enter its URL. The human payment pages do not use a facilitator.

## Held mail and payments

**All mail** shows held mail first. Open a row to see why it is held, whether a payment link was sent, and the spam score with its reasons. You can deliver without payment, delete, or deliver again. Administrators do not see message bodies here. To deliver or delete several at once, tick them, or *Select all* for the page. Users can do the same under **Incoming**, and whitelist the senders.

| Status | Meaning |
| --- | --- |
| Held | Waiting for payment, a whitelist entry, or a manual release. Expires after 14 days |
| Payment settling | An agent paid and the outcome is not confirmed yet. Resolves itself within about an hour |
| Delivered | In the user's mailbox, or forwarded if set. *Delivery bounced* shows the other server's reason |
| Blocked | Spam score over the limit. No payment link was sent; you can still release it |
| Expired | Nobody paid in time. A payment up to 7 days later still delivers it |

**Reminders:** each user can choose under **Account** to be reminded of held mail by email, every 1 to 30 days, at an hour they pick in their own time zone. The reminder gives the number of held messages, with sender and subject of the newest 20. It is off until the user turns it on, and nothing is sent while no mail is held.

**Payments** lists every payment with payer, transaction, receipt and message. *Seen on chain by this server* means that the server found the transaction itself, instead of only trusting the facilitator.

**What to look at regularly:** the overview shows payment problems in red. *Could not be sent* and *Bounced* should stay near zero.

## Backup and restore

A backup holds all mailboxes, the databases, `.env` and `secrets/` with the DKIM key. It contains private mail and keys, so **encrypt copies that leave the server**.

```bash
sudo scripts/backup.sh                     # to backups/, keeps 7 days
sudo scripts/backup.sh /mnt/backup 14      # another folder, 14 days
```

Every backup is a full copy, so plan the disk space: the size of all mailboxes, times the days you keep. Mailboxes pause while they are copied; mail that arrives then is delivered right after.

Every night at 03:15, with `sudo crontab -e` (adjust the path):

```
15 3 * * * /opt/AlgoMail/scripts/backup.sh /mnt/backup 14 >/dev/null
```

Restore on the same server:

```bash
sudo scripts/restore.sh backups/algomail-2026-12-17-031500.tar
```

Restore on a new server: install Docker, copy this folder, run `restore.sh`, then `install.sh`, then point the A records and the reverse DNS to the new address. Other mail servers keep trying for days, so mail sent in between is not lost.

Not in the backup: mail that Postfix was passing on at that moment (usually none), and the certificates, which certbot gets again by itself (in `data/letsencrypt`, which you may back up as well). Payments made after the backup are looked for again only about an hour back from the saved position, so after restoring an old backup check your wallet for payments whose mail is still held, and release that mail by hand.

Test a restore now and then. A backup nobody has restored is only a hope.

## Updates

**Security updates of the base images** (Alpine, Node, nginx, Postfix, Dovecot, Roundcube 1.7.x, PostgreSQL 18.x). Do this monthly:

```bash
sudo scripts/backup.sh
sudo ./install.sh
sudo docker image prune -f
```

**A new version of this folder:** copy it over the old one, but keep `.env` and `secrets/`. Then run the same commands. Database changes apply themselves.

**A new Roundcube series,** such as 1.8: back up, change the image in `docker-compose.yml`, run `install.sh`. It updates its own tables.

**npm packages:** in `server/` and `web/`, run `npm audit` and `npm update`, run the [tests](../README.md#tests), then `install.sh`. Read the release notes of `@x402/core` first, because the protocol still changes.

**A new PostgreSQL major version** cannot read the old volume. Back up, change the image in `docker-compose.yml`, run `sudo docker compose down`, then `sudo docker volume rm algomail_db`, then `restore.sh` and `install.sh`.

**Settings in `.env`:** edit, then run `install.sh`.

**New DKIM key** (if `secrets/` leaked): set `DKIM_SELECTOR=mail2` in `.env`, delete `secrets/dkim.pem`, run `install.sh`, and add the new TXT record it prints. Remove the old record after a week.

## Sending through a relay

If the provider blocks outgoing port 25, or your server's address has a bad reputation, send through a mail service that allows forwarded mail:

1. In `.env`: `RELAYHOST=[smtp.example.net]:587` and `RELAYHOST_USER=your-login`
2. `sudo nano secrets/relayhost_password`
3. `sudo ./install.sh`
4. Add the service to your SPF record, as its documentation says.

Incoming port 25 is needed in any case.

## Troubleshooting

Start with `sudo ./install.sh check`. Then look at `sudo ./install.sh logs postfix` or `logs mailer`.

### No mail arrives

- `check` complains about MX or `mx`: fix the record. `mx` must be *DNS only*.
- No `connect from` lines in the Postfix log: port 25 does not get through. Open it at the provider's firewall.
- `No such mailbox`: the user does not exist or is disabled.
- The mail shows *On its way* under All mail and does not reach the mailbox: Dovecot is down. See `logs dovecot`. Nothing is lost; the mailer keeps trying.
- `Temporary failure` or `server configuration problem`: the mailer is down. Senders retry on their own. See `logs mailer`.

### A mail program cannot sign in

- Try the same address and password in the portal. If that fails, make a new password link.
- The server name must be `mx.example.com`. If `mail.` and `webmail.` run through a web proxy such as Cloudflare's, they pass on web pages only.
- No connection at all: ports 993 and 465 are closed, at the provider's firewall or in the user's network.
- After several wrong passwords, answers slow down for a while. An old device with an old password can cause this.

### Sent mail does not arrive or lands in spam

- `You can only send from your own addresses`: the sender address in the mail program belongs to somebody else. Correct it, or add it to the user under *Other addresses*.
- `This account may not send mail`: switch on *May send email* for the user.
- The sender got "Not delivered": the other server's reason is in that message.
- `status=deferred` in `logs postfix`: the other server puts us off, and Postfix keeps trying. See the queue with `sudo docker compose exec postfix mailq`, and retry now with `sudo docker compose exec postfix postqueue -f`.
- The reason mentions *unauthenticated*, *PTR* or *reputation*, or the mail lands in spam: run `check`. If all is well there, look your server's address up at [MXToolbox](https://mxtoolbox.com/blacklists.aspx). Consider a [relay](#sending-through-a-relay).

### A sender got no payment link

Open the message under All mail. *Payment link* says why:

- **sender not authenticated:** their domain has no working SPF or DKIM. No reply goes out, because the address may be forged, and the reply would hit an innocent person. Release the message by hand.
- **automated message, mailing list, automated sender:** machines cannot pay. Whitelist the service.
- **payments are not set up:** set the payment address under Pricing.
- **daily limit for this sender:** see System, *Links per sender per day*.
- **Sent:** it may be in their spam folder. Check your reverse DNS.

### Somebody paid, but the mail is still held

1. Wait a minute. Manual payments are looked for every 15 seconds.
2. Look up the transaction on [Lora](https://lora.algokit.io/mainnet). It must have gone to your payment address, in an accepted asset, with at least the shown amount and the exact note `algomail:…`. A payment without the note cannot be matched automatically.
3. Check the **service fee**: the payment page says *The postage is paid. The 0.1 ALGO service fee is still missing* when only the postage arrived (common when paying from another wallet). The sender pays the fee on the same page: 0.1 ALGO to `SCPNGRT5VK7DQIIVCCCRXKUIVTPCRGWZAYORIED3YE2H33OWHQAEUX6GCM` with the note `algomail-fee:…`.
4. The payer can paste the transaction id on the payment page, under *Already paid?*.
5. If the payment is genuine but does not match, release the message by hand.
6. `job: "watch"` errors in `logs mailer` mean that the Algorand indexer is unreachable. Set another one under System.

### Pera reports an error

- *Not enough …*: the wallet needs the postage, the 0.1 ALGO service fee, the network fee of 0.003 ALGO for the two transfers (0.006 ALGO for a rekeyed account, which may sign with a post-quantum key), and its minimum balance. Paying in USDC therefore still needs ALGO.
- *The wallet changed the transactions while signing*: the network refused the group and nothing was charged. Pay from another wallet with the two QR codes.
- *This account is rekeyed*: in Pera, also connect the account that holds the signing key. This needs Pera 8 or newer.
- Nothing happens: *Use another account* starts a fresh connection.

### Agents get errors

- An HTML page instead of JSON: a web proxy's bot protection, such as Cloudflare's. See [Cloudflare and agents](../README.md#cloudflare-and-agents).
- `503 payments_not_configured`: no payment address, or the facilitator does not support the network.
- 402 again after paying: the `error` field has the reason, usually too little USDC or no opt-in. Nothing was charged.
- 202: do not pay again. The server settles it from the chain.

### Forwarded mail does not arrive

Only for users with a forwarding address. The message shows *Delivery bounced*: the reason is in its details. If it lands in spam there, the user should create a filter for mail with the header `X-AlgoMail-Status`.

Some forwarded mail shows "*Name (address) via AlgoMail*" as its sender. That is on purpose: that sender's domain forbids forwarding without their signature, and the next server would refuse it otherwise. Replies still go to the real sender.

### A filter rule does not forward

`sudo ./install.sh logs dovecot` shows `failed to redirect message` with the reason, and `logs mailer` shows `filter rule passed mail on` for each forward that was accepted. The forward itself then appears with the message under *Incoming*, as for forwarding users. Common reasons: the user may not send, the daily limit, or a message that was already in the mailbox before this version (it has no reference and cannot be forwarded by a rule).

### Locked out

`sudo ./install.sh create-admin yourname` prints a new password link for an existing administrator.

### The certificate was not renewed

With the bundled proxy, certbot checks twice a day and renews each certificate 30 days before it expires; nginx, Postfix and Dovecot take over the new one within a few minutes. See `sudo ./install.sh logs certbot`, `sudo ./install.sh logs proxy` and `sudo ./install.sh logs certsync`. certbot needs port 80 reachable from the internet for each name, including `mx.`. After fixing DNS or a firewall, `sudo ./install.sh certs` tries again at once.

With your own proxy, your own tool renews the certificate; certsync copies it from `CERT_SOURCE` once a minute.
