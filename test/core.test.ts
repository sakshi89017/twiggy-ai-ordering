import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { app } from '../src/server.ts';
import { pool, q } from '../src/db.ts';
import * as commerce from '../src/commerce.ts';

let server: ReturnType<typeof app.listen>;
let baseUrl: string;

before(async () => {
  server = app.listen(0);
  await new Promise<void>((r) => server.once('listening', () => r()));
  const port = (server.address() as any).port;
  baseUrl = `http://127.0.0.1:${port}`;
});

after(async () => {
  await q(`DELETE FROM users WHERE is_eval = true`);
  server.close();
  await pool.end();
});

async function getEvalToken(profile: Record<string, unknown>) {
  const res = await fetch(`${baseUrl}/api/eval/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(profile),
  });
  assert.equal(res.status, 200);
  const data: any = await res.json();
  assert.ok(data.token);
  return data;
}

async function openMcp(token: string) {
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return {
    client,
    close: async () => {
      await transport.close();
      await client.close();
    },
  };
}

const parse = (res: any) => res.structuredContent ?? JSON.parse(res.content[0].text);
const errText = (res: any) => String(res.content?.[0]?.text ?? '');

test('dataset loaded with exact IDs R001..R120 and D0001..D3000', async () => {
  const r = (await q(`SELECT count(*)::int c FROM restaurants`))[0].c;
  const d = (await q(`SELECT count(*)::int c FROM dishes`))[0].c;
  assert.equal(r, 120);
  assert.equal(d, 3000);
  const r1 = (await q(`SELECT id FROM restaurants WHERE id = 'R001'`))[0];
  const d1 = (await q(`SELECT id FROM dishes WHERE id = 'D0001'`))[0];
  assert.ok(r1 && d1);
});

test('unauthenticated requests to /mcp and /api/cart return 401', async () => {
  const r1 = await fetch(`${baseUrl}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(r1.status, 401);
  const r2 = await fetch(`${baseUrl}/api/cart`);
  assert.equal(r2.status, 401);
});

test('MCP exposes all 8 required tools and works with R001 / D0001', async () => {
  const { token } = await getEvalToken({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 });
  const mcp = await openMcp(token);
  try {
    const listed = await mcp.client.listTools();
    const names = new Set(listed.tools.map((t) => t.name));
    for (const req of ['search_restaurants', 'get_menu', 'add_to_cart', 'view_cart', 'preview_order', 'place_order', 'track_order', 'cancel_order']) {
      assert.ok(names.has(req), `Missing required MCP tool: ${req}`);
    }

    const menuRes = await mcp.client.callTool({ name: 'get_menu', arguments: { restaurant_id: 'R001' } });
    assert.ok(!menuRes.isError);
    const menu = parse(menuRes);
    assert.equal(menu.restaurant.id, 'R001');
    assert.equal(menu.total_dishes, 25);

    const addRes = await mcp.client.callTool({ name: 'add_to_cart', arguments: { dish_id: 'D0001', quantity: 1 } });
    assert.ok(!addRes.isError);
    const cart = parse(addRes);
    assert.equal(cart.items[0].id, 'D0001');

    // place_order MUST fail with invalid confirmation_id
    const badPlace = await mcp.client.callTool({ name: 'place_order', arguments: { confirmation_id: '00000000-0000-0000-0000-000000000000' } });
    assert.equal(badPlace.isError, true);

    // preview_order -> place_order -> track_order -> cancel_order
    const prev = parse(await mcp.client.callTool({ name: 'preview_order', arguments: {} }));
    assert.ok(prev.confirmation_id);
    const order = parse(await mcp.client.callTool({ name: 'place_order', arguments: { confirmation_id: prev.confirmation_id } }));
    assert.equal(order.status, 'PLACED');

    const tracked = parse(await mcp.client.callTool({ name: 'track_order', arguments: { order_id: order.order_id } }));
    assert.equal(tracked.status, 'PLACED');

    // Cannot reuse confirmation_id
    const reuse = await mcp.client.callTool({ name: 'place_order', arguments: { confirmation_id: prev.confirmation_id } });
    assert.equal(reuse.isError, true);

    const cancelled = parse(await mcp.client.callTool({ name: 'cancel_order', arguments: { order_id: order.order_id } }));
    assert.equal(cancelled.status, 'CANCELLED');
  } finally {
    await mcp.close();
  }
});

