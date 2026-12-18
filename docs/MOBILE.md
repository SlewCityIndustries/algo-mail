# The mobile app

The AlgoMail app for iOS and Android puts the webmail and the portal into one app, with notifications for new
mail. Users enter your mail domain on the first screen; the app asks the portal (`/api/auth/me`) for the webmail's
address. Nothing needs to be set on the server for that.

Two things are optional and need the server's help: **push notifications** and **links that open the app**. Both
use keys that belong to whoever published the app in the stores, so they work for your users only with that
publisher's keys, or with your own build of the app.

## Push notifications

When a message reaches a user's mailbox, the mailer sends a notification to each phone the user registered.
A phone registers when the user turns on notifications in the app and is signed in on its **Account** tab (the
portal). The app calls `POST /api/me/push/devices` from the portal page, with the portal's session.

**Android (Firebase Cloud Messaging).** In the Firebase project of the app, *Project settings → Service accounts →
Generate new private key*. Save the JSON as `secrets/push_fcm.json`.

**iOS (Apple Push Notification service).** In the Apple Developer account of the app, *Keys → +*, with *Apple Push
Notifications service*. Save the `.p8` as `secrets/push_apns.p8` and set in `.env`:

```
APNS_KEY_ID=ABC123DEFG        # the key's ID
APNS_TEAM_ID=XYZ987TEAM       # the developer account's team ID
APNS_TOPIC=com.slewcity.mail  # the app's bundle ID
```

Then `sudo ./install.sh`. The mailer logs `push notifications on` at start. Either platform alone is fine; an empty
key file turns that platform off.

**What a notification shows.** It passes through Google's or Apple's servers, so you choose:

```
PUSH_PREVIEW=full      # sender and subject (default)
PUSH_PREVIEW=sender    # sender only
PUSH_PREVIEW=none      # "New mail" and the address
```

Phones that uninstalled the app are forgotten on the next notification. A user who signs in on a phone takes that
phone over from whoever used it before. Failures are logged by the mailer as `push notification failed` and kept in
the `push_devices` table (`last_error`).

## Links that open the app

So that links to the portal and the webmail (invitations, whitelist questions, the webmail itself) open in the app,
the sites serve `/.well-known/apple-app-site-association` and `/.well-known/assetlinks.json`. Set in `.env`:

```
APP_IOS_APP_IDS=XYZ987TEAM.com.slewcity.mail
APP_ANDROID_PACKAGE=com.slewcity.mail
APP_ANDROID_SHA256=AB:CD:...    # Play Console → App integrity → App signing key certificate, SHA-256
```

Several values are separated by commas. Pages for senders (payment, web form, agents) stay in the browser. The app
must also list your host names (its entitlements and manifest), so this works only for the domains its publisher
built it for. With your own reverse proxy, forward these two paths of the webmail's name to the portal as well, as
[`proxy/nginx-example.conf`](../proxy/nginx-example.conf) shows.

Check:

```bash
curl -s https://mail.example.com/.well-known/apple-app-site-association
curl -s https://webmail.example.com/.well-known/assetlinks.json
```
