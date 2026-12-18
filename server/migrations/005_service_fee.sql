-- The 0.1 ALGO service fee that comes with each postage payment on Algorand (see src/service-fee.ts).
CREATE TABLE service_fees (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id      uuid REFERENCES messages ON DELETE SET NULL,
  network         text NOT NULL,
  txid            text NOT NULL,
  payer           text NOT NULL,
  pay_to          text NOT NULL,
  amount          numeric(40,0) NOT NULL,     -- microALGO
  confirmed_round bigint,
  via             text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (network, txid)
);
CREATE INDEX ON service_fees (message_id);
