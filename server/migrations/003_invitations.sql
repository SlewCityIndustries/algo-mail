-- Invitations to open an account. The person chooses their address and password from the emailed link.
CREATE TABLE invitations (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash   bytea NOT NULL UNIQUE,
  email        text NOT NULL,                                  -- where the invitation went
  local_part   text,                                           -- an address kept for them; NULL lets them choose
  message      text NOT NULL DEFAULT '',
  invited_by   uuid REFERENCES users ON DELETE SET NULL,
  user_id      uuid REFERENCES users ON DELETE SET NULL,       -- the account it became
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  used_at      timestamptz,
  withdrawn_at timestamptz
);
CREATE INDEX ON invitations (created_at DESC);
CREATE INDEX ON invitations (lower(email));

ALTER TABLE outbox DROP CONSTRAINT outbox_kind_check;
ALTER TABLE outbox ADD CONSTRAINT outbox_kind_check
  CHECK (kind IN ('forward','mailbox','send','autoreply','whitelist_prompt','invite','invitation'));