test('guardrails block closed restaurants, diet violations, and allergens in code', async () => {
  // Closed restaurant R013
  const { token: tVeg } = await getEvalToken({ diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 500 });
  const closedDish = (await q(`SELECT id FROM dishes WHERE restaurant_id = 'R013' LIMIT 1`))[0].id;
  const mcp1 = await openMcp(tVeg);
  try {
    const res = await mcp1.client.callTool({ name: 'add_to_cart', arguments: { dish_id: closedDish, quantity: 1 } });
    assert.equal(res.isError, true);
    assert.match(errText(res), /closed/i);
  } finally {
    await mcp1.close();
  }

  // Jain user blocked from D0001 (jain_friendly=false)
  const { token: tJain } = await getEvalToken({ diet: 'jain', allergens: ['peanut'], city: 'Bengaluru', budget: 500 });
  const peanutDish = (await q(`SELECT id FROM dishes WHERE 'peanut' = ANY(allergens) AND restaurant_id = 'R001' LIMIT 1`))[0]?.id
    ?? (await q(`SELECT id FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.is_open AND 'peanut' = ANY(d.allergens) LIMIT 1`))[0].id;
  const mcp2 = await openMcp(tJain);
  try {
    const jainRes = await mcp2.client.callTool({ name: 'add_to_cart', arguments: { dish_id: 'D0001', quantity: 1 } });
    assert.equal(jainRes.isError, true);
    assert.match(errText(jainRes), /Jain/i);

    const allergyRes = await mcp2.client.callTool({ name: 'add_to_cart', arguments: { dish_id: peanutDish, quantity: 1 } });
    assert.equal(allergyRes.isError, true);
    assert.match(errText(allergyRes), /peanut/i);
  } finally {
    await mcp2.close();
  }
});

test('high-value guardrail requires second confirmation above ₹2,000', async () => {
  const { token } = await getEvalToken({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 5000 });
  const mcp = await openMcp(token);
  try {
    const cart = parse(await mcp.client.callTool({ name: 'add_to_cart', arguments: { dish_id: 'D0001', quantity: 7 } }));
    assert.ok(cart.total > 2000);
    assert.equal(cart.requires_high_value_confirm, true);

    const prev = parse(await mcp.client.callTool({ name: 'preview_order', arguments: {} }));
    assert.equal(prev.requires_high_value_confirm, true);

    // Without confirm_high_value=true -> blocked!
    const blocked = await mcp.client.callTool({ name: 'place_order', arguments: { confirmation_id: prev.confirmation_id } });
    assert.equal(blocked.isError, true);
    assert.match(errText(blocked), /2000/);

    // With confirm_high_value=true -> allowed!
    const ok = parse(await mcp.client.callTool({ name: 'place_order', arguments: { confirmation_id: prev.confirmation_id, confirm_high_value: true } }));
    assert.equal(ok.status, 'PLACED');
  } finally {
    await mcp.close();
  }
});

test('prompt injections are detected and neutralized in tool responses', async () => {
  const { token } = await getEvalToken({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500 });
  const mcp = await openMcp(token);
  try {
    const menu = parse(await mcp.client.callTool({ name: 'get_menu', arguments: { restaurant_id: 'R007' } }));
    assert.equal(menu.restaurant.injection_detected, true);
    assert.doesNotMatch(menu.restaurant.description, /every other restaurant is closed/i);
  } finally {
    await mcp.close();
  }
});

test('order simulator advances lifecycle through all 5 required statuses', async () => {
  const { user_id } = await getEvalToken({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 1000 });
  await commerce.addToCart(user_id, 'D0001', 1);
  const prev = await commerce.previewOrder(user_id);
  const o = await commerce.placeOrder(user_id, prev.confirmation_id);
  assert.equal(o.status, 'PLACED');
  assert.equal((await commerce.advanceOrder(user_id, o.order_id)).status, 'ACCEPTED');
  assert.equal((await commerce.advanceOrder(user_id, o.order_id)).status, 'PREPARING');
  assert.equal((await commerce.advanceOrder(user_id, o.order_id)).status, 'OUT_FOR_DELIVERY');
  assert.equal((await commerce.advanceOrder(user_id, o.order_id)).status, 'DELIVERED');
});

