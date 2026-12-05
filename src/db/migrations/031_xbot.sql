-- X bot (PROPOSAL 6.1, N1): reply ledger (idempotent, at most one reply per key) and the handle-binding challenges.
-- `mentions` (001) is the per-post idempotency row: unique post_id, locked FOR UPDATE while a mention is processed.

-- One row per reply the bot decided to write (posted or dry-run). `reply_key` makes every reply idempotent:
--   mention:<postId>            answer to a command
--   take:<takeId>:<TYPE>        thread follow-up for TAKE_OPENED / EXIT / POSTMORTEM (also written, with kind 'covered', when a command reply already said it)
--   hcs:<hcs_messages.id>       thread follow-up for TRIM
--   unbound:<xUserId>:<day>     instruction reply to an unbound handle (once a day)
CREATE TABLE xbot_replies (
  id               bigserial PRIMARY KEY,
  reply_key        text NOT NULL,
  take_id          text,
  mention_post_id  text,
  in_reply_to      text,
  tweet_id         text,
  kind             text NOT NULL,
  text_hash        text,
  posted           boolean NOT NULL DEFAULT false,
  dry_run          boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT xbot_replies_key UNIQUE (reply_key)
);
CREATE INDEX xbot_replies_take_idx ON xbot_replies (take_id);

-- Handle binding: one row per attempt. `message` is the challenge the wallet signs; `code_verifier` is the OAuth 2.0 PKCE secret.
CREATE TABLE bind_challenges (
  state            text PRIMARY KEY,
  user_id          text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  nonce            text NOT NULL,
  message          text NOT NULL,
  code_verifier    text NOT NULL,
  redirect_uri     text NOT NULL,
  expires_at       timestamptz NOT NULL,
  x_user_id        text,
  x_bound_at       timestamptz,
  wallet_account   text,
  wallet_bound_at  timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX bind_challenges_user_idx ON bind_challenges (user_id, created_at DESC);

-- One Hedera account belongs to one user.
CREATE UNIQUE INDEX users_hedera_account_idx ON users (hedera_account) WHERE hedera_account IS NOT NULL;
