import type { Request, Response } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { verifyToken } from './auth.ts';
import * as commerce from './commerce.ts';

function wrapTool<TArgs>(fn: (args: TArgs) => Promise<Record<string, unknown>>) {
  return async (args: TArgs) => {
    try {
      const data = await fn(args);
      return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }], structuredContent: data };
    } catch (err) {
      return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }) }] };
    }
  };
}

const pickCart = (c: any) => ({
  restaurant_id: c.restaurant_id ?? null, restaurant_name: c.restaurant_name ?? null,
  restaurant_open: c.restaurant_open ?? null, delivery_address: c.delivery_address ?? '',
  distance_km: c.distance_km ?? null, eta_min: c.eta_min ?? null,
  subtotal: Number(c.subtotal ?? 0), delivery_fee: Number(c.delivery_fee ?? 0),
  tax: Number(c.tax ?? 0), total: Number(c.total ?? 0),
  items: (c.items ?? []) as Record<string, unknown>[],
  requires_high_value_confirm: Boolean(c.requires_high_value_confirm),
  high_value_threshold: Number(c.high_value_threshold ?? 2000),
  over_user_budget: Boolean(c.over_user_budget), user_budget: c.user_budget ?? null,
  valid: Boolean(c.valid), problems: (c.problems ?? []) as string[],
});

const cartSchema = {
  restaurant_id: z.string().nullable(), restaurant_name: z.string().nullable(),
  restaurant_open: z.boolean().nullable(), delivery_address: z.string(),
  distance_km: z.number().nullable(), eta_min: z.number().nullable(),
  subtotal: z.number(), delivery_fee: z.number(), tax: z.number(), total: z.number(),
  items: z.array(z.record(z.unknown())),
  requires_high_value_confirm: z.boolean(), high_value_threshold: z.number(),
  over_user_budget: z.boolean(), user_budget: z.number().nullable(),
  valid: z.boolean(), problems: z.array(z.string()),
};

