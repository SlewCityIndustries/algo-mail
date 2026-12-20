# Security notes

## What protects what

**Money.** No private key exists in this system; it knows only your public receiving address. Changing that address, the network, the facilitator or the node asks for the administrator's password again, and is logged. A facilitator or node that lies can get mail delivered unpaid, but cannot take funds. Algorand payments reported by a facilitator are checked on chain afterwards.

**Skipping payment.** The whitelist counts only for senders proven by SPF, DKIM or DMARC. The web form and agents never use the whitelist. Payment links carry a keyed signature, and a message id seen in a public transaction note does not open anything.

**Abuse of the server by spammers.** Port 25 accepts mail for `example.com` only and trusts no network, not even Docker's own. Sending elsewhere needs a password, works only from the user's own addresses, and has a daily limit. The internal sending port is not published, and only the mailer's address may use it. Automatic replies go only to verified, human-looking senders, at most 10 a day each, so forged mail cannot turn the server against third parties.

**Hostile email.** HTML is sanitized on the server, then shown in a frame that cannot run scripts, under a content security policy that allows no foreign scripts. Remote images are dropped, so senders cannot track readers. Attachments are never opened or previewed. **There is no virus scanner**: downloaded originals deserve the usual care.

**Accounts.** Passwords need 12 characters and are stored as Argon2id hashes. Mail programs can sign in over encrypted connections only, and wrong passwords are slowed down. Sign-in is limited per address and per account. Session cookies are HttpOnly, Secure, SameSite=Strict and bound to the host, and the database holds only their hashes. Requests from other sites are refused. The same password opens the portal, the webmail and mail programs, so it also sits on users' phones. **Give administrators a separate account that is not set up on any device,** and use your everyday address as a normal user. There is no second factor. If that worries you, put `/admin` and `/api/admin` behind [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/).

**Webmail.** Roundcube is the largest piece of foreign code here, so it is fenced in: its own host name, so that a hole in it cannot act in the portal; no way to the mailer, the API or the other database; read-only, and unpacked afresh at every start. Keep it updated.

**Containers.** The application containers run as unprivileged users with a read-only file system and no capabilities. Postfix, Dovecot and PostgreSQL keep only what they need to start and change user. Nothing uses `privileged` or the Docker socket. The database has no route to the internet, and the application is not its superuser. npm install scripts are disabled.

**Input.** Every request is checked against a schema, and every database query uses parameters. Addresses follow a strict grammar, so they cannot carry extra headers or recipients.

## Secrets

In `secrets/`, created by `install.sh`, a folder only root can enter:

| File | If it leaks |
| --- | --- |
| `app_secret` | Payment, whitelist and bounce links can be forged. Delete it and run `install.sh`; links already sent stop working |
| `dkim.pem` | Others can sign as your domain. [Make a new key](ADMIN.md#updates) |
| `db_password`, `db_dovecot_password`, `roundcube_db_password` | Of little use, since the database is not reachable from outside. Delete the file and run `install.sh` |
| `db_admin_password` | The same. Changing it needs `ALTER ROLE postgres` as well as the file |
| `roundcube_des_key` | Passwords in open webmail sessions can be decrypted by somebody who also has the database. Delete it and run `install.sh`; users sign in again |
| `relayhost_password` | Others can send through your relay account. Change it there |

The files inside are readable by other users on purpose: the containers run under different users, and the folder keeps everyone else on the server out. Anybody who can use Docker on the server is effectively root and can read everything, so keep the `docker` group empty.

## Rate limits

| What | Limit |
| --- | --- |
| Mail per sending server | 200 recipients an hour, plus Postfix's connection limits |
| Mail per sender address | 60 recipients an hour |
| Mail a user sends | 500 recipients a day, forwards by filter rules included |
| Sign-in to mail ports | 20 a minute per address at Postfix; growing delays at Dovecot |
| Webmail sign-in | 5 wrong passwords a minute |
| API per visitor | 300 requests a minute; web form 10 messages per 10 minutes; agents 60 a minute |
| Portal sign-in | 10 attempts per visitor and 20 per account in 15 minutes |

The mail limits can be changed under System. The hourly and sign-in counters start over when a container restarts.

Docker must pass on real client addresses, or all senders share one limit and SPF fails for everybody. It does so for IPv4 by default. If the Postfix log shows every connection from an address such as `172.x.0.1`, look for `"userland-proxy"` or `"iptables": false` in `/etc/docker/daemon.json`.

## Privacy

Mail is stored unencrypted, like on most mail servers: mailboxes as files, held mail in the database. Root on the server can read them. Administrators of the web interface see senders, subjects and status, but not bodies. Payment notes on the public chain contain only a random message id, but the payer's wallet and your receiving address are public.

## Good habits

- Run `install.sh` monthly for updated base images, after a backup.
- Keep backups encrypted and off the server, and test a restore.
- Look through the audit log for sign-ins and `settings.changed` entries you do not recognise.
- Keep only a small balance in the receiving account and move the rest to cold storage.

**Mobile app.** Push notifications (optional, [docs/MOBILE.md](MOBILE.md)) pass through Google's or Apple's servers and by default carry the sender and subject of new mail; set `PUSH_PREVIEW=sender` or `none` to keep them out. Only the mailer holds the push keys. The app registers a phone through the portal session, like any other portal request.
