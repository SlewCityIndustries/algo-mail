-- Own mailboxes (Dovecot) and sending by users.
ALTER TABLE users ADD COLUMN can_send boolean NOT NULL DEFAULT true;
-- The mailbox server cannot read the older password format. These users need a new password link.
UPDATE users SET password_hash = NULL WHERE password_hash NOT LIKE '$argon2id$%';

-- internal: from one user of this server to another, or a delivery report
ALTER TABLE messages DROP CONSTRAINT messages_source_check;
ALTER TABLE messages ADD CONSTRAINT messages_source_check CHECK (source IN ('smtp','web','x402','internal'));

-- Mail that users send. The content is dropped once it is on its way: the mail program keeps the copy in "Sent".
CREATE TABLE sent_messages (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  from_addr    text NOT NULL,
  subject      text NOT NULL DEFAULT '',
  header_msgid text,
  size         int NOT NULL,
  recipients   int NOT NULL,
  raw          bytea,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON sent_messages (user_id, created_at DESC);

-- mailbox: into the user's own mailbox. send: to an outside address, one row per recipient.
ALTER TABLE outbox DROP CONSTRAINT outbox_kind_check;
ALTER TABLE outbox ADD CONSTRAINT outbox_kind_check CHECK (kind IN ('forward','mailbox','send','autoreply','whitelist_prompt','invite'));
ALTER TABLE outbox ADD COLUMN sent_id uuid REFERENCES sent_messages ON DELETE CASCADE;
CREATE INDEX ON outbox (sent_id);

-- Mailboxes are stored under the user's id, so a new user with an old name never sees the old mail.
-- Dovecot removes a mailbox from disk only when it is listed here, never because a user is merely missing.
CREATE TABLE deleted_mailboxes (id uuid PRIMARY KEY, at timestamptz NOT NULL DEFAULT now());
CREATE FUNCTION remember_deleted_mailbox() RETURNS trigger LANGUAGE plpgsql AS
  $$ BEGIN INSERT INTO deleted_mailboxes (id) VALUES (OLD.id) ON CONFLICT DO NOTHING; RETURN OLD; END $$;
CREATE TRIGGER users_deleted AFTER DELETE ON users FOR EACH ROW EXECUTE FUNCTION remember_deleted_mailbox();

-- All that Dovecot may read. Its database role sees nothing else.
CREATE VIEW mailboxes AS SELECT id, local_part, password_hash FROM users WHERE active;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'algomail_dovecot') THEN
    GRANT SELECT ON mailboxes, deleted_mailboxes TO algomail_dovecot;
  END IF;
END $$;
