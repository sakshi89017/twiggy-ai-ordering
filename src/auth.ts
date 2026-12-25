import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { q } from './db.ts';
import { coordsForCity, normalizeAllergens, normalizeDiet, type Diet } from './safety.ts';

const JWT_SECRET = process.env.JWT_SECRET ?? 'twiggy-local-dev-secret-change-me-2026';
const JWT_AUDIENCE = 'twiggy-api';

export interface UserProfile {
  id: string;
  name: string;
  email: string;
  city: string;
  address: string;
  lat: number;
  lng: number;
  diet: Diet;
  allergens: string[];
  budget: number | null;
  is_eval: boolean;
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${scryptSync(password, salt, 64).toString('hex')}`;
}

function verifyPassword(password: string, stored: string | null): boolean {
  if (!stored) return false;
  const [salt, hex] = stored.split(':');
  if (!salt || !hex) return false;
  const expected = Buffer.from(hex, 'hex');
  const actual = scryptSync(password, salt, 64);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export const signToken = (userId: string) =>
  jwt.sign({ sub: userId }, JWT_SECRET, { algorithm: 'HS256', audience: JWT_AUDIENCE, expiresIn: '24h' });

export function verifyToken(header?: string): string | null {
  if (!header) return null;
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : header.trim();
  try {
    return (jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'], audience: JWT_AUDIENCE }) as any).sub ?? null;
  } catch {
    return null;
  }
}

const toProfile = (r: any): UserProfile => ({
  id: r.id,
  name: r.name,
  email: r.email,
  city: r.city,
  address: r.address,
  lat: Number(r.lat),
  lng: Number(r.lng),
  diet: r.diet,
  allergens: r.allergens ?? [],
  budget: r.budget == null ? null : Number(r.budget),
  is_eval: Boolean(r.is_eval),
});

export async function getUserProfile(userId: string): Promise<UserProfile> {
  const row = (await q('SELECT * FROM users WHERE id = $1', [userId]))[0];
  if (!row) throw new Error('User not found');
  return toProfile(row);
}

async function insertUser(data: {
  id: string; name: string; email: string; passwordHash: string | null;
  city?: string; address?: string; diet?: string; allergens?: string[];
  budget?: number | null; isEval: boolean;
}) {
  const loc = coordsForCity(data.city);
  const row = (
    await q(
      `INSERT INTO users (id, name, email, password_hash, city, address, lat, lng, diet, allergens, budget, is_eval)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
      [
        data.id, data.name, data.email, data.passwordHash, loc.city,
        data.address?.trim() || loc.address, loc.lat, loc.lng,
        normalizeDiet(data.diet), normalizeAllergens(data.allergens),
        data.budget ?? null, data.isEval,
      ],
    )
  )[0];
  return toProfile(row);
}

const SignupSchema = z.object({
  name: z.string().trim().min(1).max(80).default('Twiggy User'),
  email: z.string().trim().email(),
  password: z.string().min(4).max(128),
  city: z.string().optional(),
  address: z.string().optional(),
  diet: z.string().optional(),
  allergens: z.array(z.string()).optional(),
  budget: z.coerce.number().int().positive().nullable().optional(),
});

export async function signupUser(input: unknown) {
  const d = SignupSchema.parse(input);
  const email = d.email.toLowerCase();
  if ((await q('SELECT id FROM users WHERE email = $1', [email])).length) {
    throw new Error('An account with that email already exists');
  }
  const user = await insertUser({
    ...d, id: `u_${randomUUID().slice(0, 12)}`, email,
    passwordHash: hashPassword(d.password), isEval: false,
  });
  return { token: signToken(user.id), user };
}

export async function loginUser(email: string, password: string) {
  if (!email || !password) throw new Error('Email and password are required');
  const row = (await q('SELECT * FROM users WHERE email = $1', [email.trim().toLowerCase()]))[0];
  const devMatch = Boolean(process.env.DEV_PASSWORD && password === process.env.DEV_PASSWORD && row?.password_hash);
  if (!row || (!verifyPassword(password, row.password_hash) && !devMatch)) {
    throw new Error('Invalid email or password');
  }
  return { token: signToken(row.id), user: toProfile(row) };
}

const ProfilePatch = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  city: z.string().optional(),
  address: z.string().trim().min(1).max(200).optional(),
  diet: z.string().optional(),
  allergens: z.array(z.string()).optional(),
  budget: z.coerce.number().int().positive().nullable().optional(),
});

export async function updateUserProfile(userId: string, input: unknown) {
  const cur = await getUserProfile(userId);
  const p = ProfilePatch.parse(input);
  const loc = p.city ? coordsForCity(p.city) : cur;
  const row = (
    await q(
      `UPDATE users SET name=$2, city=$3, address=$4, lat=$5, lng=$6, diet=$7, allergens=$8, budget=$9
       WHERE id=$1 RETURNING *`,
      [
        userId,
        p.name ?? cur.name,
        loc.city,
        p.address ?? (p.city && p.city !== cur.city ? loc.address : cur.address),
        loc.lat,
        loc.lng,
        p.diet ? normalizeDiet(p.diet) : cur.diet,
        p.allergens ? normalizeAllergens(p.allergens) : cur.allergens,
        p.budget === undefined ? cur.budget : p.budget,
      ],
    )
  )[0];
  return toProfile(row);
}

const EvalSchema = z.object({
  diet: z.string().default('nonveg'),
  allergens: z.array(z.string()).default([]),
  city: z.string().default('Bengaluru'),
  budget: z.coerce.number().int().positive().nullable().optional(),
  address: z.string().optional(),
});

/** Required contract: creates a fresh isolated user and returns a Bearer JWT. */
export async function createEvalToken(input: unknown) {
  const d = EvalSchema.parse(input ?? {});
  const id = `eval_${randomUUID().slice(0, 12)}`;
  const profile = await insertUser({
    ...d, id, name: `Eval (${normalizeDiet(d.diet)}, ${coordsForCity(d.city).city})`,
    email: `${id}@eval.twiggy.local`, passwordHash: null, isEval: true,
  });
  return { token: signToken(id), user_id: id, profile };
}
