# AlgoMail

A complete, self-hosted mail server for your own domain, in Docker. Your users get mailboxes, and read and write mail in the webmail or in any mail program. No outside mail service is involved.

The twist: people on the whitelist write to you for free. Everybody else pays a small amount on Algorand before their email is delivered. Software agents pay through [x402](https://www.x402.org/).

## License

This project is licensed under the MIT License. See the [LICENSE](LICENSE) file for details.

If you find this useful, consider donating to support continued development:
- Algorand: slewcity.algo or [SCPNGRT5VK7DQIIVCCCRXKUIVTPCRGWZAYORIED3YE2H33OWHQAEUX6GCM]

## Service fee

Every time somebody pays postage on Algorand, they also pay a **service fee of 0.1 ALGO** to the developer of AlgoMail, at `SCPNGRT5VK7DQIIVCCCRXKUIVTPCRGWZAYORIED3YE2H33OWHQAEUX6GCM` (slewcity.algo). With Pera, the postage and the fee go out together as one atomic transaction group with a network fee of **0.003 ALGO**, so the sender pays **0.103 ALGO on top of the postage**. From other wallets they are two transfers. A held email is released only when both have arrived.

- The fee comes on top of your price: it never reduces the postage you receive.
- Senders see it on the payment page, itemized, before they sign. You see it in the admin under **Pricing**.
- Payments by agents through x402 carry no service fee: x402 makes exactly one transfer.

## What you get

With the domain `example.com` and the default names:

| Address | For |
| --- | --- |
| `https://webmail.example.com` | Reading and writing mail |
| `https://mail.example.com` | Held mail, whitelist, payments, administration, the public web form |
| `mx.example.com` | Other mail servers, phones and mail programs |

Everything runs in Docker Compose: Postfix, Dovecot, Roundcube, PostgreSQL, a Node.js API and mailer, a React web app, and an nginx reverse proxy that sends each name to the right container, with certbot getting and renewing the Let's Encrypt certificates (both optional, if you already run a proxy).

- [Administration guide](docs/ADMIN.md): users, whitelists, prices, backups, updates, troubleshooting
- [Architecture](docs/ARCHITECTURE.md): how the parts work together, and the agent API
- [Security notes](docs/SECURITY.md)
- [Mobile app](docs/MOBILE.md): push notifications and links that open the app

## What you need

- A Linux server (Debian or Ubuntu are tested) with Git, Docker Engine and the Compose plugin, `openssl` and `curl`. A brand-new, empty server is fine: the [prerequisites](#prerequisites) below install all of it. 2 GB of RAM is enough.
- A domain whose DNS you control.
- A **static public IPv4 address**, and a provider that lets you set **reverse DNS** for it.
- TCP ports **25** (in and out), **465**, **587** and **993** (in) open, and **80** and **443** for the web. Many providers block port 25 until you ask. If outgoing 25 stays blocked, use a relay: see [Sending through a relay](docs/ADMIN.md#sending-through-a-relay).
- An Algorand account that receives the payments, opted in to USDC (ASA 31566704). Senders pay the [service fee](#service-fee) separately; it does not touch this account. Only its address is used. Never enter a private key or recovery phrase anywhere in this system.

## Prerequisites

These steps prepare an empty Debian (12 or 13) or Ubuntu (22.04, 24.04 or 26.04 LTS) server. Paste one block at a time and wait for it to finish. If you already have Git, Docker and Docker Compose, skip to [Install](#install).

1. Connect to your server, with the IP address and login from your provider. Some providers use another name than `root`, such as `ubuntu` or `admin`:

   ```bash
   ssh root@YOUR.SERVER.IP
   ```

2. Update the system. If a question about a configuration file or restarting services appears, press Enter to keep the default:

   ```bash
   sudo apt-get update
   sudo apt-get upgrade -y
   ```

   If you see `sudo: command not found`, which happens on minimal Debian servers, run this as `root`, then repeat the step:

   ```bash
   apt-get update && apt-get install -y sudo
   ```

3. Install Git and the basic tools:

   ```bash
   sudo apt-get install -y git curl openssl ca-certificates
   ```

4. Add Docker's official package source. The same block works on Debian and Ubuntu:

   ```bash
   . /etc/os-release
   sudo install -m 0755 -d /etc/apt/keyrings
   sudo curl -fsSL "https://download.docker.com/linux/$ID/gpg" -o /etc/apt/keyrings/docker.asc
   sudo chmod a+r /etc/apt/keyrings/docker.asc
   echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/$ID $VERSION_CODENAME stable" | sudo tee /etc/apt/sources.list.d/docker.list
   sudo apt-get update
   ```

5. Install Docker and Docker Compose. Docker starts by itself, now and after every reboot:

   ```bash
   sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
   ```

6. Check that it all works. The first three commands each print a version number, the last one prints "Hello from Docker!":

   ```bash
   git --version
   sudo docker --version
   sudo docker compose version
   sudo docker run --rm hello-world
   ```

7. If your provider has a firewall or "security group" in its control panel, allow incoming TCP ports 25, 80, 443, 465, 587 and 993, and keep 22 open for SSH. Ask the provider to unblock outgoing port 25 if it is closed.

**Not a blank server?** If Docker came from your distribution's own packages (`docker.io`), follow [Docker's guide](https://docs.docker.com/engine/install/) to replace it. On other Linux distributions, use that guide in place of steps 4 and 5, and your own package manager for the rest.

## Install

1. Get the code onto the server. Run all the commands below from the `algo-mail` folder:

   ```bash
   git clone https://github.com/SlewCityIndustries/algo-mail.git
   cd algo-mail
   ```

2. Run the installer. It asks for your domain, the name of your service, the three host names (defaults `mail.`, `webmail.` and `mx.` of your domain), whether to use the bundled nginx reverse proxy (with Let's Encrypt certificates from certbot), and an email address for Let's Encrypt:

   ```bash
   sudo ./install.sh
   ```

   It writes your answers to `.env`, creates the passwords and the DKIM key in `secrets/`, builds and starts the containers, and prints the DNS records to create. To answer again later: `sudo ./install.sh configure`.

   For scripts, give the answers as options:

   ```bash
   sudo ./install.sh --domain example.com --name "Example Mail" --email you@elsewhere.com --yes
   ```

3. Create the administrator. The command prints a link to set the password:

   ```bash
   sudo ./install.sh create-admin yourname
   ```

   `postmaster@`, `abuse@` and `dmarc@` your domain go to this user, without payment.

4. Create the DNS records, **except MX**. `sudo ./install.sh dns` prints them with your address and key filled in:

   | Type | Name | Content |
   | --- | --- | --- |
   | A | `mail` | your server's IP |
   | A | `webmail` | your server's IP |
   | A | `mx` | your server's IP, **never through a web proxy** |
   | MX | `@` | `mx.example.com`, priority 10 |
   | TXT | `@` | `v=spf1 mx ~all`, see below |
   | TXT | `mx` | `v=spf1 a -all` |
   | TXT | `_dmarc` | `v=DMARC1; p=none; rua=mailto:dmarc@example.com` |
   | TXT | `mail1._domainkey` | printed by the installer |

   - With the bundled proxy, certbot gets the certificates for all three names by itself a few minutes after the A records exist (`sudo ./install.sh certs` tries at once). nginx, Postfix and Dovecot use temporary self-signed ones until then.
   - **`mx` must point straight at the server.** If you use Cloudflare, set it to *DNS only*: web proxies do not carry email, and mail programs connect to this name too.
   - **SPF:** keep a single SPF record. If other services also send mail for your domain, merge `mx` into the existing record.
   - **No AAAA record for `mx`:** Postfix is set to IPv4, where sender reputation is simpler.
   - **Reverse DNS:** ask your server's provider to set the PTR record of the IP to `mx.example.com`. Many mail services refuse your mail without it.

5. Open `https://mail.example.com/login`. Under **Pricing**, set your Algorand payment address (until you do, postage goes to the default account, slewcity.algo). The overview warns you while something is missing, such as the USDC opt-in. To try everything with test money first, switch the network to TestNet.

6. Create your users, or invite them by email under **Invitations**, set up [phones and mail programs](docs/ADMIN.md#phones-and-mail-programs), and whitelist the senders they depend on: banks, shops, anything that sends sign-in codes. Automated senders cannot pay.

7. **If the domain already receives mail somewhere else**, create a user here for every address you still need first: once MX is replaced, mailboxes at the old provider get no new mail. Then create the MX record (and delete the old ones), and check:

   ```bash
   sudo ./install.sh check
   ```

8. Send yourself an email from an outside address that is not whitelisted. You should get a payment link within a minute. Then write to that address from the webmail: it must arrive, and the answer must come back without payment. After a few weeks without problems in the DMARC reports, change `p=none` to `p=quarantine`.

## Bring your own reverse proxy

If ports 80 and 443 already belong to a web server on this machine, answer *no* to the bundled proxy (or pass `--own-proxy`). Then:

- Forward `https://mail.example.com` to `127.0.0.1:8013` and `https://webmail.example.com` to `127.0.0.1:8014` (`LOCAL_HTTP_PORT` and `LOCAL_WEBMAIL_PORT` in `.env`). Set `X-Forwarded-For` to the visitor's address, replacing any value the visitor sent. [`proxy/nginx-example.conf`](proxy/nginx-example.conf) shows a complete nginx setup.
- Postfix and Dovecot need a certificate for `mx.example.com`. Point `.env` at it, for example for certbot:

  ```
  CERT_SOURCE=/etc/letsencrypt
  ```

  If the certificate is not under `live/mx.example.com/` there, also set `CERT_FILE` and `KEY_FILE` to its paths inside `CERT_SOURCE`.

  `certsync` copies only this certificate into the mail containers once a minute, so renewals are picked up by themselves. Run `sudo ./install.sh` after changing `.env`.

## Cloudflare and agents

You do not need Cloudflare. If you put `mail.` and `webmail.` behind Cloudflare's proxy (orange cloud) anyway, create them *DNS only* first so certbot can get the certificates, then switch them to *Proxied* with SSL mode **Full (strict)**, and list [Cloudflare's IP ranges](https://www.cloudflare.com/ips/) in `TRUSTED_PROXIES` in `.env` so the real visitor addresses reach the rate limits.

Agents call `https://mail.example.com/api/x402/send`. Cloudflare's bot protection can answer them with a challenge page that they cannot solve. In Cloudflare, open **Security, WAF, Custom rules** and add a *Skip* rule for `http.host eq "mail.example.com" and starts_with(http.request.uri.path, "/api/x402/")`. Bot Fight Mode on the free plan ignores such rules, so switch it off if agents get blocked. Leave Rocket Loader off for this host: it adds scripts that the site's security policy blocks.

## Commands

| Command | Does |
| --- | --- |
| `sudo ./install.sh` | Installs, or applies changes and updates |
| `sudo ./install.sh configure` | Asks the setup questions again, then installs |
| `sudo ./install.sh check` | Tests containers, certificates, ports and DNS |
| `sudo ./install.sh dns` | Prints the DNS records |
| `sudo ./install.sh certs` | Asks Let's Encrypt now for missing certificates (bundled proxy) |
| `sudo ./install.sh status` / `logs [service]` | Shows the containers / follows the logs |
| `sudo ./install.sh create-admin <name>` | Creates an administrator, or a new password link for one |
| `sudo scripts/backup.sh` / `scripts/restore.sh <file>` | Backs up / restores |

## Settings

The installer writes the important ones. Everything else in `.env` is explained in [`.env.example`](.env.example): a relay for outgoing mail, DNS block lists, the largest accepted email, ports and private network ranges. Prices, payment addresses, limits and whitelists are set in the web admin, not in files.

## Limits to know about

- **A new mail server has no reputation.** Even with perfect DNS, big providers may put your first emails into spam. Start with people who know you, and ask them to mark the mail as not spam. If your server's address has a bad history, use a [relay](docs/ADMIN.md#sending-through-a-relay).
- **Mail only.** No calendar, no synchronised contacts, no out-of-office replies. Filter rules, which sort into folders and forward, are in the webmail under Settings, Filters; see [Filter rules](docs/ADMIN.md#filter-rules).
- **Attachments** up to about 18 MB in all, as with most providers.
- **Native ALGO works for people, not through x402.** The x402 Algorand scheme only transfers ASAs, such as USDC. Agents that want to pay in ALGO can use the web form's invoice.
- **Payments are final.** Nothing here can refund. To refund somebody, send it from your own wallet. The 0.1 ALGO service fee is not refundable.
- **Senders need some ALGO even when paying in USDC,** for the service fee and the network fee.

## Tests

`server/test` covers pricing, sender checks, sending, the whitelist, on-chain and x402 payments, forwarding and access rights. It needs Node 24 and an empty PostgreSQL database, **which it wipes**:

```bash
docker run -d --name algomail-test -e POSTGRES_USER=algomail -e POSTGRES_PASSWORD=test postgres:18-alpine
docker run --rm --network container:algomail-test -v "$PWD/server:/src:ro" -w /app node:24-alpine \
  sh -c 'cp -r /src/. . && npm ci --ignore-scripts && npm test'
docker rm -f algomail-test
```
