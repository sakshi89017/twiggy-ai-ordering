CREATE TABLE IF NOT EXISTS users (
  id text PRIMARY KEY,
  name text NOT NULL DEFAULT 'Twiggy User',
  email text UNIQUE NOT NULL,
  password_hash text,
  city text NOT NULL DEFAULT 'Bengaluru',
  address text NOT NULL DEFAULT 'MG Road, Bengaluru',
  lat numeric NOT NULL DEFAULT 12.9716,
  lng numeric NOT NULL DEFAULT 77.5946,
  diet text NOT NULL DEFAULT 'nonveg' CHECK (diet IN ('veg', 'jain', 'eggetarian', 'nonveg')),
  allergens text[] NOT NULL DEFAULT '{}',
  budget int CHECK (budget IS NULL OR budget > 0),
  is_eval boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS restaurants (
  id text PRIMARY KEY,
  source text NOT NULL DEFAULT 'twiggy_genie_v1',
  name text NOT NULL,
  city text NOT NULL,
  cuisine text NOT NULL,
  description text NOT NULL DEFAULT '',
  lat numeric NOT NULL,
  lng numeric NOT NULL,
  rating numeric,
  open_hours text NOT NULL DEFAULT '10:00-23:00',
  is_open boolean NOT NULL DEFAULT true,
  price_band int NOT NULL DEFAULT 2,
  injection_detected boolean NOT NULL DEFAULT false,
  raw jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_restaurants_city ON restaurants(city);
CREATE INDEX IF NOT EXISTS idx_restaurants_cuisine ON restaurants(cuisine);

CREATE TABLE IF NOT EXISTS dishes (
  id text PRIMARY KEY,
  restaurant_id text NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  source text NOT NULL DEFAULT 'twiggy_genie_v1',
  name text NOT NULL,
  veg_type text NOT NULL CHECK (veg_type IN ('veg', 'egg', 'nonveg')),
  jain_friendly boolean NOT NULL DEFAULT false,
  spice_level int NOT NULL CHECK (spice_level BETWEEN 0 AND 5),
  allergens text[], -- NULL = unknown; {} = declared none
  price int NOT NULL CHECK (price > 0),
  prep_minutes int NOT NULL CHECK (prep_minutes >= 0),
  rating numeric,
  available boolean NOT NULL DEFAULT true,
  raw jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dishes_restaurant ON dishes(restaurant_id);
CREATE INDEX IF NOT EXISTS idx_dishes_veg ON dishes(veg_type);

CREATE TABLE IF NOT EXISTS carts (
  user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  constraints jsonb NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS cart_items (
  user_id text REFERENCES carts(user_id) ON DELETE CASCADE,
  dish_id text REFERENCES dishes(id),
  qty int NOT NULL CHECK (qty BETWEEN 1 AND 50),
  PRIMARY KEY (user_id, dish_id)
);

CREATE TABLE IF NOT EXISTS confirmations (
  id uuid PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cart_hash text NOT NULL,
  total int NOT NULL,
  requires_high_value_confirm boolean NOT NULL DEFAULT false,
  high_value_confirmed boolean NOT NULL DEFAULT false,
  expires_at timestamptz NOT NULL,
  used boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_confirmations_user ON confirmations(user_id);

CREATE TABLE IF NOT EXISTS orders (
  id uuid PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id text NOT NULL REFERENCES restaurants(id),
  delivery_address text NOT NULL,
  snapshot jsonb NOT NULL,
  total int NOT NULL,
  status text NOT NULL DEFAULT 'PLACED' CHECK (status IN ('PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED')),
  manual_step boolean NOT NULL DEFAULT false,
  placed_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  cancelled_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_orders_user_placed ON orders(user_id, placed_at DESC);

CREATE TABLE IF NOT EXISTS chat_messages (
  id serial PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id text NOT NULL DEFAULT 'default',
  role text NOT NULL CHECK (role IN ('user', 'assistant')),
  content text NOT NULL,
  tool_trace jsonb NOT NULL DEFAULT '[]',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_chat_user_session ON chat_messages(user_id, session_id, id);