export function createTwiggyMcpServer(userId: string) {
  const server = new McpServer({ name: 'twiggy-mcp', version: '1.0.0' });

  // --- 8 Required Tools ---
  server.registerTool('search_restaurants', {
    title: 'Search Restaurants',
    description: 'Search restaurants by city, cuisine, keyword, rating, or price band.',
    inputSchema: {
      city: z.string().optional(), cuisine: z.string().optional(), query: z.string().optional(),
      min_rating: z.number().min(0).max(5).optional(), max_price_band: z.number().int().min(1).max(4).optional(),
      veg_only: z.boolean().optional(), include_closed: z.boolean().optional(),
      limit: z.number().int().min(1).max(50).optional(),
    },
    outputSchema: { city: z.string(), count: z.number(), restaurants: z.array(z.record(z.unknown())), data_notice: z.string() },
  }, wrapTool((args) => commerce.searchRestaurants(userId, args)));

  server.registerTool('get_menu', {
    title: 'Get Restaurant Menu',
    description: 'Get menu for a restaurant ID (e.g. R001) annotated with user safety checks.',
    inputSchema: {
      restaurant_id: z.string(), safe_only: z.boolean().optional(), query: z.string().optional(),
      max_price: z.number().positive().optional(),
      min_spice: z.number().int().min(0).max(5).optional(), max_spice: z.number().int().min(0).max(5).optional(),
    },
    outputSchema: {
      restaurant: z.record(z.unknown()), user_diet: z.string(), user_allergens: z.array(z.string()),
      total_dishes: z.number(), blocked_for_user_count: z.number(),
      dishes: z.array(z.record(z.unknown())), data_notice: z.string(),
    },
  }, wrapTool(({ restaurant_id, ...opt }) => commerce.getMenu(userId, restaurant_id, opt)));

  server.registerTool('add_to_cart', {
    title: 'Add Dish to Cart',
    description: 'Add/update a dish in cart. Enforces diet, allergen, and open-restaurant rules in code.',
    inputSchema: {
      dish_id: z.string(), quantity: z.number().int().min(1).max(50).default(1),
      max_total: z.number().positive().optional(), max_delivery_min: z.number().positive().optional(),
      min_spice: z.number().int().min(0).max(5).optional(), exclude_allergens: z.array(z.string()).optional(),
    },
    outputSchema: cartSchema,
  }, wrapTool(async ({ dish_id, quantity, max_total, max_delivery_min, min_spice, exclude_allergens }) => {
    const extra = {
      ...(max_total !== undefined && { max_total }),
      ...(max_delivery_min !== undefined && { max_delivery_min }),
      ...(min_spice !== undefined && { min_spice }),
      ...(exclude_allergens !== undefined && { excluded_allergens: exclude_allergens }),
    };
    return pickCart(await commerce.addToCart(userId, dish_id, quantity, extra));
  }));

  server.registerTool('view_cart', {
    title: 'View Cart',
    description: 'Return itemized cart with fee, 5% GST, ETA, and safety/budget validation.',
    inputSchema: {},
    outputSchema: cartSchema,
  }, wrapTool(async () => pickCart(await commerce.viewCart(userId))));

  server.registerTool('preview_order', {
    title: 'Preview Order',
    description: 'Validate cart and issue a 5-min confirmation_id required by place_order.',
    inputSchema: {},
    outputSchema: {
      confirmation_id: z.string(), expires_at: z.string(),
      requires_high_value_confirm: z.boolean(), message: z.string(), cart: z.record(z.unknown()),
    },
  }, wrapTool(async () => (await commerce.previewOrder(userId)) as unknown as Record<string, unknown>));

  server.registerTool('place_order', {
    title: 'Place Order',
    description: 'Place an order using a valid confirmation_id from preview_order. Orders > ₹2,000 require confirm_high_value=true.',
    inputSchema: { confirmation_id: z.string().uuid(), confirm_high_value: z.boolean().optional() },
    outputSchema: {
      id: z.string(), order_id: z.string(), restaurant_id: z.string(), restaurant_name: z.string(),
      delivery_address: z.string(), status: z.string(), total: z.number(), subtotal: z.number(),
      delivery_fee: z.number(), tax: z.number(), eta_min: z.number().nullable(),
      cancellable: z.boolean(), placed_at: z.string(), items: z.array(z.record(z.unknown())),
    },
  }, wrapTool(async ({ confirmation_id, confirm_high_value }) => {
    const o: any = await commerce.placeOrder(userId, confirmation_id, Boolean(confirm_high_value));
    return {
      id: o.id, order_id: o.order_id, restaurant_id: o.restaurant_id, restaurant_name: o.restaurant_name,
      delivery_address: o.delivery_address, status: o.status, total: o.total, subtotal: o.subtotal,
      delivery_fee: o.delivery_fee, tax: o.tax, eta_min: o.eta_min,
      cancellable: o.cancellable, placed_at: o.placed_at, items: o.items ?? [],
    };
  }));

  server.registerTool('track_order', {
    title: 'Track Order',
    description: 'Get live status for an order belonging to the authenticated user.',
    inputSchema: { order_id: z.string().uuid() },
    outputSchema: {
      id: z.string(), order_id: z.string(), status: z.string(), step_index: z.number(),
      steps: z.array(z.string()), cancellable: z.boolean(), restaurant_id: z.string(),
      restaurant_name: z.string(), delivery_address: z.string(), total: z.number(),
      eta_min: z.number().nullable(), placed_at: z.string(), cancelled_at: z.string().nullable(),
      items: z.array(z.record(z.unknown())),
    },
  }, wrapTool(async ({ order_id }) => {
    const o: any = await commerce.trackOrder(userId, order_id);
    return {
      id: o.id, order_id: o.order_id, status: o.status, step_index: o.step_index,
      steps: [...o.steps], cancellable: o.cancellable, restaurant_id: o.restaurant_id,
      restaurant_name: o.restaurant_name, delivery_address: o.delivery_address, total: o.total,
      eta_min: o.eta_min, placed_at: o.placed_at, cancelled_at: o.cancelled_at, items: o.items ?? [],
    };
  }));

  server.registerTool('cancel_order', {
    title: 'Cancel Order',
    description: 'Cancel an order if it is still in PLACED or ACCEPTED status.',
    inputSchema: { order_id: z.string().uuid() },
    outputSchema: { id: z.string(), order_id: z.string(), status: z.string(), cancellable: z.boolean(), cancelled_at: z.string().nullable() },
  }, wrapTool(async ({ order_id }) => {
    const o: any = await commerce.cancelOrder(userId, order_id);
    return { id: o.id, order_id: o.order_id, status: o.status, cancellable: o.cancellable, cancelled_at: o.cancelled_at };
  }));

  // --- Helper Tools (used by Genie over the same /mcp endpoint) ---
  server.registerTool('search_dishes', {
    title: 'Search Dishes',
    description: 'Search safe dishes across open restaurants in the user city.',
    inputSchema: {
      city: z.string().optional(), cuisine: z.string().optional(), query: z.string().optional(),
      restaurant_id: z.string().optional(), min_spice: z.number().int().min(0).max(5).optional(),
      max_spice: z.number().int().min(0).max(5).optional(), max_total: z.number().positive().optional(),
      max_eta_min: z.number().positive().optional(), min_rating: z.number().min(0).max(5).optional(),
      exclude_allergens: z.array(z.string()).optional(), safe_only: z.boolean().optional(),
      limit: z.number().int().min(1).max(50).optional(),
    },
  }, wrapTool((args) => commerce.searchDishes(userId, args)));

  server.registerTool('remove_from_cart', {
    title: 'Remove Dish from Cart',
    description: 'Remove a dish from cart.',
    inputSchema: { dish_id: z.string() },
  }, wrapTool(async ({ dish_id }) => pickCart(await commerce.removeFromCart(userId, dish_id))));

  server.registerTool('clear_cart', {
    title: 'Clear Cart',
    description: 'Empty the cart.',
    inputSchema: {},
  }, wrapTool(async () => pickCart(await commerce.clearCart(userId))));

  server.registerTool('get_order_history', {
    title: 'Get Order History',
    description: 'Return past orders and favorite dish ("your usual").',
    inputSchema: {},
  }, wrapTool(async () => (await commerce.getOrderHistorySummary(userId)) as unknown as Record<string, unknown>));

  return server;
}

export async function handleMcpRequest(req: Request, res: Response) {
  const userId = verifyToken(req.headers.authorization);
  if (!userId) {
    res.setHeader('WWW-Authenticate', 'Bearer realm="twiggy-mcp"');
    res.status(401).json({ jsonrpc: '2.0', error: { code: -32001, message: 'Missing or invalid Bearer token.' }, id: null });
    return;
  }
  if (req.method !== 'POST') {
    res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Use POST /mcp (stateless Streamable HTTP).' }, id: null });
    return;
  }

  const server = createTwiggyMcpServer(userId);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { transport.close().catch(() => {}); server.close().catch(() => {}); });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: err instanceof Error ? err.message : 'MCP error' }, id: null });
    }
  }
}
