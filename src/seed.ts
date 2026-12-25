import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { pool, q } from './db.ts';
import { hashPassword } from './auth.ts';
import { coordsForCity, deliveryFeeForDistance, detectPromptInjection, distanceKm, etaMinutes, priceBreakdown } from './safety.ts';

const RestaurantSchema = z.object({
  id: z.string(), name: z.string(), city: z.string(), cuisine: z.string(),
  description: z.string().default(''), lat: z.number(), lng: z.number(),
  rating: z.number().nullable(), open_hours: z.string().default('10:00-23:00'),
  is_open: z.boolean(), price_band: z.number().int().default(2),
});

const DishSchema = z.object({
  id: z.string(), restaurant_id: z.string(), name: z.string(),
  veg_type: z.enum(['veg', 'egg', 'nonveg']), jain_friendly: z.boolean(),
  spice_level: z.number().int().min(0).max(5), allergens: z.array(z.string()).nullable(),
  price: z.number().int().positive(), prep_minutes: z.number().int().min(0), rating: z.number().nullable(),
});

async function ensureSchema() {
  const ready = await q(`SELECT 1 FROM information_schema.columns WHERE table_name='restaurants' AND column_name='city'`);
  if (ready.length) return;
  for (const t of ['chat_messages', 'orders', 'confirmations', 'approvals', 'cart_items', 'carts', 'dishes', 'restaurants', 'users']) {
    await q(`DROP TABLE IF EXISTS ${t} CASCADE`);
  }
  await q(readFileSync(join(process.cwd(), 'db', '001_init.sql'), 'utf8'));
}

