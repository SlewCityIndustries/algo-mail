-- Users may receive payments in their own Algorand account and set their own price.
ALTER TABLE users ADD COLUMN pay_to_algorand text;
-- Asset ids the account could receive at the last check (an ASA needs an opt-in). Only these are offered to senders.
ALTER TABLE users ADD COLUMN pay_assets text[] NOT NULL DEFAULT '{}';
