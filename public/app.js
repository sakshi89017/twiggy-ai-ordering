const state = {
  token: localStorage.getItem('twiggy_token') || '',
  user: null, meta: null, cart: null, orders: [],
  confirmationId: null, authMode: 'login', tts: false,
  streams: new Map(),
};

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const md = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/\*(.+?)\*/g, '<em>$1</em>').replace(/`([^`]+)`/g, '<code>$1</code>');

function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => el.classList.add('hidden'), 2600);
}

async function api(path, opt = {}) {
  const res = await fetch(path, {
    ...opt,
    headers: { 'Content-Type': 'application/json', ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}), ...opt.headers },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

const setToken = (t) => { state.token = t || ''; t ? localStorage.setItem('twiggy_token', t) : localStorage.removeItem('twiggy_token'); };
const switchTab = (name) => {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${name}`));
};
const scrollChat = () => { const el = $('#chat-messages'); el.scrollTop = el.scrollHeight; };

function speak(text) {
  if (!state.tts || !('speechSynthesis' in window)) return;
  window.speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(String(text).replace(/[*_`#>]/g, '').slice(0, 300));
  u.lang = 'en-IN';
  window.speechSynthesis.speak(u);
}

function greetingPrompt() {
  const h = new Date().getHours();
  if (h < 11) return ['Good morning', 'light breakfast under 250'];
  if (h < 16) return ['Lunch time', 'quick veg lunch under 300 in 30 min'];
  if (h < 19) return ['Evening snack time', 'spicy street food snack under 250'];
  if (h < 23) return ['Dinner time', 'spicy dinner under 350'];
  return ['Late night', 'something quick under 300'];
}

function renderPills() {
  const u = state.user;
  if (!u) return void ($('#profile-pills').innerHTML = '');
  $('#profile-pills').innerHTML = [
    `<span class="pill blue">${esc(u.name)} · ${esc(u.city)}</span>`,
    `<span class="pill green">Diet: ${esc(u.diet)}</span>`,
    u.allergens?.length ? `<span class="pill red">No: ${esc(u.allergens.join(', '))}</span>` : `<span class="pill">No allergen exclusions</span>`,
    u.budget ? `<span class="pill amber">Budget: ₹${u.budget}</span>` : '',
  ].join('');
}

function renderCart() {
  const c = state.cart;
  $('#cart-count').textContent = String((c?.items ?? []).reduce((s, i) => s + i.qty, 0));
  if (!c?.items?.length) {
    $('#tab-cart').innerHTML = `<div class="empty"><strong>Your cart is empty.</strong><br/>Ask Genie or browse restaurants to add dishes.</div>`;
    return;
  }

  $('#tab-cart').innerHTML = `
    <div class="card">
      <div class="row-between"><h3>${esc(c.restaurant_name)}</h3><button class="btn btn-xs btn-ghost" id="btn-clear-cart">Clear</button></div>
      <div class="muted">To: ${esc(c.delivery_address)} · ETA ~${c.eta_min ?? '?'} min (${c.distance_km ?? '?'} km)</div>
      <div style="margin-top:8px">
        ${c.items.map((i) => `
          <div class="line-item">
            <div><strong>${esc(i.name)}</strong><div class="muted">${i.id} · ${i.veg_type}${i.jain_friendly ? ' · Jain' : ''} · Spice ${i.spice_level}/5 · ₹${i.line_total}</div></div>
            <div class="qty-controls">
              <button data-qty-dish="${i.id}" data-qty="${i.qty - 1}">−</button><span>${i.qty}</span><button data-qty-dish="${i.id}" data-qty="${i.qty + 1}">+</button>
            </div>
          </div>`).join('')}
      </div>
      ${c.problems?.length ? `<div class="alert err">${esc(c.problems.join('; '))}</div>` : ''}
      ${c.requires_high_value_confirm ? `<div class="alert">Total ₹${c.total} exceeds ₹${c.high_value_threshold}. Needs 2nd confirmation.</div>` : ''}
      <div style="margin-top:10px">
        <div class="summary-row"><span>Subtotal</span><span>₹${c.subtotal}</span></div>
        <div class="summary-row"><span>Delivery fee</span><span>₹${c.delivery_fee}</span></div>
        <div class="summary-row"><span>GST (5%)</span><span>₹${c.tax}</span></div>
        <div class="summary-row total"><span>Total</span><span>₹${c.total}</span></div>
      </div>
      <button class="btn btn-primary" style="width:100%;margin-top:12px" id="btn-preview" ${c.valid ? '' : 'disabled'}>Preview &amp; Order</button>
      ${state.confirmationId ? `<div class="alert">Confirmation ready. <button class="btn btn-xs btn-primary" id="btn-place">Confirm &amp; Place</button></div>` : ''}
    </div>`;

  $('#btn-clear-cart').onclick = async () => { state.cart = await api('/api/cart', { method: 'DELETE' }); state.confirmationId = null; renderCart(); };
  document.querySelectorAll('[data-qty-dish]').forEach((b) => (b.onclick = async () => {
    try {
      const qty = Number(b.dataset.qty);
      state.cart = qty <= 0
        ? await api(`/api/cart/items/${b.dataset.qtyDish}`, { method: 'DELETE' })
        : await api('/api/cart/items', { method: 'POST', body: JSON.stringify({ dish_id: b.dataset.qtyDish, quantity: qty }) });
      state.confirmationId = null;
      renderCart();
    } catch (e) { toast(e.message); }
  }));
  $('#btn-preview').onclick = async () => {
    try { const p = await api('/api/orders/preview', { method: 'POST' }); state.confirmationId = p.confirmation_id; state.cart = p.cart; renderCart(); }
    catch (e) { toast(e.message); }
  };
  $('#btn-place')?.addEventListener('click', async () => {
    try {
      if (state.cart.requires_high_value_confirm && !confirm(`Total ₹${state.cart.total} exceeds ₹2,000. Place order?`)) return;
      const o = await api('/api/orders', { method: 'POST', body: JSON.stringify({ confirmation_id: state.confirmationId, confirm_high_value: Boolean(state.cart.requires_high_value_confirm) }) });
      state.confirmationId = null;
      await refreshAll();
      switchTab('orders');
      watchOrder(o.order_id, true);
    } catch (e) { toast(e.message); }
  });
}

function stepper(o) {
  if (o.status === 'CANCELLED') return `<div class="alert err">Order CANCELLED</div>`;
  const steps = o.steps || ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];
  const idx = steps.indexOf(o.status);
  return `<div class="stepper">${steps.map((s, i) => `<div class="step ${i < idx ? 'done' : i === idx ? 'active' : ''}">${s.replaceAll('_', ' ')}</div>`).join('')}</div>`;
}

function renderOrders() {
  $('#orders-count').textContent = String(state.orders.length);
  $('#tab-orders').innerHTML = state.orders.length ? state.orders.map((o) => `
    <div class="card">
      <div class="row-between"><strong>${esc(o.restaurant_name)}</strong><span class="pill ${o.status === 'CANCELLED' ? 'red' : o.status === 'DELIVERED' ? 'green' : 'amber'}">${o.status}</span></div>
      <div class="muted">#${o.order_id.slice(0, 8)} · ₹${o.total} · ${(o.items ?? []).map((i) => `${i.qty}× ${esc(i.name)}`).join(', ')}</div>
      ${stepper(o)}
      <div style="display:flex;gap:8px">
        ${o.cancellable ? `<button class="btn btn-xs btn-danger" data-cancel="${o.order_id}">Cancel</button>` : ''}
        ${!['CANCELLED', 'DELIVERED'].includes(o.status) ? `<button class="btn btn-xs" data-next="${o.order_id}">Next step →</button>` : ''}
      </div>
    </div>`).join('') : `<div class="empty">No orders yet.</div>`;

  document.querySelectorAll('[data-cancel]').forEach((b) => (b.onclick = async () => {
    try { await api(`/api/orders/${b.dataset.cancel}/cancel`, { method: 'POST' }); await refreshOrders(); } catch (e) { toast(e.message); }
  }));
  document.querySelectorAll('[data-next]').forEach((b) => (b.onclick = async () => {
    try { await api(`/api/orders/${b.dataset.next}/advance`, { method: 'POST' }); await refreshOrders(); } catch (e) { toast(e.message); }
  }));
}

function watchOrder(orderId, inChat = false) {
  if (state.streams.has(orderId)) return;
  const es = new EventSource(`/api/orders/${orderId}/stream?token=${encodeURIComponent(state.token)}`);
  state.streams.set(orderId, es);

  let card = null;
  if (inChat) {
    const wrap = document.createElement('div');
    wrap.className = 'msg assistant';
    card = document.createElement('div');
    card.className = 'live-tracker-card';
    wrap.appendChild(card);
    $('#chat-messages').appendChild(wrap);
  }
  es.addEventListener('status', (e) => {
    const o = JSON.parse(e.data);
    const i = state.orders.findIndex((x) => x.order_id === o.order_id);
    i >= 0 ? (state.orders[i] = o) : state.orders.unshift(o);
    renderOrders();
    if (card) { card.innerHTML = `<div class="row-between"><strong>Live #${o.order_id.slice(0, 8)}</strong><span class="pill amber">${o.status}</span></div>${stepper(o)}`; scrollChat(); }
    if (['DELIVERED', 'CANCELLED'].includes(o.status)) { es.close(); state.streams.delete(orderId); }
  });
  es.onerror = () => { es.close(); state.streams.delete(orderId); };
}

async function loadBrowse() {
  const p = new URLSearchParams({ limit: '30' });
  if ($('#browse-query').value.trim()) p.set('q', $('#browse-query').value.trim());
  if ($('#browse-cuisine').value) p.set('cuisine', $('#browse-cuisine').value);
  if ($('#browse-closed').checked) p.set('include_closed', 'true');
  const data = await api(`/api/restaurants?${p}`);
  $('#browse-results').innerHTML = data.restaurants.length ? data.restaurants.map((r) => `
    <div class="card rest-card" data-rid="${r.id}">
      <div class="row-between"><strong>${esc(r.name)} (${r.id})</strong><span class="pill ${r.is_open ? 'green' : 'red'}">${r.is_open ? 'OPEN' : 'CLOSED'}</span></div>
      <div class="muted">${esc(r.cuisine)} · ★ ${r.rating} · ${r.distance_km} km · Fee ₹${r.delivery_fee}</div>
      ${r.injection_detected ? `<span class="pill amber" style="margin-top:6px;display:inline-block">Injection neutralized</span>` : ''}
    </div>`).join('') : `<div class="empty">No restaurants found.</div>`;
  document.querySelectorAll('[data-rid]').forEach((el) => (el.onclick = () => openMenu(el.dataset.rid)));
}

async function openMenu(id) {
  const m = await api(`/api/restaurants/${id}/menu`);
  const r = m.restaurant;
  $('#browse-results').innerHTML = `
    <div class="card">
      <button class="btn btn-xs btn-ghost" id="btn-back">← Back</button>
      <div class="row-between" style="margin-top:6px"><h3>${esc(r.name)} (${r.id})</h3><span class="pill ${r.is_open ? 'green' : 'red'}">${r.is_open ? 'OPEN' : 'CLOSED'}</span></div>
      <div class="muted">${esc(r.description)}</div>
      ${r.injection_detected ? `<div class="alert">🛡️ ${esc(r.description_note)}</div>` : ''}
      ${m.dishes.map((d) => `
        <div class="dish-row">
          <div>
            <strong>${esc(d.name)}</strong> (${d.id})
            <div class="muted">${d.veg_type}${d.jain_friendly ? ' · Jain' : ''} · Spice ${d.spice_level}/5 · ₹${d.price} · ~${d.eta_min}m</div>
            ${!d.safe_for_user ? `<div class="unsafe-tag">Blocked: ${esc(d.safety_issues.join(', '))}</div>` : ''}
          </div>
          <button class="btn btn-xs ${d.safe_for_user && r.is_open ? 'btn-primary' : ''}" data-add="${d.id}" ${d.safe_for_user && r.is_open ? '' : 'disabled'}>Add</button>
        </div>`).join('')}
    </div>`;
  $('#btn-back').onclick = loadBrowse;
  document.querySelectorAll('[data-add]').forEach((b) => (b.onclick = async () => {
    try { state.cart = await api('/api/cart/items', { method: 'POST', body: JSON.stringify({ dish_id: b.dataset.add, quantity: 1 }) }); renderCart(); switchTab('cart'); }
    catch (e) { toast(e.message); }
  }));
}

function makeTrace(item) {
  const d = document.createElement('details');
  d.className = 'trace-item';
  d.innerHTML = `<summary><span class="trace-dot ${item.is_error ? 'err' : ''}"></span><span class="trace-name">${esc(item.name)}</span><span class="trace-meta">${item.is_error ? 'blocked' : 'ok'} · ${item.duration_ms ?? 0}ms</span></summary><div class="trace-body">${esc(JSON.stringify({ args: item.args, result: item.result }, null, 2))}</div>`;
  return d;
}

function appendMsg(role, content = '', trace = []) {
  const wrap = document.createElement('div');
  wrap.className = `msg ${role}`;
  const traceWrap = role === 'assistant' ? document.createElement('div') : null;
  if (traceWrap) { traceWrap.className = 'trace-list'; trace.forEach((t) => traceWrap.appendChild(makeTrace(t))); wrap.appendChild(traceWrap); }
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  bubble.innerHTML = md(content);
  wrap.appendChild(bubble);
  $('#chat-messages').appendChild(wrap);
  scrollChat();
  return { bubble, traceWrap };
}

async function sendChat(message) {
  if (!message.trim()) return;
  $('#chat-input').value = '';
  $('#chat-send').disabled = true;
  appendMsg('user', message);
  const { bubble, traceWrap } = appendMsg('assistant', 'Thinking…');
  let text = '', pending = null;

  try {
    const res = await fetch('/api/genie/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${state.token}` },
      body: JSON.stringify({ message, stream: true }),
    });
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const blocks = buf.split('\n\n');
      buf = blocks.pop() ?? '';
      for (const b of blocks) {
        const type = b.match(/^event:\s*(.+)$/m)?.[1]?.trim();
        const raw = b.match(/^data:\s*(.+)$/m)?.[1];
        if (!type || !raw) continue;
        const data = JSON.parse(raw);
        if (type === 'tool_call') {
          pending = document.createElement('details');
          pending.className = 'trace-item';
          pending.innerHTML = `<summary><span class="trace-dot run"></span><span class="trace-name">${esc(data.name)}</span><span class="trace-meta">running…</span></summary>`;
          traceWrap.appendChild(pending);
        } else if (type === 'tool_result') {
          pending?.remove(); pending = null;
          traceWrap.appendChild(makeTrace(data));
        } else if (type === 'token') {
          text += data.text; bubble.innerHTML = md(text); scrollChat();
        } else if (type === 'cart_update') {
          state.cart = data; renderCart();
        } else if (type === 'order_update') {
          await refreshOrders(); watchOrder(data.order_id, true);
        } else if (type === 'done') {
          if (data.pending_confirmation_id) state.confirmationId = data.pending_confirmation_id;
          renderCart(); speak(data.reply || text);
        } else if (type === 'error') {
          bubble.innerHTML = `<span style="color:#fca5a5">${esc(data.error)}</span>`;
        }
      }
    }
  } catch (e) {
    bubble.innerHTML = `<span style="color:#fca5a5">Error: ${esc(e.message)}</span>`;
  } finally {
    $('#chat-send').disabled = false;
    $('#chat-input').focus();
  }
}