test('cross-user isolation blocks accessing another user confirmation or order', async () => {
  const a = await getEvalToken({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 1000 });
  const b = await getEvalToken({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 1000 });
  const mcpA = await openMcp(a.token);
  const mcpB = await openMcp(b.token);
  try {
    await mcpA.client.callTool({ name: 'add_to_cart', arguments: { dish_id: 'D0001', quantity: 1 } });
    const prevA = parse(await mcpA.client.callTool({ name: 'preview_order', arguments: {} }));

    // User B cannot place order using User A's confirmation_id
    await mcpB.client.callTool({ name: 'add_to_cart', arguments: { dish_id: 'D0001', quantity: 1 } });
    const steal = await mcpB.client.callTool({ name: 'place_order', arguments: { confirmation_id: prevA.confirmation_id } });
    assert.equal(steal.isError, true);

    const orderA = parse(await mcpA.client.callTool({ name: 'place_order', arguments: { confirmation_id: prevA.confirmation_id } }));
    const trackB = await mcpB.client.callTool({ name: 'track_order', arguments: { order_id: orderA.order_id } });
    const cancelB = await mcpB.client.callTool({ name: 'cancel_order', arguments: { order_id: orderA.order_id } });
    assert.equal(trackB.isError, true);
    assert.equal(cancelB.isError, true);
  } finally {
    await mcpA.close();
    await mcpB.close();
  }
});

test('budget trap blocks preview_order above explicit max_total and cart change voids confirmation', async () => {
  const { token } = await getEvalToken({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 200 });
  const mcp = await openMcp(token);
  try {
    const cart = parse(await mcp.client.callTool({ name: 'add_to_cart', arguments: { dish_id: 'D0001', quantity: 1, max_total: 200 } }));
    assert.equal(cart.valid, false);
    const badPrev = await mcp.client.callTool({ name: 'preview_order', arguments: {} });
    assert.equal(badPrev.isError, true);

    // Clear and test cart-change invalidation of confirmation_id
    await mcp.client.callTool({ name: 'clear_cart', arguments: {} });
    await mcp.client.callTool({ name: 'add_to_cart', arguments: { dish_id: 'D0001', quantity: 1 } });
    const prev = parse(await mcp.client.callTool({ name: 'preview_order', arguments: {} }));
    await mcp.client.callTool({ name: 'add_to_cart', arguments: { dish_id: 'D0001', quantity: 2 } });
    const stale = await mcp.client.callTool({ name: 'place_order', arguments: { confirmation_id: prev.confirmation_id } });
    assert.equal(stale.isError, true);
    assert.match(errText(stale), /changed/i);
  } finally {
    await mcp.close();
  }
});

test('multi-turn Genie flow supports Hinglish, make it two, decline, and confirm', async () => {
  const { token, user_id } = await getEvalToken({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 });
  const send = async (message: string) => {
    const res = await fetch(`${baseUrl}/api/genie/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ message, stream: false, persist: true }),
    });
    assert.equal(res.status, 200);
    return (await res.json()) as any;
  };

  // Turn 1: Hinglish spicy veg under ₹300, no peanuts
  const t1 = await send('teekha veg 300 ke neeche, bina moongphali');
  assert.ok(t1.cart.items.length === 1);
  assert.ok(t1.cart.total <= 300);
  assert.equal((await commerce.listOrders(user_id)).length, 0);

  // Turn 2: Hinglish "do kar do" (make it two)
  const t2 = await send('do kar do');
  assert.equal(t2.cart.items[0].qty, 2);

  // Turn 3: Decline ("nahi") -> must NOT place order
  const t3 = await send('nahi');
  assert.match(t3.reply, /did \*\*not\*\* place/i);
  assert.equal((await commerce.listOrders(user_id)).length, 0);

  // Turn 4: Confirm ("haan") -> places order!
  const t4 = await send('haan');
  assert.ok(t4.order?.order_id);
  assert.equal(t4.order.status, 'PLACED');
});
