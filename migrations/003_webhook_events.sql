CREATE TABLE webhook_events (
  id text PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders (id),
  received_at timestamptz NOT NULL DEFAULT now()
);
