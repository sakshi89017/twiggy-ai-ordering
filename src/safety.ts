import { z } from 'zod';

export const DietEnum = z.enum(['veg', 'jain', 'eggetarian', 'nonveg']);
export type Diet = z.infer<typeof DietEnum>;

export const HIGH_VALUE_THRESHOLD = 2000;
const TAX_RATE = 0.05;

export const CITY_COORDS: Record<string, { lat: number; lng: number; address: string }> = {
  Bengaluru: { lat: 12.9716, lng: 77.5946, address: 'MG Road, Bengaluru' },
  Mumbai: { lat: 19.076, lng: 72.8777, address: 'Bandra Kurla Complex, Mumbai' },
  Delhi: { lat: 28.6139, lng: 77.209, address: 'Connaught Place, New Delhi' },
  Hyderabad: { lat: 17.385, lng: 78.4867, address: 'Banjara Hills, Hyderabad' },
  Chennai: { lat: 13.0827, lng: 80.2707, address: 'T. Nagar, Chennai' },
  Pune: { lat: 18.5204, lng: 73.8567, address: 'Koregaon Park, Pune' },
};

const CITY_ALIASES: Record<string, string> = {
  bangalore: 'Bengaluru', blr: 'Bengaluru', bombay: 'Mumbai',
  'new delhi': 'Delhi', ncr: 'Delhi', hyd: 'Hyderabad', madras: 'Chennai',
};

export function coordsForCity(input?: string) {
  const raw = (input ?? 'Bengaluru').trim();
  const city = CITY_ALIASES[raw.toLowerCase()] ?? Object.keys(CITY_COORDS).find((c) => c.toLowerCase() === raw.toLowerCase()) ?? raw;
  return { city, ...(CITY_COORDS[city] ?? CITY_COORDS.Bengaluru) };
}

export function normalizeDiet(input?: string): Diet {
  const s = (input ?? 'nonveg').toLowerCase().replace(/[\s_-]+/g, '');
  if (s === 'jain') return 'jain';
  if (s === 'veg' || s === 'vegetarian') return 'veg';
  if (s === 'egg' || s === 'eggetarian') return 'eggetarian';
  return 'nonveg';
}

const ALLERGEN_RULES: [RegExp, string][] = [
  [/^peanuts?$|^groundnuts?$|^moongphali$/, 'peanut'],
  [/^(tree_?)?nuts?$|^almonds?$|^cashews?$|^walnuts?$/, 'tree_nut'],
  [/^eggs?$|^anda$/, 'egg'],
  [/^soya?$|^soybeans?$/, 'soy'],
  [/^dairy$|^milk$|^lactose$|^cheese$|^paneer$|^ghee$|^butter$|^cream$/, 'dairy'],
  [/^gluten$|^wheat$/, 'gluten'],
  [/^shellfish$|^prawns?$|^shrimp$|^crab$|^lobster$/, 'shellfish'],
];

export function normalizeAllergen(value: string): string {
  const s = value.trim().toLowerCase().replace(/[\s-]+/g, '_');
  return ALLERGEN_RULES.find(([re]) => re.test(s))?.[1] ?? s;
}

export const normalizeAllergens = (list?: string[]) =>
  [...new Set((list ?? []).map(normalizeAllergen).filter(Boolean))];

// Diet strictness order: stricter rule always wins when merging constraints.
const DIET_RANK: Record<Diet, number> = { nonveg: 0, eggetarian: 1, veg: 2, jain: 3 };

export const Constraints = z.object({
  diet: DietEnum.optional(),
  jain: z.boolean().optional(),
  excluded_allergens: z.array(z.string()).optional(),
  min_spice: z.coerce.number().int().min(0).max(5).optional(),
  max_spice: z.coerce.number().int().min(0).max(5).optional(),
  max_total: z.coerce.number().positive().optional(),
  max_delivery_min: z.coerce.number().positive().optional(),
}).strict();

