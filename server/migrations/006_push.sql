-- Phones that want a notification when new mail reaches the user's mailbox (see src/push.ts).
-- The mobile app registers itself through the portal while the user is signed in there.
CREATE TABLE push_devices (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  platform      text NOT NULL CHECK (platform IN ('ios', 'android')),
  token         text NOT NULL UNIQUE,       -- APNs device token (iOS) or FCM registration token (Android)
  name          text NOT NULL DEFAULT '',   -- such as "Pixel 9", shown to the user
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  last_sent_at  timestamptz,
  last_error    text
);
CREATE INDEX ON push_devices (user_id);
