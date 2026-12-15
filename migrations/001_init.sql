-- 001_init.sql — bins, ledger, indexes, append-only trigger, seed bins.
-- Mirrors DESIGN.md §8.

-- Current state: one row per bin. A bin holds at most one product+batch.
-- Empty bin: quantity = 0, product_id and batch_id NULL.
CREATE TABLE bins (
  bin_id     TEXT PRIMARY KEY,
  product_id TEXT,
  batch_id   TEXT,
  quantity   INTEGER NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  plant      TEXT,                                   -- plain columns, not enforced
  warehouse  TEXT,
  zone       TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((quantity = 0) = (product_id IS NULL)),     -- empty <=> no product
  CHECK ((product_id IS NULL) = (batch_id IS NULL))  -- batch accompanies product
);

-- Append-only history: one row per transaction_id.
CREATE TABLE ledger (
  ledger_id      BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  transaction_id TEXT NOT NULL,
  type           TEXT NOT NULL CHECK (type IN ('RECEIVE', 'MOVE', 'PICK')),
  status         TEXT NOT NULL CHECK (status IN ('APPLIED', 'REJECTED')),
  reason         TEXT,
  operator_id    TEXT NOT NULL,
  order_id       TEXT,
  source_bin     TEXT,
  dest_bin       TEXT,
  product_id     TEXT,
  batch_id       TEXT,
  quantity       INTEGER NOT NULL CHECK (quantity > 0),
  payload_hash   TEXT NOT NULL,
  response       JSONB NOT NULL,
  client_ts      TIMESTAMPTZ,
  server_ts      TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT ledger_transaction_id_key UNIQUE (transaction_id),
  CHECK (status = 'APPLIED' OR reason IS NOT NULL),
  CHECK (order_id IS NULL OR type = 'PICK')
);

-- Indexes: recent feed, per-bin history (source and destination), rejected queue.
CREATE INDEX ledger_recent_idx
  ON ledger (server_ts DESC, ledger_id DESC);
CREATE INDEX ledger_source_idx
  ON ledger (source_bin, ledger_id DESC) WHERE source_bin IS NOT NULL;
CREATE INDEX ledger_dest_idx
  ON ledger (dest_bin, ledger_id DESC) WHERE dest_bin IS NOT NULL;
CREATE INDEX ledger_rejected_idx
  ON ledger (ledger_id) WHERE status = 'REJECTED';

-- Append-only enforcement, built now: reject UPDATE and DELETE on ledger.
CREATE FUNCTION ledger_forbid_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'ledger is append-only: % is not allowed', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER ledger_append_only
  BEFORE UPDATE OR DELETE ON ledger
  FOR EACH ROW EXECUTE FUNCTION ledger_forbid_change();

-- Seed bins from DESIGN.md. Both start empty.
INSERT INTO bins (bin_id) VALUES ('A-12'), ('B-05');