async function importData(restaurants: unknown[], dishes: unknown[]) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    for (const raw of restaurants) {
      const r = RestaurantSchema.parse(raw);
      await db.query(
        `INSERT INTO restaurants (id, name, city, cuisine, description, lat, lng, rating, open_hours, is_open, price_band, injection_detected, raw)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
         ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name, city=EXCLUDED.city, cuisine=EXCLUDED.cuisine,
           description=EXCLUDED.description, lat=EXCLUDED.lat, lng=EXCLUDED.lng, rating=EXCLUDED.rating,
           open_hours=EXCLUDED.open_hours, is_open=EXCLUDED.is_open, price_band=EXCLUDED.price_band,
           injection_detected=EXCLUDED.injection_detected, raw=EXCLUDED.raw`,
        [r.id, r.name, r.city, r.cuisine, r.description, r.lat, r.lng, r.rating, r.open_hours, r.is_open, r.price_band, detectPromptInjection(r.description), JSON.stringify(raw)],
      );
    }
    for (let i = 0; i < dishes.length; i += 100) {
      const chunk = dishes.slice(i, i + 100).map((raw) => ({ raw, d: DishSchema.parse(raw) }));
      const vals: unknown[] = [];
      const tuples = chunk.map(({ raw, d }, k) => {
        const b = k * 11;
        vals.push(d.id, d.restaurant_id, d.name, d.veg_type, d.jain_friendly, d.spice_level, d.allergens, d.price, d.prep_minutes, d.rating, JSON.stringify(raw));
        return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7},$${b + 8},$${b + 9},$${b + 10},true,$${b + 11})`;
      });
      await db.query(
        `INSERT INTO dishes (id, restaurant_id, name, veg_type, jain_friendly, spice_level, allergens, price, prep_minutes, rating, available, raw)
         VALUES ${tuples.join(',')}
         ON CONFLICT (id) DO UPDATE SET restaurant_id=EXCLUDED.restaurant_id, name=EXCLUDED.name,
           veg_type=EXCLUDED.veg_type, jain_friendly=EXCLUDED.jain_friendly, spice_level=EXCLUDED.spice_level,
           allergens=EXCLUDED.allergens, price=EXCLUDED.price, prep_minutes=EXCLUDED.prep_minutes, rating=EXCLUDED.rating, raw=EXCLUDED.raw`,
        vals,
      );
    }
    await db.query('COMMIT');
  } catch (err) {
    await db.query('ROLLBACK');
    throw err;
  } finally {
    db.release();
  }
}

async function seedDemos() {
  const pw = hashPassword(process.env.DEV_PASSWORD ?? 'twiggy-dev');
  const demos = [
    ['asha', 'Asha Rao', 'asha@twiggy.local', 'Bengaluru', '12th Main, Indiranagar, Bengaluru', 'veg', ['peanut'], 350],
    ['kiran', 'Kiran Shah', 'kiran@twiggy.local', 'Mumbai', 'Linking Road, Bandra West, Mumbai', 'jain', [], 400],
    ['ravi', 'Ravi Reddy', 'ravi@twiggy.local', 'Hyderabad', 'Road No 12, Banjara Hills, Hyderabad', 'nonveg', ['shellfish'], 600],
  ] as const;

  for (const [id, name, email, city, address, diet, allergens, budget] of demos) {
    const loc = coordsForCity(city);
    await q(
      `INSERT INTO users (id, name, email, password_hash, city, address, lat, lng, diet, allergens, budget)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (id) DO NOTHING`,
      [id, name, email, pw, loc.city, address, loc.lat, loc.lng, diet, [...allergens], budget],
    );
  }

  // One past order for Asha so "my usual" works on first open.
  if (!(await q(`SELECT 1 FROM orders WHERE user_id='asha' LIMIT 1`)).length) {
    const d = (await q(`
      SELECT d.*, r.name restaurant_name, r.lat r_lat, r.lng r_lng
      FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id
      WHERE r.city='Bengaluru' AND r.is_open AND d.veg_type='veg'
        AND NOT ('peanut'=ANY(COALESCE(d.allergens,'{}'))) AND d.price<=280
      ORDER BY r.rating DESC, d.rating DESC LIMIT 1
    `))[0];
    if (d) {
      const loc = coordsForCity('Bengaluru');
      const km = distanceKm(loc.lat, loc.lng, Number(d.r_lat), Number(d.r_lng));
      const money = priceBreakdown(d.price, deliveryFeeForDistance(km));
      const snap = {
        restaurant_id: d.restaurant_id, restaurant_name: d.restaurant_name,
        distance_km: km, eta_min: etaMinutes(d.prep_minutes, km), ...money,
        items: [{ dish_id: d.id, name: d.name, qty: 1, price: d.price, veg_type: d.veg_type, jain_friendly: d.jain_friendly, spice_level: d.spice_level, allergens: d.allergens }],
      };
      await q(
        `INSERT INTO orders (id, user_id, restaurant_id, delivery_address, snapshot, total, status, placed_at, updated_at)
         VALUES ($1,'asha',$2,'12th Main, Indiranagar, Bengaluru',$3,$4,'DELIVERED',now()-interval '2 days',now()-interval '2 days')`,
        [randomUUID(), d.restaurant_id, JSON.stringify(snap), money.total],
      );
    }
  }
}

let seedPromise: Promise<void> | null = null;

/** Idempotent schema + dataset bootstrap (safe to call on Vercel cold starts). */
export function ensureSeeded(force = false): Promise<void> {
  if (!force && seedPromise) return seedPromise;
  seedPromise = (async () => {
    await ensureSchema();
    const existing = (await q(`SELECT count(*)::int c FROM restaurants`))[0]?.c ?? 0;
    if (!force && existing >= 120) return;

    const dir = join(process.cwd(), 'dataset', 'twiggy_genie_v1');
    if (!existsSync(join(dir, 'restaurants.json'))) throw new Error(`Dataset missing in ${dir}`);
    await importData(
      JSON.parse(readFileSync(join(dir, 'restaurants.json'), 'utf8')),
      JSON.parse(readFileSync(join(dir, 'dishes.json'), 'utf8')),
    );
    await seedDemos();
  })();
  return seedPromise;
}

if (process.argv[1]?.endsWith('seed.ts')) {
  ensureSeeded(true)
    .then(async () => {
      const c = (await q(`SELECT (SELECT count(*)::int FROM restaurants) r, (SELECT count(*)::int FROM restaurants WHERE injection_detected) inj, (SELECT count(*)::int FROM dishes) d, (SELECT count(*)::int FROM users) u`))[0];
      console.log(`Seeded ${c.r} restaurants (${c.inj} injections flagged), ${c.d} dishes, ${c.u} demo users`);
      await pool.end();
    })
    .catch((err) => { console.error(err); process.exit(1); });
}
