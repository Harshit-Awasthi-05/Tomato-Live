CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role text NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  name text NOT NULL,
  email text UNIQUE,
  password_hash text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE customers (
  user_id uuid PRIMARY KEY REFERENCES users (id),
  lat double precision NOT NULL,
  lng double precision NOT NULL
);

CREATE TABLE restaurants (
  user_id uuid PRIMARY KEY REFERENCES users (id),
  lat double precision NOT NULL,
  lng double precision NOT NULL
);

CREATE TABLE riders (
  user_id uuid PRIMARY KEY REFERENCES users (id),
  capacity int NOT NULL CHECK (capacity > 0),
  active_load int NOT NULL DEFAULT 0 CHECK (active_load >= 0 AND active_load <= capacity)
);
