-- The link-preview image proxy's signing key: one row, 32 random bytes the server writes on first use.
-- Previews and pages carry only image paths this key signed, so the proxy fetches nothing a caller made up.
CREATE TABLE omz.docs_unfurl_key (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  key bytea NOT NULL CHECK (octet_length(key) = 32),
  created_at timestamptz NOT NULL DEFAULT now()
);
