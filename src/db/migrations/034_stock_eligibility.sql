-- N2: per-user eligibility for tokenized stock legs, set by an owner-signed jurisdiction attestation (POST /profile/stocks-eligibility).
CREATE TABLE IF NOT EXISTS stock_eligibility (
  user_id          text PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  eligible         boolean NOT NULL,
  jurisdiction     text NOT NULL,
  attestation      text NOT NULL,
  attestation_hash text NOT NULL,
  owner_sig        text,
  attested_at      timestamptz NOT NULL DEFAULT now()
);
