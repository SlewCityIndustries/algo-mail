CREATE TABLE settings (
  key        text PRIMARY KEY,
  value      jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE users (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  local_part      text NOT NULL UNIQUE CHECK (local_part = lower(local_part)),
  display_name    text NOT NULL DEFAULT '',
  role            text NOT NULL DEFAULT 'user' CHECK (role IN ('user','admin')),
  delivery_mode   text NOT NULL DEFAULT 'local' CHECK (delivery_mode IN ('local','forward')),
  forward_to      text,
  password_hash   text,
  active          boolean NOT NULL DEFAULT true,
  require_payment boolean NOT NULL DEFAULT true,
  price_usd       numeric(12,6),              -- NULL: use the global price
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (delivery_mode = 'local' OR forward_to IS NOT NULL)
);

-- Extra addresses for a user. postmaster@ and abuse@ must stay reachable without payment (RFC 2142).
CREATE TABLE aliases (
  local_part     text PRIMARY KEY CHECK (local_part = lower(local_part)),
  user_id        uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  bypass_payment boolean NOT NULL DEFAULT false
);

CREATE TABLE sessions (
  token_hash bytea PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  ip         text,
  user_agent text,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX ON sessions (user_id);

CREATE TABLE invites (
  token_hash bytea PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);

CREATE TABLE payment_assets (
  id           serial PRIMARY KEY,
  network      text NOT NULL,                 -- CAIP-2, e.g. algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73k
  asset_id     text NOT NULL,                 -- '0' is native ALGO; otherwise an ASA id or EVM contract
  symbol       text NOT NULL,
  decimals     int  NOT NULL CHECK (decimals BETWEEN 0 AND 19),
  enabled      boolean NOT NULL DEFAULT false,
  price_mode   text NOT NULL CHECK (price_mode IN ('usd','fixed')),
  rate_source  text NOT NULL DEFAULT 'manual' CHECK (rate_source IN ('manual','coinbase')),
  usd_rate     numeric(24,12),                -- USD per whole unit; kept fresh for 'coinbase'
  rate_at      timestamptz,
  fixed_amount numeric(40,19),                -- whole units per email when price_mode = 'fixed'
  extra        jsonb NOT NULL DEFAULT '{}',   -- x402 extras, e.g. the EIP-712 name/version of an EVM token
  UNIQUE (network, asset_id)
);
INSERT INTO payment_assets (network, asset_id, symbol, decimals, enabled, price_mode, rate_source, usd_rate, extra) VALUES
  ('algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73k', '31566704', 'USDC', 6, true,  'usd', 'manual',   1,    '{}'),
  ('algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73k', '0',        'ALGO', 6, true,  'usd', 'coinbase', NULL, '{}'),
  ('algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe', '10458941', 'USDC', 6, true,  'usd', 'manual',   1,    '{}'),
  ('algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe', '0',        'ALGO', 6, true,  'usd', 'coinbase', NULL, '{}'),
  ('eip155:8453', '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', 'USDC', 6, false, 'usd', 'manual', 1, '{"name":"USD Coin","version":"2"}');

CREATE TABLE whitelist (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id               uuid REFERENCES users ON DELETE CASCADE,   -- NULL: global
  kind                  text NOT NULL CHECK (kind IN ('address','domain')),
  value                 text NOT NULL CHECK (value = lower(value)),
  include_subdomains    boolean NOT NULL DEFAULT false,
  -- A From address is trivial to forge, so an entry normally counts only with passing SPF/DKIM.
  allow_unauthenticated boolean NOT NULL DEFAULT false,
  note                  text NOT NULL DEFAULT '',
  created_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (user_id, kind, value)
);
CREATE INDEX ON whitelist (value);

CREATE TABLE messages (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  source         text NOT NULL CHECK (source IN ('smtp','web','x402')),
  -- settling: an x402 payment was handed to the facilitator and its outcome is not known yet
  status         text NOT NULL CHECK (status IN ('held','settling','released','blocked','expired','deleted')),
  hold_reason    text,
  release_reason text,
  rcpt_addr      text NOT NULL,
  env_from       text NOT NULL DEFAULT '',
  from_addr      text NOT NULL DEFAULT '',
  from_name      text NOT NULL DEFAULT '',
  subject        text NOT NULL DEFAULT '',
  header_msgid   text,
  size           int NOT NULL,
  client_ip      text,
  queue_id       text,
  auth_ok        boolean NOT NULL DEFAULT false,
  auth           jsonb NOT NULL DEFAULT '{}',
  auth_headers   text NOT NULL DEFAULT '',    -- Authentication-Results + ARC set, prepended when forwarding
  spam_score     numeric(6,1) NOT NULL DEFAULT 0,
  spam_reasons   jsonb NOT NULL DEFAULT '[]',
  price_usd      numeric(12,6),
  content_hash   bytea,
  autoreply      text,
  received_at    timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz,
  released_at    timestamptz,
  read_at        timestamptz
);
CREATE INDEX ON messages (user_id, received_at DESC);
CREATE INDEX ON messages (status, received_at DESC);
CREATE INDEX ON messages (from_addr);
-- Postfix may redeliver when a connection drops after we stored the message.
CREATE UNIQUE INDEX ON messages (queue_id, user_id, rcpt_addr) WHERE queue_id IS NOT NULL;

-- Separate, so that lists never load bodies and retention can drop content but keep the record.
CREATE TABLE message_raw (
  message_id uuid PRIMARY KEY REFERENCES messages ON DELETE CASCADE,
  raw        bytea NOT NULL
);

-- The exact amounts shown to a payer. A payment is measured against these, not the current price.
CREATE TABLE quotes (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id uuid NOT NULL REFERENCES messages ON DELETE CASCADE,
  network    text NOT NULL,
  asset_id   text NOT NULL,
  symbol     text NOT NULL,
  decimals   int NOT NULL,
  amount     numeric(40,0) NOT NULL,          -- atomic units
  amount_usd numeric(12,6),
  pay_to     text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON quotes (message_id);
CREATE INDEX ON quotes (pay_to, created_at DESC);

CREATE TABLE payments (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id      uuid REFERENCES messages ON DELETE SET NULL,
  method          text NOT NULL CHECK (method IN ('x402','onchain')),
  status          text NOT NULL CHECK (status IN ('settling','confirmed','failed')),
  network         text NOT NULL,
  asset_id        text NOT NULL,
  symbol          text NOT NULL,
  decimals        int NOT NULL,
  amount          numeric(40,0) NOT NULL,
  amount_usd      numeric(12,6),
  payer           text,
  pay_to          text NOT NULL,
  txid            text,
  payload_hash    bytea UNIQUE,               -- x402: one signed payload can pay once
  confirmed_round bigint,                     -- set once we saw it on chain ourselves
  error           text,
  receipt         jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  confirmed_at    timestamptz
);
CREATE UNIQUE INDEX ON payments (network, txid) WHERE txid IS NOT NULL AND status <> 'failed';
CREATE INDEX ON payments (message_id);
CREATE INDEX ON payments (created_at DESC);

CREATE TABLE outbox (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id      uuid REFERENCES messages ON DELETE CASCADE,
  kind            text NOT NULL CHECK (kind IN ('forward','autoreply','whitelist_prompt','invite')),
  rcpt            text NOT NULL,
  data            jsonb NOT NULL DEFAULT '{}',
  status          text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','failed','bounced')),
  attempts        int NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  sent_at         timestamptz
);
CREATE INDEX ON outbox (next_attempt_at) WHERE status = 'queued';
CREATE INDEX ON outbox (message_id);

CREATE TABLE whitelist_prompts (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  from_addr  text NOT NULL,
  answer     text CHECK (answer IN ('yes','no')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, from_addr)                 -- asked once per sender
);

CREATE TABLE counters (
  day date NOT NULL DEFAULT current_date,
  key text NOT NULL,
  n   bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (day, key)
);

CREATE TABLE audit_log (
  id     bigserial PRIMARY KEY,
  at     timestamptz NOT NULL DEFAULT now(),
  actor  text NOT NULL,
  action text NOT NULL,
  target text NOT NULL DEFAULT '',
  detail jsonb NOT NULL DEFAULT '{}',
  ip     text
);
CREATE INDEX ON audit_log (at DESC);
CREATE FUNCTION audit_is_append_only() RETURNS trigger LANGUAGE plpgsql AS
  $$ BEGIN RAISE EXCEPTION 'audit_log is append-only'; END $$;
CREATE TRIGGER audit_append_only BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_is_append_only();
