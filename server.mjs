import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
const DATA = path.join(process.env.PERSIST_DIR || ROOT, 'data');
const UPLOADS = path.join(process.env.PERSIST_DIR || ROOT, 'storage');
const envPath = path.join(ROOT, '.env');
if (fs.existsSync(envPath)) for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) { const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line); if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2'); }
for (const dir of [DATA, UPLOADS]) fs.mkdirSync(dir, { recursive: true });
const db = new DatabaseSync(path.join(DATA, 'validade.sqlite'));
db.exec(`PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, salt TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'employee', permissions TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS products (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL, expiry_date TEXT NOT NULL, quantity INTEGER NOT NULL, image_path TEXT, sector TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS history (id TEXT PRIMARY KEY, product_id TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, details TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS losses (id TEXT PRIMARY KEY, product_id TEXT NOT NULL, product_name TEXT NOT NULL, sector TEXT NOT NULL, quantity INTEGER NOT NULL, expiry_date TEXT NOT NULL, actor TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS notifications (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, priority TEXT NOT NULL, product_id TEXT, message TEXT NOT NULL, data TEXT NOT NULL, read INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS push_subscriptions (endpoint TEXT PRIMARY KEY, subscription TEXT NOT NULL, created_at TEXT NOT NULL);
`);

const SECTORS = ['Mercearia Seca', 'Mercearia Líquida', 'Perfumaria', 'Limpeza', 'Doces e Biscoitos', 'Panificação', 'Frios', 'Confeitaria', 'Frente de Caixa', 'Enlatados e molhos'];
const DEFAULT_SETTINGS = { dailyTime: '07:00', timezone: 'America/Manaus', channels: { inApp: true, push: false, email: false }, emailTo: '' };
const sessions = new Map();
const MIME_EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' };
const isoNow = () => {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Manaus', year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit', hourCycle:'h23', timeZoneName:'longOffset' }).formatToParts(new Date());
  const v = Object.fromEntries(p.map(x => [x.type, x.value])), offset = (v.timeZoneName || 'GMT+00:00').replace('GMT', '');
  return `${v.year}-${v.month}-${v.day}T${v.hour}:${v.minute}:${v.second}${offset}`;
};
const id = () => randomBytes(16).toString('hex');
const getSetting = key => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
const setSetting = (key, value) => db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value);
const getSettings = () => ({ ...DEFAULT_SETTINGS, ...JSON.parse(getSetting('preferences') || '{}') });
function todayManaus() {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Manaus', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const v = Object.fromEntries(p.map(x => [x.type, x.value])); return `${v.year}-${v.month}-${v.day}`;
}
function validDate(date) { if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return false; const [y,m,d] = date.split('-').map(Number), check = new Date(Date.UTC(y,m-1,d)); return check.getUTCFullYear()===y && check.getUTCMonth()===m-1 && check.getUTCDate()===d; }
function dayGap(date, today = todayManaus()) { return Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86400000); }
function statusFor(date) { const d = dayGap(date); return d < 0 ? 'expired' : d <= 7 ? 'critical' : d <= 15 ? 'urgent' : d <= 30 ? 'attention' : 'good'; }
function priorityFor(status) { return ({ expired: 'Vencido', critical: 'Crítico', urgent: 'Urgente', attention: 'Atenção' })[status] || 'Atenção'; }
function statusLabel(status) { return ({ expired: 'Vencido', critical: 'Até 7 dias', urgent: '8 a 15 dias', attention: '16 a 30 dias', good: 'Em dia' })[status]; }
function productView(p) { return { ...p, daysLeft: dayGap(p.expiry_date), status: statusFor(p.expiry_date), image: p.image_path || null }; }
function userView(u) { return { id: u.id, name: u.name, email: u.email, role: u.role, permissions: JSON.parse(u.permissions || '{}') }; }
function send(res, status, data, headers = {}) { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers }); res.end(JSON.stringify(data)); }
async function bodyJson(req) { let s = ''; for await (const chunk of req) { s += chunk; if (s.length > 12_000_000) throw new Error('Requisição muito grande.'); } return s ? JSON.parse(s) : {}; }
function parseCookies(req) { return Object.fromEntries((req.headers.cookie || '').split(';').map(x => x.trim().split('=').map(decodeURIComponent)).filter(x => x.length === 2)); }
function authenticate(req) { const token = parseCookies(req).session, session = token ? sessions.get(token) : null; if (!session) return null; if (session.expires <= Date.now()) { sessions.delete(token); return null; } const record = db.prepare('SELECT * FROM users WHERE id=?').get(session.user.id); if (!record) { sessions.delete(token); return null; } session.user = userView(record); return session.user; }
function createSession(user) { const token = randomBytes(32).toString('hex'); sessions.set(token, { user, expires: Date.now() + 12 * 60 * 60 * 1000 }); return token; }
function requireAuth(req, res, admin = false) { const user = authenticate(req); if (!user) { send(res, 401, { error: 'Entre na sua conta para continuar.' }); return null; } if (admin && user.role !== 'admin') { send(res, 403, { error: 'Apenas administradores podem acessar esta área.' }); return null; } return user; }
function requirePermission(user, res, permission) { if (user.role === 'admin' || JSON.parse(db.prepare('SELECT permissions FROM users WHERE id=?').get(user.id)?.permissions || '{}')[permission]) return true; send(res, 403, { error: 'Seu perfil não tem permissão para esta ação.' }); return false; }
function requireProductInput(input) {
  const name = String(input.name || '').trim(), sector = String(input.sector || '');
  if (!name || name.length > 160) throw new Error('Informe o nome do produto (até 160 caracteres).');
  if (!validDate(input.expiry_date)) throw new Error('Informe uma data de validade válida.');
  if (!Number.isInteger(Number(input.quantity)) || Number(input.quantity) < 1 || Number(input.quantity) > 1000000) throw new Error('A quantidade deve ser um número inteiro maior que zero.');
  if (!SECTORS.includes(sector)) throw new Error('Selecione um setor válido.');
  return { name, sector, expiry_date: input.expiry_date, quantity: Number(input.quantity), notes: String(input.notes || '').trim().slice(0, 2000) };
}
function saveImage(dataUrl) {
  if (!dataUrl) return null;
  const m = /^data:(image\/(?:jpeg|png|webp|gif));base64,([\s\S]+)$/.exec(dataUrl);
  if (!m) throw new Error('A imagem deve ser JPG, PNG, WEBP ou GIF.');
  const bytes = Buffer.from(m[2], 'base64'); if (bytes.length > 5_000_000) throw new Error('A imagem deve ter até 5 MB.');
  const file = `${id()}${MIME_EXT[m[1]]}`; fs.writeFileSync(path.join(UPLOADS, file), bytes); return `/storage/${file}`;
}
function logHistory(productId, actor, action, details) { db.prepare('INSERT INTO history VALUES(?,?,?,?,?,?)').run(id(), productId, actor, action, JSON.stringify(details), isoNow()); }
async function sendPush(payload) {
  const { channels } = getSettings(); if (!channels.push) return;
  const pub = process.env.VAPID_PUBLIC_KEY, priv = process.env.VAPID_PRIVATE_KEY;
  if (!pub || !priv) return;
  const subs = db.prepare('SELECT endpoint,subscription FROM push_subscriptions').all(); if (!subs.length) return;
  try {
    const webpush = await import('web-push');
    webpush.default.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:admin@example.com', pub, priv);
    await Promise.all(subs.map(async s => { try { await webpush.default.sendNotification(JSON.parse(s.subscription), JSON.stringify(payload)); } catch (e) { if (e.statusCode === 404 || e.statusCode === 410) db.prepare('DELETE FROM push_subscriptions WHERE endpoint=?').run(s.endpoint); } }));
  } catch (e) { console.error('Falha no push:', e.message); }
}
async function sendEmail(payload) {
  const settings = getSettings(); if (!settings.channels.email || !process.env.RESEND_API_KEY || !process.env.EMAIL_FROM || !settings.emailTo) return;
  const publicBase = String(process.env.APP_URL || '').replace(/\/$/, '');
  const rows = payload.items.map(x => `<tr><td>${x.image && publicBase ? `<img src="${publicBase}${x.image}" alt="" width="48" height="48" style="object-fit:cover;border-radius:6px;vertical-align:middle;margin-right:8px">` : ''}${escapeHtml(x.name)}</td><td>${escapeHtml(x.sector)}</td><td>${x.quantity}</td><td>${x.expiry_date}</td><td>${x.daysLeft < 0 ? `Vencido há ${-x.daysLeft} dia(s)` : `${x.daysLeft} dia(s)`}</td><td>${x.priority}</td></tr>`).join('');
  const html = `<h2>Resumo diário de validade</h2><p>${payload.items.length} lote(s) precisam de atenção.</p><table border="1" cellpadding="6" cellspacing="0"><thead><tr><th>Produto</th><th>Setor</th><th>Qtd.</th><th>Validade</th><th>Prazo</th><th>Situação</th></tr></thead><tbody>${rows}</tbody></table><p>Supermercado · Controle de validade</p>`;
  try { const resp = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ from: process.env.EMAIL_FROM, to: settings.emailTo, subject: `Controle de validade: ${payload.items.length} lote(s) em atenção`, html }) }); if (!resp.ok) console.error('Falha no e-mail:', await resp.text()); }
  catch (e) { console.error('Falha no e-mail:', e.message); }
}
function escapeHtml(s) { return String(s).replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[c]); }
async function createDailySummary(trigger = 'agendado') {
  const today = todayManaus(), cutoff = new Date(Date.parse(`${today}T00:00:00Z`) + 30 * 86400000).toISOString().slice(0,10), rows = db.prepare('SELECT * FROM products WHERE quantity > 0 AND expiry_date <= ? ORDER BY expiry_date, name').all(cutoff);
  // Filter against the exact 30-day window while keeping all already expired lots.
  const items = rows.map(productView).filter(p => p.daysLeft <= 30).map(p => ({ ...p, priority: priorityFor(p.status), statusLabel: statusLabel(p.status) }));
  if (!items.length) {
    if (getSettings().channels.inApp) db.prepare('INSERT INTO notifications VALUES(?,?,?,?,?,?,0)').run(id(), isoNow(), 'Informativo', null, 'Resumo diário: nenhum lote vencido ou com vencimento nos próximos 30 dias.', JSON.stringify({ items: [], trigger }));
    return { items };
  }
  const summary = { items, trigger, date: today };
  if (getSettings().channels.inApp) {
    const groups = new Map(); for (const item of items) groups.set(item.priority, (groups.get(item.priority) || 0) + 1);
    const message = `${items.length} lote(s) precisam de atenção: ${[...groups].map(([k,v]) => `${v} ${k.toLowerCase()}`).join(', ')}.`;
    db.prepare('INSERT INTO notifications VALUES(?,?,?,?,?,?,0)').run(id(), isoNow(), items.some(x => x.status === 'expired') ? 'Vencido' : items.some(x => x.status === 'critical') ? 'Crítico' : items.some(x => x.status === 'urgent') ? 'Urgente' : 'Atenção', null, message, JSON.stringify(summary));
  }
  await Promise.all([sendPush({ title: `Validades: ${items.length} lote(s)`, body: items.slice(0, 3).map(x => `${x.name}: ${x.daysLeft < 0 ? 'vencido' : `${x.daysLeft} dia(s)`}`).join(' · '), image: items.find(x => x.image)?.image, url: '/?page=alerts' }), sendEmail(summary)]);
  return summary;
}
let lastScheduleCheck = '';
async function scheduleTick() {
  const prefs = getSettings(), today = todayManaus();
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Manaus', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date());
  const last = getSetting('lastRunDate');
  if (p >= (prefs.dailyTime || '07:00') && last !== today && lastScheduleCheck !== today) {
    lastScheduleCheck = today;
    try { await createDailySummary(); setSetting('lastRunDate', today); }
    catch (e) { console.error('Falha ao gerar resumo diário:', e); lastScheduleCheck = ''; }
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`), route = url.pathname;
    if (req.method === 'GET' && route === '/api/bootstrap') return send(res, 200, { setupRequired: !db.prepare('SELECT 1 FROM users LIMIT 1').get(), sectors: SECTORS, today: todayManaus() });
    if (req.method === 'POST' && route === '/api/setup') {
      if (db.prepare('SELECT 1 FROM users LIMIT 1').get()) return send(res, 409, { error: 'A configuração inicial já foi concluída.' });
      const b = await bodyJson(req); const name = String(b.name || '').trim(), email = String(b.email || '').trim().toLowerCase(), password = String(b.password || '');
      if (!name || !/^\S+@\S+\.\S+$/.test(email) || password.length < 10) return send(res, 400, { error: 'Informe nome, e-mail válido e senha com pelo menos 10 caracteres.' });
      const salt = randomBytes(16).toString('hex'), uid = id(); db.prepare('INSERT INTO users VALUES(?,?,?,?,?,?,?,?)').run(uid, name, email, scryptSync(password, salt, 64).toString('hex'), salt, 'admin', '{}', isoNow());
      const sessionUser = userView(db.prepare('SELECT * FROM users WHERE id=?').get(uid)), token = createSession(sessionUser);
      return send(res, 201, { user: sessionUser }, { 'Set-Cookie': `session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${req.headers['x-forwarded-proto']==='https'?'; Secure':''}` });
    }
    if (req.method === 'POST' && route === '/api/login') {
      const b = await bodyJson(req), u = db.prepare('SELECT * FROM users WHERE email=?').get(String(b.email || '').trim().toLowerCase());
      if (!u || !timingSafeEqual(scryptSync(String(b.password || ''), u.salt, 64), Buffer.from(u.password_hash, 'hex'))) return send(res, 401, { error: 'E-mail ou senha incorretos.' });
      const sessionUser = userView(u), token = createSession(sessionUser); return send(res, 200, { user: sessionUser }, { 'Set-Cookie': `session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${req.headers['x-forwarded-proto']==='https'?'; Secure':''}` });
    }
    if (req.method === 'POST' && route === '/api/logout') { const token = parseCookies(req).session; if (token) sessions.delete(token); return send(res, 200, { ok: true }, { 'Set-Cookie': 'session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' }); }
    if (route.startsWith('/api/')) {
      const user = requireAuth(req, res); if (!user) return;
      if (req.method === 'GET' && route === '/api/me') return send(res, 200, { user, settings: getSettings(), sectors: SECTORS, pushAvailable: !!process.env.VAPID_PUBLIC_KEY, lastRunDate: getSetting('lastRunDate') || null });
      if (req.method === 'GET' && route === '/api/products') { if (!requirePermission(user, res, 'view')) return; return send(res, 200, { products: db.prepare('SELECT * FROM products ORDER BY expiry_date, name').all().map(productView) }); }
      if (req.method === 'POST' && route === '/api/products') {
        if (!requirePermission(user, res, 'create')) return;
        const b = await bodyJson(req), v = requireProductInput(b), pid = id(), image = saveImage(b.imageData);
        db.prepare('INSERT INTO products VALUES(?,?,?,?,?,?,?,?,?,?)').run(pid, v.name, todayManaus(), v.expiry_date, v.quantity, image, v.sector, v.notes, user.id, isoNow());
        logHistory(pid, user.name, 'Cadastro', { ...v, image_path: image }); return send(res, 201, { product: productView(db.prepare('SELECT * FROM products WHERE id=?').get(pid)) });
      }
      const productMatch = route.match(/^\/api\/products\/([^/]+)$/);
      if (productMatch && req.method === 'PUT') {
        if (!requirePermission(user, res, 'edit')) return;
        const b = await bodyJson(req), old = db.prepare('SELECT * FROM products WHERE id=?').get(productMatch[1]); if (!old) return send(res, 404, { error: 'Lote não encontrado.' });
        const v = requireProductInput(b); let image = old.image_path; if (b.imageData) image = saveImage(b.imageData); if (b.removeImage) image = null;
        db.prepare('UPDATE products SET name=?,expiry_date=?,quantity=?,image_path=?,sector=?,notes=?,updated_at=? WHERE id=?').run(v.name, v.expiry_date, v.quantity, image, v.sector, v.notes, isoNow(), old.id);
        const changes = Object.fromEntries(Object.keys(v).filter(k => String(old[k]) !== String(v[k])).map(k => [k, { before: old[k], after: v[k] }])); if (old.image_path !== image) changes.image = { before: old.image_path, after: image };
        if (Object.keys(changes).length) logHistory(old.id, user.name, 'Edição', changes);
        return send(res, 200, { product: productView(db.prepare('SELECT * FROM products WHERE id=?').get(old.id)) });
      }
      if (productMatch && req.method === 'DELETE') {
        if (!requirePermission(user, res, 'delete')) return;
        const old = db.prepare('SELECT * FROM products WHERE id=?').get(productMatch[1]); if (!old) return send(res, 404, { error: 'Lote não encontrado.' });
        logHistory(old.id, user.name, 'Exclusão', old); db.prepare('DELETE FROM products WHERE id=?').run(old.id); return send(res, 200, { ok: true });
      }
      const lossMatch = route.match(/^\/api\/products\/([^/]+)\/loss$/);
      if (lossMatch && req.method === 'POST') {
        if (!requirePermission(user, res, 'edit')) return;
        const b = await bodyJson(req), old = db.prepare('SELECT * FROM products WHERE id=?').get(lossMatch[1]), qty = Number(b.quantity);
        if (!old) return send(res, 404, { error: 'Lote não encontrado.' }); if (dayGap(old.expiry_date) >= 0) return send(res, 400, { error: 'Só é possível registrar perda de lotes vencidos.' });
        if (!Number.isInteger(qty) || qty < 1 || qty > old.quantity) return send(res, 400, { error: 'Informe uma quantidade disponível válida.' });
        db.prepare('INSERT INTO losses VALUES(?,?,?,?,?,?,?,?)').run(id(), old.id, old.name, old.sector, qty, old.expiry_date, user.name, isoNow());
        db.prepare('UPDATE products SET quantity=quantity-?,updated_at=? WHERE id=?').run(qty, isoNow(), old.id); logHistory(old.id, user.name, 'Perda registrada', { quantity: qty }); return send(res, 200, { ok: true });
      }
      const historyMatch = route.match(/^\/api\/products\/([^/]+)\/history$/);
      if (historyMatch && req.method === 'GET') { if (!requirePermission(user, res, 'view')) return; return send(res, 200, { history: db.prepare('SELECT * FROM history WHERE product_id=? ORDER BY created_at DESC').all(historyMatch[1]).map(x => ({ ...x, details: JSON.parse(x.details) })) }); }
      if (req.method === 'GET' && route === '/api/notifications') return send(res, 200, { notifications: db.prepare('SELECT * FROM notifications ORDER BY created_at DESC LIMIT 80').all().map(n => ({ ...n, data: JSON.parse(n.data), read: !!n.read })) });
      if (req.method === 'POST' && route === '/api/notifications/read') { db.prepare('UPDATE notifications SET read=1').run(); return send(res, 200, { ok: true }); }
      if (req.method === 'POST' && route === '/api/summary/run') { if (!requireAuth(req, res, true)) return; const data = await createDailySummary('manual'); return send(res, 200, data); }
      if (req.method === 'GET' && route === '/api/settings') { if (!requireAuth(req, res, true)) return; return send(res, 200, { settings: getSettings(), pushAvailable: !!process.env.VAPID_PUBLIC_KEY, emailAvailable: !!(process.env.RESEND_API_KEY && process.env.EMAIL_FROM) }); }
      if (req.method === 'PUT' && route === '/api/settings') {
        if (!requireAuth(req, res, true)) return; const b = await bodyJson(req), time = String(b.dailyTime || '');
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return send(res, 400, { error: 'Informe um horário válido.' });
        const s = { dailyTime: time, timezone: 'America/Manaus', emailTo: String(b.emailTo || '').trim(), channels: { inApp: !!b.channels?.inApp, push: !!b.channels?.push, email: !!b.channels?.email } };
        if (s.channels.email && !/^\S+@\S+\.\S+$/.test(s.emailTo)) return send(res, 400, { error: 'Informe um e-mail de recebimento válido.' });
        setSetting('preferences', JSON.stringify(s)); return send(res, 200, { settings: s });
      }
      if (req.method === 'GET' && route === '/api/push/public-key') return send(res, 200, { publicKey: process.env.VAPID_PUBLIC_KEY || '' });
      if (req.method === 'POST' && route === '/api/push/subscribe') { const b = await bodyJson(req); if (!b.endpoint) return send(res, 400, { error: 'Assinatura push inválida.' }); db.prepare('INSERT INTO push_subscriptions VALUES(?,?,?) ON CONFLICT(endpoint) DO UPDATE SET subscription=excluded.subscription').run(b.endpoint, JSON.stringify(b), isoNow()); return send(res, 201, { ok: true }); }
      if (req.method === 'DELETE' && route === '/api/push/subscribe') { const b = await bodyJson(req); db.prepare('DELETE FROM push_subscriptions WHERE endpoint=?').run(b.endpoint); return send(res, 200, { ok: true }); }
      if (route === '/api/users' && req.method === 'GET') { if (!requireAuth(req, res, true)) return; return send(res, 200, { users: db.prepare('SELECT * FROM users ORDER BY name').all().map(userView) }); }
      if (route === '/api/users' && req.method === 'POST') {
        if (!requireAuth(req, res, true)) return; const b = await bodyJson(req), name = String(b.name || '').trim(), email = String(b.email || '').trim().toLowerCase(), password = String(b.password || '');
        if (!name || !/^\S+@\S+\.\S+$/.test(email) || password.length < 10 || !['admin','employee'].includes(b.role)) return send(res, 400, { error: 'Informe nome, e-mail, senha com pelo menos 10 caracteres e perfil válido.' });
        try { const salt = randomBytes(16).toString('hex'), uid = id(); db.prepare('INSERT INTO users VALUES(?,?,?,?,?,?,?,?)').run(uid, name, email, scryptSync(password, salt, 64).toString('hex'), salt, b.role, JSON.stringify(b.permissions || {}), isoNow()); return send(res, 201, { user: userView(db.prepare('SELECT * FROM users WHERE id=?').get(uid)) }); } catch { return send(res, 409, { error: 'Já existe uma conta com este e-mail.' }); }
      }
      const userMatch = route.match(/^\/api\/users\/([^/]+)$/);
      if (userMatch && req.method === 'PUT') {
        if (!requireAuth(req, res, true)) return; const b = await bodyJson(req), old = db.prepare('SELECT * FROM users WHERE id=?').get(userMatch[1]); if (!old) return send(res, 404, { error: 'Usuário não encontrado.' });
        const name = String(b.name || '').trim(), email = String(b.email || '').trim().toLowerCase(); if (!name || !/^\S+@\S+\.\S+$/.test(email) || !['admin','employee'].includes(b.role)) return send(res, 400, { error: 'Confira o nome, e-mail e perfil.' });
        if (old.id === user.id && b.role !== 'admin') return send(res, 400, { error: 'Não é possível remover o próprio perfil de administrador.' });
        try { if (b.password && String(b.password).length < 10) return send(res, 400, { error: 'A senha deve ter pelo menos 10 caracteres.' }); db.prepare('UPDATE users SET name=?,email=?,role=?,permissions=? WHERE id=?').run(name, email, b.role, JSON.stringify(b.permissions || {}), old.id); if (b.password) { const salt = randomBytes(16).toString('hex'); db.prepare('UPDATE users SET password_hash=?,salt=? WHERE id=?').run(scryptSync(String(b.password), salt, 64).toString('hex'), salt, old.id); } if (old.id === user.id) { const fresh = userView(db.prepare('SELECT * FROM users WHERE id=?').get(old.id)), token = parseCookies(req).session, session = sessions.get(token); if (session) session.user = fresh; } return send(res, 200, { user: userView(db.prepare('SELECT * FROM users WHERE id=?').get(old.id)) }); } catch { return send(res, 409, { error: 'Já existe uma conta com este e-mail.' }); }
      }
      if (userMatch && req.method === 'DELETE') {
        if (!requireAuth(req, res, true)) return; if (userMatch[1] === user.id) return send(res, 400, { error: 'Não é possível excluir a própria conta.' }); const target = db.prepare('SELECT * FROM users WHERE id=?').get(userMatch[1]); if (!target) return send(res, 404, { error: 'Usuário não encontrado.' }); if (target.role === 'admin' && db.prepare("SELECT COUNT(*) AS n FROM users WHERE role='admin'").get().n <= 1) return send(res, 400, { error: 'O sistema precisa manter ao menos um administrador.' }); db.prepare('DELETE FROM users WHERE id=?').run(target.id); return send(res, 200, { ok: true });
      }
      if (req.method === 'GET' && route === '/api/reports/losses') { if (!requirePermission(user, res, 'reports')) return; const from = url.searchParams.get('from') || '0000-01-01', to = url.searchParams.get('to') || '9999-12-31'; return send(res, 200, { losses: db.prepare('SELECT * FROM losses WHERE substr(created_at,1,10) BETWEEN ? AND ? ORDER BY created_at DESC').all(from, to), totals: db.prepare('SELECT sector,SUM(quantity) AS quantity,COUNT(*) AS records FROM losses WHERE substr(created_at,1,10) BETWEEN ? AND ? GROUP BY sector ORDER BY quantity DESC').all(from, to) }); }
      return send(res, 404, { error: 'Endereço não encontrado.' });
    }
    if (route.startsWith('/storage/')) {
      const file = path.basename(route.slice('/storage/'.length)), target = path.join(UPLOADS, file); if (!fs.existsSync(target)) { res.writeHead(404); return res.end(); }
      const ext = path.extname(file); res.writeHead(200, { 'content-type': Object.entries(MIME_EXT).find(([,e])=>e===ext)?.[0] || 'application/octet-stream', 'cache-control': 'private, max-age=86400' }); return fs.createReadStream(target).pipe(res);
    }
    const staticMap = { '/': 'index.html', '/index.html': 'index.html', '/app.js': 'app.js', '/style.css': 'style.css', '/sw.js': 'sw.js', '/manifest.webmanifest': 'manifest.webmanifest', '/icon.svg':'icon.svg' };
    const asset = staticMap[route]; if (!asset) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'content-type': ({ 'index.html':'text/html; charset=utf-8','app.js':'text/javascript; charset=utf-8','style.css':'text/css; charset=utf-8','sw.js':'text/javascript; charset=utf-8','manifest.webmanifest':'application/manifest+json','icon.svg':'image/svg+xml' })[asset], 'cache-control': 'no-cache' }); fs.createReadStream(path.join(PUBLIC, asset)).pipe(res);
  } catch (e) { console.error(e); if (!res.headersSent) send(res, 400, { error: e.message || 'Não foi possível concluir a solicitação.' }); else res.end(); }
});
const port = Number(process.env.PORT || 3000);
server.listen(port, () => { console.log(`Controle de validade disponível em http://localhost:${port}`); scheduleTick(); setInterval(scheduleTick, 30_000); });
