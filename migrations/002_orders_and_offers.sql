CREATE TABLE orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES customers (user_id),
  restaurant_id uuid NOT NULL REFERENCES restaurants (user_id),
  rider_id uuid REFERENCES riders (user_id),
  status text NOT NULL CHECK (
    status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')
  ),
  payment_status text NOT NULL CHECK (
    payment_status IN ('PENDING', 'PAID', 'REFUND_REQUIRED')
  ),
  total int NOT NULL CHECK (total > 0),
  items jsonb NOT NULL,
  drop_lat double precision NOT NULL,
  drop_lng double precision NOT NULL,
  idempotency_key text NOT NULL,
  request_hash text NOT NULL,
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  paid_at timestamptz,
  accepted_at timestamptz,
  ready_at timestamptz,
  assigned_at timestamptz,
  picked_up_at timestamptz,
  delivered_at timestamptz,
  cancelled_at timestamptz,
  UNIQUE (customer_id, idempotency_key)
);

CREATE TABLE offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders (id),
  rider_id uuid NOT NULL REFERENCES riders (user_id),
  status text NOT NULL CHECK (
    status IN ('PENDING', 'ACCEPTED', 'EXPIRED', 'CANCELLED')
  ),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX offers_one_pending_per_order
  ON offers (order_id) WHERE status = 'PENDING';

CREATE UNIQUE INDEX offers_one_accepted_per_order
  ON offers (order_id) WHERE status = 'ACCEPTED';

CREATE INDEX offers_rider_pending_idx
  ON offers (rider_id) WHERE status = 'PENDING';

CREATE INDEX offers_expires_pending_idx
  ON offers (expires_at) WHERE status = 'PENDING';

CREATE INDEX offers_order_rider_idx
  ON offers (order_id, rider_id);

CREATE INDEX orders_ready_unassigned_idx
  ON orders (created_at) WHERE status = 'READY' AND rider_id IS NULL;

CREATE INDEX orders_customer_created_idx
  ON orders (customer_id, created_at);