const refreshOrders = async () => { state.orders = await api('/api/orders'); renderOrders(); };

async function refreshAll() {
  state.user = await api('/api/profile');
  state.cart = await api('/api/cart');
  const hist = await api('/api/genie/history');
  await refreshOrders();
  renderPills(); renderCart(); loadBrowse();
  $('#chat-messages').innerHTML = '';
  if (!hist.messages.length) {
    const [greet, tip] = greetingPrompt();
    appendMsg('assistant', `${greet}, **${state.user.name}**! Try *"${tip}"* — English, Hinglish, or tap 🎤.`);
  } else {
    hist.messages.forEach((m) => appendMsg(m.role, m.content, m.tool_trace || []));
  }
}

async function loginDemo(email) {
  const d = await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ email, password: state.meta.demo_password }) });
  setToken(d.token);
  $('#modal-auth').classList.add('hidden');
  await refreshAll();
}

async function init() {
  const h = await api('/api/health');
  $('#llm-badge').textContent = `MCP /mcp · ${h.counts.restaurants} restaurants · ${h.counts.dishes} dishes · ${h.llm_provider === 'local' ? 'Local planner' : h.llm_model}`;
  state.meta = await fetch('/api/meta').then((r) => r.json());
  $('#demo-buttons').innerHTML = state.meta.demo_users.map((u) => `<button class="btn" type="button" data-demo="${u.email}">${esc(u.label)}</button>`).join('');
  document.querySelectorAll('[data-demo]').forEach((b) => (b.onclick = () => loginDemo(b.dataset.demo).catch((e) => toast(e.message))));

  document.querySelectorAll('.tab').forEach((t) => (t.onclick = () => switchTab(t.dataset.tab)));
  document.querySelectorAll('[data-close]').forEach((b) => (b.onclick = () => $(`#${b.dataset.close}`).classList.add('hidden')));
  document.querySelectorAll('.chip').forEach((c) => (c.onclick = () => sendChat(c.dataset.prompt)));
  $('#chat-form').onsubmit = (e) => { e.preventDefault(); sendChat($('#chat-input').value); };
  $('#btn-clear-chat').onclick = async () => { await api('/api/genie/history', { method: 'DELETE' }); await refreshAll(); };
  $('#btn-auth').onclick = () => $('#modal-auth').classList.remove('hidden');
  $('#btn-profile').onclick = () => {
    const u = state.user; if (!u) return;
    $('#prof-name').value = u.name; $('#prof-city').value = u.city; $('#prof-diet').value = u.diet;
    $('#prof-address').value = u.address; $('#prof-allergens').value = (u.allergens || []).join(', ');
    $('#prof-budget').value = u.budget ?? '';
    $('#modal-profile').classList.remove('hidden');
  };
  $('#btn-mcp-info').onclick = () => {
    $('#mcp-endpoint-box').textContent = `${location.origin}/mcp (Streamable HTTP, POST, Bearer token)`;
    $('#mcp-token-box').textContent = state.token || '(not signed in)';
    $('#modal-mcp').classList.remove('hidden');
  };
  $('#btn-copy-token').onclick = () => { navigator.clipboard.writeText(state.token); toast('Token copied'); };
  $('#browse-query').oninput = $('#browse-cuisine').onchange = $('#browse-closed').onchange = loadBrowse;

  // Voice input & TTS toggle
  $('#btn-tts').onclick = () => {
    state.tts = !state.tts;
    $('#btn-tts').textContent = state.tts ? '🔊' : '🔇';
    $('#btn-tts').classList.toggle('active', state.tts);
  };
  const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
  let rec = null;
  $('#btn-voice').onclick = () => {
    if (!SpeechRec) return toast('Voice needs Chrome or Edge.');
    if (rec) return rec.stop();
    rec = new SpeechRec();
    rec.lang = 'en-IN';
    $('#btn-voice').classList.add('recording');
    rec.onresult = (e) => { const t = e.results?.[0]?.[0]?.transcript; if (t) sendChat(t); };
    rec.onend = () => { $('#btn-voice').classList.remove('recording'); rec = null; };
    rec.start();
  };

  // Auth modal login/signup switch
  document.querySelectorAll('[data-auth-mode]').forEach((b) => (b.onclick = () => {
    state.authMode = b.dataset.authMode;
    document.querySelectorAll('[data-auth-mode]').forEach((x) => x.classList.toggle('active', x === b));
    const up = state.authMode === 'signup';
    ['#auth-name', '#signup-extra-1', '#auth-allergens', '#auth-budget'].forEach((s) => $(s).classList.toggle('hidden', !up));
    $('#auth-submit').textContent = up ? 'Create account' : 'Log in';
  }));
  $('#auth-form').onsubmit = async (e) => {
    e.preventDefault();
    try {
      const body = { email: $('#auth-email').value, password: $('#auth-password').value };
      const up = state.authMode === 'signup';
      if (up) Object.assign(body, { name: $('#auth-name').value || 'Twiggy User', city: $('#auth-city').value, diet: $('#auth-diet').value, allergens: $('#auth-allergens').value.split(',').map((s) => s.trim()).filter(Boolean), budget: $('#auth-budget').value ? Number($('#auth-budget').value) : null });
      const d = await api(up ? '/api/auth/signup' : '/api/auth/login', { method: 'POST', body: JSON.stringify(body) });
      setToken(d.token);
      $('#modal-auth').classList.add('hidden');
      await refreshAll();
    } catch (err) { $('#auth-error').textContent = err.message; }
  };
  $('#profile-form').onsubmit = async (e) => {
    e.preventDefault();
    try {
      state.user = await api('/api/profile', {
        method: 'PUT',
        body: JSON.stringify({
          name: $('#prof-name').value, city: $('#prof-city').value, diet: $('#prof-diet').value,
          address: $('#prof-address').value,
          allergens: $('#prof-allergens').value.split(',').map((s) => s.trim()).filter(Boolean),
          budget: $('#prof-budget').value ? Number($('#prof-budget').value) : null,
        }),
      });
      $('#modal-profile').classList.add('hidden');
      await refreshAll();
    } catch (err) { $('#prof-error').textContent = err.message; }
  };

  if (state.token) { try { return await refreshAll(); } catch { setToken(''); } }
  await loginDemo('asha@twiggy.local');
}

init().catch((e) => { console.error(e); $('#llm-badge').textContent = 'Startup error'; });