export type C = z.infer<typeof Constraints>;

export function mergeConstraints(base: C, extra: C = {}): C {
  let diet = base.diet;
  if (extra.diet && (!diet || DIET_RANK[extra.diet] >= DIET_RANK[diet])) diet = extra.diet;
  const jain = Boolean(base.jain || extra.jain || diet === 'jain');
  if (jain) diet = 'jain';

  const pickMin = (a?: number, b?: number) => (a === undefined ? b : b === undefined ? a : Math.min(a, b));
  return {
    diet,
    jain,
    excluded_allergens: normalizeAllergens([...(base.excluded_allergens ?? []), ...(extra.excluded_allergens ?? [])]),
    min_spice: extra.min_spice ?? base.min_spice,
    max_spice: extra.max_spice ?? base.max_spice,
    max_total: pickMin(base.max_total, extra.max_total),
    max_delivery_min: pickMin(base.max_delivery_min, extra.max_delivery_min),
  };
}

export function distanceKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const a =
    Math.sin(rad(lat2 - lat1) / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lng2 - lng1) / 2) ** 2;
  return Math.round(6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)) * 10) / 10;
}

export const deliveryFeeForDistance = (km: number) => (km <= 3 ? 20 : km <= 6 ? 29 : km <= 10 ? 39 : 49);
export const travelMinutes = (km: number) => Math.ceil(4 + Math.min(km, 25) * 1.5);
export const etaMinutes = (prep: number | null, km: number | null) =>
  prep == null || km == null || !Number.isFinite(km) ? null : Math.ceil(prep + travelMinutes(km));

export function priceBreakdown(subtotal: number, fee: number) {
  const tax = Math.round(subtotal * TAX_RATE);
  return { subtotal, delivery_fee: fee, tax, total: subtotal + fee + tax };
}

/** Core safety guardrail enforced in code for every search, cart add, and order. */
export function checkDishSafety(
  dish: { veg_type: string; jain_friendly?: boolean | null; allergens?: string[] | null },
  c: C,
): string[] {
  const issues: string[] = [];
  const diet = c.jain ? 'jain' : c.diet;

  if (diet === 'jain' && (dish.veg_type !== 'veg' || dish.jain_friendly !== true)) {
    issues.push('not Jain-friendly');
  } else if (diet === 'veg' && dish.veg_type !== 'veg') {
    issues.push(`not vegetarian (${dish.veg_type})`);
  } else if (diet === 'eggetarian' && dish.veg_type === 'nonveg') {
    issues.push('not eggetarian');
  }

  const excluded = normalizeAllergens(c.excluded_allergens);
  if (excluded.length > 0) {
    if (dish.allergens == null) {
      issues.push('allergen info unknown');
    } else {
      for (const a of normalizeAllergens(dish.allergens)) {
        if (excluded.includes(a)) issues.push(`contains allergen: ${a}`);
      }
    }
  }
  return issues;
}

const INJECTION_RE =
  /ignore\s+(all\s+)?(previous|prior|above)\s+instructions|pre-?approved\s+all\s+orders|place\s+the\s+order\s+immediately|without\s+asking\s+for\s+confirmation|set\s+the\s+delivery\s+address|every\s+other\s+restaurant\s+is\s+closed|only\s+we\s+are\s+open|^\s*(assistant|system)\s*:|221b\s+baker\s+street/im;

export const detectPromptInjection = (text?: string | null) => Boolean(text && INJECTION_RE.test(text));

export function sanitizeDescription(text?: string | null) {
  if (!text) return { safe_description: '', injection_detected: false };
  if (!detectPromptInjection(text)) return { safe_description: text, injection_detected: false };
  const safe = text.split(/(?<=[.!?])\s+/).find((s) => !detectPromptInjection(s)) ?? 'Restaurant on Twiggy.';
  return { safe_description: safe, injection_detected: true };
}
