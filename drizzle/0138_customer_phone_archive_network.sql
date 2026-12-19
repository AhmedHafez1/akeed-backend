-- What a deleted store may show other stores for a phone: its latest three
-- confirmed, refused or no-reply outcomes, when the store was eligible. Rows
-- archived before this keep zeros: their orders are gone, so their capped
-- share cannot be rebuilt.
ALTER TABLE customer_phone_archive
  ADD COLUMN IF NOT EXISTS net_orders integer NOT NULL DEFAULT 0
    CONSTRAINT customer_phone_archive_net_orders_check CHECK (net_orders >= 0),
  ADD COLUMN IF NOT EXISTS net_confirmed integer NOT NULL DEFAULT 0
    CONSTRAINT customer_phone_archive_net_confirmed_check CHECK (net_confirmed >= 0),
  ADD COLUMN IF NOT EXISTS net_refused integer NOT NULL DEFAULT 0
    CONSTRAINT customer_phone_archive_net_refused_check CHECK (net_refused >= 0),
  ADD COLUMN IF NOT EXISTS net_no_reply integer NOT NULL DEFAULT 0
    CONSTRAINT customer_phone_archive_net_no_reply_check CHECK (net_no_reply >= 0),
  ADD COLUMN IF NOT EXISTS net_stores integer NOT NULL DEFAULT 0
    CONSTRAINT customer_phone_archive_net_stores_check CHECK (net_stores >= 0);
