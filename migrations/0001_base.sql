CREATE TABLE oidc_payloads (
  model text NOT NULL,
  id text NOT NULL,
  payload jsonb NOT NULL,
  grant_id text,
  uid text,
  user_code text,
  consumed_at timestamptz,
  expires_at timestamptz,
  PRIMARY KEY (model, id)
);
CREATE INDEX oidc_grant ON oidc_payloads (grant_id);
CREATE INDEX oidc_uid ON oidc_payloads (uid);
CREATE INDEX oidc_expiry ON oidc_payloads (expires_at);

CREATE TABLE login_nonces (
  nonce text PRIMARY KEY,
  interaction text NOT NULL,
  message text,                      -- the exact SIWE message shown, so nothing else can be signed
  address text,
  expires_at timestamptz NOT NULL,
  used_at timestamptz
);

-- A message another service asked a signed-in wallet to approve.
CREATE TABLE sign_requests (
  id text PRIMARY KEY,
  client_id text NOT NULL,
  actor text NOT NULL,
  typed_data jsonb NOT NULL,
  summary jsonb NOT NULL,            -- plain words: { title, lines: [{label, value}], detailsUrl }
  return_url text NOT NULL,
  expires_at timestamptz NOT NULL,
  signature text,
  signed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE profiles (              -- display only
  address text PRIMARY KEY,
  name text,
  ens text,
  picture text,
  fetched_at timestamptz NOT NULL
);
CREATE TABLE rate_counters (
  bucket text NOT NULL,
  window_start timestamptz NOT NULL,
  count int NOT NULL,
  PRIMARY KEY (bucket, window_start)
);
GRANT USAGE ON SCHEMA public TO auth_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO auth_app;
