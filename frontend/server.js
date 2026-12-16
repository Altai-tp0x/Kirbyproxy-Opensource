const express      = require('express');
const sqlite3pkg   = require('sqlite3').verbose();
const bcrypt       = require('bcryptjs');
const jwt          = require('jsonwebtoken');
const cookieParser = require('cookie-parser');
const https        = require('https');
const fs           = require('fs');
const path         = require('path');
const crypto       = require('crypto');
const { execSync } = require('child_process');
const nodemailer   = require('nodemailer');

// ─── Gateway locations ────────────────────────────────────────────────────────
const LOCATIONS = {
  fr: { label: 'France — Paris', suffix: 'fr', ip: process.env.SERVER_IP || '', flag: '🇫🇷' },
};

const PROXY_REGIONS = ['France', 'Germany', 'Italy', 'Spain', 'UK', 'USA', 'Canada', 'Poland', 'Australia'];
const PORT_MIN = 10000;
const PORT_MAX = 60000;
const BASE_DOMAIN = process.env.CF_BASE_DOMAIN || 'example.com';

const CONFIG = {
  port:        parseInt(process.env.PORT || '3000', 10),
  jwtSecret:   process.env.JWT_SECRET    || crypto.randomBytes(32).toString('hex'),
  dbPath:      process.env.DB_PATH       || path.join(__dirname, 'panel.db'),
  adminSecret: process.env.ADMIN_SECRET  || '',
  cloudflare: {
    apiToken:   process.env.CF_API_TOKEN || '',
    zoneId:     process.env.CF_ZONE_ID   || '',
    baseDomain: BASE_DOMAIN,
  },
  // Cloudflare Turnstile keys
  cfTurnstileSiteKey: process.env.CF_TURNSTILE_SITE_KEY || '',
  cfTurnstileSecret:  process.env.CF_TURNSTILE_SECRET || '',
  smtp: {
    host:     process.env.SMTP_HOST || '',
    port:     parseInt(process.env.SMTP_PORT || '587', 10),
    secure:   process.env.SMTP_SECURE === 'true', // true = 465, false = STARTTLS
    user:     process.env.SMTP_USER || '',
    pass:     process.env.SMTP_PASS || '',
    from:     process.env.SMTP_FROM || `OpenSource Proxy <no-reply@${BASE_DOMAIN}>`,
  },
};

const COOKIE_SECURE    = process.env.COOKIE_SECURE !== 'false';
const COOKIE_DOMAIN    = process.env.COOKIE_DOMAIN !== undefined
  ? process.env.COOKIE_DOMAIN
  : '.' + CONFIG.cloudflare.baseDomain;
const SESSION_COOKIE_OPTS = {
  httpOnly: true,
  secure:   COOKIE_SECURE,
  sameSite: COOKIE_SECURE ? 'none' : 'lax',
  maxAge:   7 * 86400 * 1000,
  ...(COOKIE_DOMAIN ? { domain: COOKIE_DOMAIN } : {}),
};

const ADMIN_USERNAMES = (process.env.ADMIN_USERNAMES || '')
  .split(',').map(s => s.trim()).filter(Boolean);
const INTERNAL_TOKEN = process.env.INTERNAL_TOKEN || '';
const WEBHOOK_PANEL  = process.env.DISCORD_WEBHOOK_URL || '';

function isAdminUsername(username) {
  return ADMIN_USERNAMES.includes(username);
}

// ─── Mailer ───────────────────────────────────────────────────────────────────
const mailer = CONFIG.smtp.host
  ? nodemailer.createTransport({
      host:   CONFIG.smtp.host,
      port:   CONFIG.smtp.port,
      secure: CONFIG.smtp.secure,
      ...(CONFIG.smtp.user || CONFIG.smtp.pass
        ? { auth: { user: CONFIG.smtp.user, pass: CONFIG.smtp.pass } }
        : {}),
      tls: { rejectUnauthorized: process.env.SMTP_TLS_REJECT_UNAUTHORIZED !== 'false' },
    })
  : null;

async function sendMail(to, subject, html) {
  if (!mailer) {
    console.log(`[Mail] SMTP not configured — skipped "${subject}" → ${to}`);
    return;
  }
  try {
    await mailer.sendMail({ from: CONFIG.smtp.from, to, subject, html });
    console.log(`[Mail] Sent "${subject}" → ${to}`);
  } catch (err) {
    console.error(`[Mail] Failed to send to ${to}:`, err.message);
  }
}

function mailTemplate(title, body) {
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"></head><body style="margin:0;padding:0;background:#0a0a0f;font-family:Inter,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:40px 20px;">
<table width="480" style="background:#0f0f1a;border:1px solid #252535;border-radius:10px;overflow:hidden;">
<tr><td style="padding:32px 36px;border-bottom:1px solid #1e1e2e;">
  <span style="font-family:'Courier New',monospace;font-size:16px;color:#a78bfa;font-weight:600;"><span style="color:#a78bfa;">OpenSource</span>Proxy</span>
</td></tr>
<tr><td style="padding:32px 36px;">
  <h2 style="color:#fff;font-size:18px;margin:0 0 16px;">${title}</h2>
  ${body}
</td></tr>
<tr><td style="padding:20px 36px;border-top:1px solid #1e1e2e;">
  <p style="color:#6b6b8a;font-size:11px;margin:0;">© 2026 OpenSource Proxy — Minecraft only &nbsp;|&nbsp; no-reply@${BASE_DOMAIN}</p>
</td></tr>
</table></td></tr></table></body></html>`;
}

// ─── Database ─────────────────────────────────────────────────────────────────
const db = new sqlite3pkg.Database(CONFIG.dbPath);
const dbRun = (sql, params = []) => new Promise((res, rej) =>
  db.run(sql, params, function(err) { err ? rej(err) : res(this); }));
const dbGet = (sql, params = []) => new Promise((res, rej) =>
  db.get(sql, params, (err, row) => err ? rej(err) : res(row)));
const dbAll = (sql, params = []) => new Promise((res, rej) =>
  db.all(sql, params, (err, rows) => err ? rej(err) : res(rows)));

db.serialize(() => {
  db.run(`CREATE TABLE IF NOT EXISTS license_keys (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    key        TEXT    NOT NULL UNIQUE,
    duration   INTEGER NOT NULL,
    label      TEXT,
    plan       TEXT    NOT NULL DEFAULT 'both',
    created_at TEXT    NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT,
    used_at    TEXT,
    used_by    INTEGER
  )`);
  // Migrate existing rows — ignore error if column already exists
  db.run(`ALTER TABLE license_keys ADD COLUMN plan TEXT NOT NULL DEFAULT 'both'`, () => {});
  db.run(`CREATE TABLE IF NOT EXISTS users (
    id                   INTEGER PRIMARY KEY AUTOINCREMENT,
    username             TEXT    UNIQUE NOT NULL,
    email                TEXT,
    password             TEXT    NOT NULL,
    role                 TEXT    NOT NULL DEFAULT 'customer',
    plan_type            TEXT    NOT NULL DEFAULT 'both',
    subscription_expires TEXT,
    created_at           INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
  )`);
  // Migrate existing users — ignore error if column already exists
  db.run(`ALTER TABLE users ADD COLUMN plan_type TEXT NOT NULL DEFAULT 'both'`, () => {});
  db.run(`CREATE TABLE IF NOT EXISTS routes (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id        INTEGER NOT NULL,
    subdomain      TEXT    UNIQUE NOT NULL,
    hostname       TEXT    NOT NULL,
    cf_id          TEXT,
    plan           TEXT    NOT NULL DEFAULT 'residential',
    proxy_region   TEXT    NOT NULL DEFAULT 'France',
    location       TEXT    NOT NULL DEFAULT 'fr',
    server_address TEXT    NOT NULL DEFAULT '',
    port           INTEGER NOT NULL DEFAULT 10000,
    experimental   INTEGER NOT NULL DEFAULT 0,
    created_at     INTEGER NOT NULL DEFAULT (strftime('%s', 'now')),
    FOREIGN KEY (user_id) REFERENCES users(id)
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS used_ports (
    port     INTEGER PRIMARY KEY,
    route_id INTEGER
  )`);
  // Trusted IPs per user for new-IP email verification
  db.run(`CREATE TABLE IF NOT EXISTS trusted_ips (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL,
    ip         TEXT    NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now')),
    UNIQUE(user_id, ip)
  )`);
  // Pending IP verification tokens
  db.run(`CREATE TABLE IF NOT EXISTS ip_verify_tokens (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    token      TEXT    UNIQUE NOT NULL,
    user_id    INTEGER NOT NULL,
    ip         TEXT    NOT NULL,
    code       TEXT    NOT NULL,
    expires_at INTEGER NOT NULL,
    used       INTEGER NOT NULL DEFAULT 0
  )`);
  // Password reset tokens
  db.run(`CREATE TABLE IF NOT EXISTS password_reset_tokens (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    token      TEXT    UNIQUE NOT NULL,
    user_id    INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used       INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
  )`);
  // Login logs for admin panel
  db.run(`CREATE TABLE IF NOT EXISTS login_logs (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    username   TEXT    NOT NULL,
    ip         TEXT,
    role       TEXT,
    success    INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
  )`);
});

// ─── Helpers ──────────────────────────────────────────────────────────────────
async function allocatePort() {
  for (let i = 0; i < 100; i++) {
    const port = Math.floor(Math.random() * (PORT_MAX - PORT_MIN + 1)) + PORT_MIN;
    if (!await dbGet('SELECT port FROM used_ports WHERE port = ?', [port])) return port;
  }
  throw new Error('Could not allocate a free port');
}

function ufwAllow(port) {
  try { execSync(`ufw allow ${port}/tcp`, { stdio: 'pipe' }); console.log(`[UFW] Allowed port ${port}/tcp`); }
  catch (err) { console.error(`[UFW] Failed to allow port ${port}: ${err.message}`); }
}
function ufwDelete(port) {
  try { execSync(`ufw delete allow ${port}/tcp`, { stdio: 'pipe' }); console.log(`[UFW] Removed port ${port}/tcp`); }
  catch (err) { console.error(`[UFW] Failed to remove port ${port}: ${err.message}`); }
}

function cfRequest(method, cfPath, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req  = https.request({
      hostname: 'api.cloudflare.com',
      path:     `/client/v4${cfPath}`,
      method,
      headers: {
        'Authorization': `Bearer ${CONFIG.cloudflare.apiToken}`,
        'Content-Type':  'application/json',
        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
      },
    }, (res) => {
      let raw = '';
      res.on('data', c => raw += c);
      res.on('end', () => { try { resolve(JSON.parse(raw)); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function randomSubdomain(len = 16) {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  return Array.from({ length: len }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
}

async function createDnsRecord(subdomain, locationKey) {
  const loc  = LOCATIONS[locationKey];
  if (!loc) throw new Error('Unknown location: ' + locationKey);
  if (!loc.ip) throw new Error('SERVER_IP is not configured');
  const name = subdomain + '-' + loc.suffix + '.' + CONFIG.cloudflare.baseDomain;
  const res  = await cfRequest('POST', '/zones/' + CONFIG.cloudflare.zoneId + '/dns_records', {
    type: 'A', name, content: loc.ip, ttl: 1, proxied: false,
  });
  if (!res.success) throw new Error((res.errors && res.errors[0] && res.errors[0].message) || 'Cloudflare error');
  return { cfId: res.result.id, hostname: name };
}

async function deleteDnsRecord(cfId) {
  try { await cfRequest('DELETE', '/zones/' + CONFIG.cloudflare.zoneId + '/dns_records/' + cfId); } catch (_) {}
}

// ─── Cloudflare Turnstile verification ───────────────────────────────────────
async function verifyTurnstile(token, ip) {
  if (!CONFIG.cfTurnstileSecret) return true; // skip if not configured
  try {
    const body = new URLSearchParams({
      secret:   CONFIG.cfTurnstileSecret,
      response: token,
      remoteip: ip || '',
    });
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body,
    });
    const data = await res.json();
    return !!data.success;
  } catch { return false; }
}

// ─── IP verify helpers ────────────────────────────────────────────────────────
async function isIpTrusted(userId, ip) {
  const row = await dbGet('SELECT id FROM trusted_ips WHERE user_id = ? AND ip = ?', [userId, ip]);
  return !!row;
}

async function createIpVerifyToken(userId, ip) {
  const token = crypto.randomBytes(32).toString('hex');
  const code  = String(Math.floor(100000 + Math.random() * 900000));
  const exp   = Math.floor(Date.now() / 1000) + 600; // 10 min
  await dbRun('DELETE FROM ip_verify_tokens WHERE user_id = ? AND ip = ?', [userId, ip]);
  await dbRun(
    'INSERT INTO ip_verify_tokens (token, user_id, ip, code, expires_at) VALUES (?, ?, ?, ?, ?)',
    [token, userId, ip, code, exp]
  );
  return { token, code };
}

// ─── IPInfo.io ─────────────────────────────────────────────────────────────────
const IPINFO_TOKEN = process.env.IPINFO_TOKEN || '';

/**
 * Fetch geo/ASN info for an IP from ipinfo.io lite API.
 * Returns an object with: ip, city, region, country, org (ASN + ISP), hostname.
 * Falls back gracefully if the token is not set or the request fails.
 */
async function getIpInfo(ip) {
  if (!ip || ip === 'unknown' || ip === '::1' || ip === '127.0.0.1') {
    return null;
  }
  // Strip IPv6-mapped IPv4 prefix (::ffff:1.2.3.4)
  const cleanIp = ip.replace(/^::ffff:/, '');
  try {
    const url = IPINFO_TOKEN
      ? `https://ipinfo.io/${cleanIp}?token=${IPINFO_TOKEN}`
      : `https://ipinfo.io/${cleanIp}/json`;
    const res  = await fetch(url, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return null;
    const data = await res.json();
    if (data.bogon || data.error) return null;
    return {
      ip:       data.ip       || cleanIp,
      city:     data.city     || '',
      region:   data.region   || '',
      country:  data.country  || '',
      org:      data.org      || '',      // e.g. "AS12345 Orange S.A."
      hostname: data.hostname || '',
      loc:      data.loc      || '',      // "lat,lon"
      timezone: data.timezone || '',
    };
  } catch (_) {
    return null;
  }
}

/**
 * Format ipinfo data into a compact one-liner for Discord / logs.
 * Example: "Paris, Île-de-France, FR • AS12345 Orange S.A. • 48.8566,2.3522"
 */
function formatIpInfo(info) {
  if (!info) return null;
  const parts = [];
  if (info.city || info.region || info.country) {
    parts.push([info.city, info.region, info.country].filter(Boolean).join(', '));
  }
  if (info.org)      parts.push(info.org);
  if (info.timezone) parts.push(info.timezone);
  return parts.join(' • ') || null;
}

/**
 * Build Discord embed fields for an IP, augmented with ipinfo data.
 * Returns an array of field objects ready to spread into embed fields.
 */
async function ipFields(ip) {
  const info   = await getIpInfo(ip);
  const fields = [{ name: 'IP', value: ip || 'unknown', inline: true }];
  if (info) {
    const geo = [info.city, info.region, info.country].filter(Boolean).join(', ');
    if (geo)      fields.push({ name: 'Location', value: geo,      inline: true });
    if (info.org) fields.push({ name: 'ISP / ASN', value: info.org, inline: true });
    if (info.timezone) fields.push({ name: 'Timezone', value: info.timezone, inline: true });
  }
  return fields;
}

/**
 * Build an HTML table row for email templates showing IP + geo info.
 */
function ipInfoEmailBlock(ip, info) {
  const geo = info
    ? [info.city, info.region, info.country].filter(Boolean).join(', ')
    : '';
  const isp = info ? info.org : '';
  const tz  = info ? info.timezone : '';

  return `
    <table style="width:100%;background:#13131f;border:1px solid #252535;border-radius:8px;margin:0 0 20px;" cellpadding="0" cellspacing="0">
      <tr><td style="padding:14px 18px;border-bottom:1px solid #1e1e2e;">
        <span style="color:#6b6b8a;font-size:11px;font-family:'Courier New',monospace;text-transform:uppercase;letter-spacing:0.08em;">IP Address</span><br>
        <span style="color:#fff;font-family:'Courier New',monospace;font-size:13px;">${ip}</span>
      </td></tr>
      ${geo ? `<tr><td style="padding:14px 18px;border-bottom:1px solid #1e1e2e;">
        <span style="color:#6b6b8a;font-size:11px;font-family:'Courier New',monospace;text-transform:uppercase;letter-spacing:0.08em;">Location</span><br>
        <span style="color:#e2e2f0;font-family:'Courier New',monospace;font-size:13px;">${geo}</span>
      </td></tr>` : ''}
      ${isp ? `<tr><td style="padding:14px 18px;${tz ? 'border-bottom:1px solid #1e1e2e;' : ''}">
        <span style="color:#6b6b8a;font-size:11px;font-family:'Courier New',monospace;text-transform:uppercase;letter-spacing:0.08em;">ISP / ASN</span><br>
        <span style="color:#e2e2f0;font-family:'Courier New',monospace;font-size:13px;">${isp}</span>
      </td></tr>` : ''}
      ${tz ? `<tr><td style="padding:14px 18px;">
        <span style="color:#6b6b8a;font-size:11px;font-family:'Courier New',monospace;text-transform:uppercase;letter-spacing:0.08em;">Timezone</span><br>
        <span style="color:#e2e2f0;font-family:'Courier New',monospace;font-size:13px;">${tz}</span>
      </td></tr>` : ''}
    </table>`;
}

// ─── Discord webhook ──────────────────────────────────────────────────────────
async function sendWebhook(url, embed) {
  if (!url) return;
  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ embeds: [embed] }),
    });
  } catch (_) {}
}

function webhookPanel(title, description, color, fields) {
  return sendWebhook(WEBHOOK_PANEL, {
    title, description, color: color || 0x5865f2, fields: fields || [],
    timestamp: new Date().toISOString(),
    footer: { text: 'OpenSource Proxy Panel' },
  });
}

// ─── Express ──────────────────────────────────────────────────────────────────
const app = express();
app.set('trust proxy', true);
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());

const ALLOWED_ORIGINS = new Set([
  `https://${CONFIG.cloudflare.baseDomain}`,
  `https://auth.${CONFIG.cloudflare.baseDomain}`,
  ...(process.env.CORS_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean),
  'http://localhost:3000',
]);

app.use((req, res, next) => {
  const origin  = req.headers.origin;
  const allowed = ALLOWED_ORIGINS;
  if (allowed.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.get('/',          (req, res) => res.sendFile(path.join(__dirname, 'public', 'landing.html')));
const authTemplate = fs.readFileSync(path.join(__dirname, 'public', 'auth.html'), 'utf8');
const renderAuthPage = () => authTemplate.replace(
  '__TURNSTILE_SITE_KEY__',
  JSON.stringify(CONFIG.cfTurnstileSiteKey)
);
for (const authPath of ['/auth', '/auth/', '/auth.html']) {
  app.get(authPath, (req, res) => res.type('html').send(renderAuthPage()));
}
app.get('/dashboard', (req, res) => res.sendFile(path.join(__dirname, 'public', 'dashboard.html')));
app.get('/admin',     (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.get('/admin/',    (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.get('/changelog', (req, res) => res.sendFile(path.join(__dirname, 'public', 'changelog.html')));
app.get('/tos',       (req, res) => res.sendFile(path.join(__dirname, 'public', 'tos.html')));
app.use(express.static(path.join(__dirname, 'public')));

function requireAdmin(req, res, next) {
  requireAuth(req, res, async () => {
    const user = await dbGet('SELECT role FROM users WHERE id = ?', [req.user.id]);
    if (!user || user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
    next();
  });
}

function requireAuth(req, res, next) {
  const token = (req.cookies && req.cookies.token) ||
    (req.headers.authorization && req.headers.authorization.replace('Bearer ', ''));
  if (!token) return res.status(401).json({ error: 'Unauthorized' });
  try { req.user = jwt.verify(token, CONFIG.jwtSecret); next(); }
  catch { res.status(401).json({ error: 'Invalid token' }); }
}

// ─── Auth: Login ──────────────────────────────────────────────────────────────
app.post('/api/login', async (req, res) => {
  const { username, password, cfToken } = req.body;
  if (!username || !password) return res.status(400).json({ error: 'Missing fields' });

  // Turnstile check
  const cfOk = await verifyTurnstile(cfToken, req.ip);
  if (!cfOk) return res.status(400).json({ error: 'CAPTCHA verification failed. Please try again.' });

  const identifier = username.trim();
  const user = await dbGet(
    'SELECT * FROM users WHERE username = ? OR email = ?',
    [identifier, identifier.toLowerCase()]
  );
  if (!user || !(await bcrypt.compare(password, user.password))) {
    const failIpF = await ipFields(req.ip || 'unknown');
    webhookPanel('Failed Login', '**' + username + '** tried to login', 0xff0000, failIpF);
    await dbRun('INSERT INTO login_logs (username, ip, role, success) VALUES (?, ?, ?, 0)',
      [username, req.ip || null, null]);
    return res.status(401).json({ error: 'Invalid credentials' });
  }

  const clientIp = req.ip || 'unknown';
  const trusted  = await isIpTrusted(user.id, clientIp);

  if (!trusted && user.email) {
    // New IP — send verification code
    const { token, code } = await createIpVerifyToken(user.id, clientIp);
    const ipInfo = await getIpInfo(clientIp);

    const emailBody = `
      <p style="color:#e2e2f0;font-size:14px;line-height:1.7;margin:0 0 20px;">
        A login attempt from a new IP address was detected on your OpenSource Proxy account.
      </p>
      ${ipInfoEmailBlock(clientIp, ipInfo)}
      <p style="color:#e2e2f0;font-size:14px;margin:0 0 12px;">Your verification code is:</p>
      <div style="background:#13131f;border:1px solid #6c63ff;border-radius:8px;padding:20px;text-align:center;margin:0 0 20px;">
        <span style="font-family:'Courier New',monospace;font-size:32px;font-weight:700;color:#a78bfa;letter-spacing:0.3em;">${code}</span>
      </div>
      <p style="color:#6b6b8a;font-size:12px;margin:0;">This code expires in 10 minutes. If this wasn't you, ignore this email — your account is safe.</p>
    `;

    await sendMail(user.email, '🔐 New IP login — OpenSource Proxy verification code', mailTemplate('Verify your login', emailBody));

    const newIpFields = await ipFields(clientIp);
    webhookPanel('New IP Login Attempt', '**' + username + '** logging in from new IP — code sent', 0xffe138, [
      ...newIpFields,
      { name: 'Email', value: user.email, inline: true },
    ]);

    return res.json({
      ok: true,
      newIp: true,
      verifyToken: token,
      emailHint: user.email.replace(/^(.)(.*)(@.*)$/, (_, a, b, c) => a + '*'.repeat(b.length) + c),
    });
  }

  // Trusted IP — issue session cookie directly
  if (!trusted) {
    // No email set — trust this IP automatically
    await dbRun('INSERT OR IGNORE INTO trusted_ips (user_id, ip) VALUES (?, ?)', [user.id, clientIp]);
  }

  webhookPanel('Login', '**' + username + '** logged in', 0x39d353,
    await ipFields(clientIp));

  await dbRun('INSERT INTO login_logs (username, ip, role, success) VALUES (?, ?, ?, 1)',
    [username, clientIp, user.role]);

  const token = jwt.sign({ id: user.id, username: user.username }, CONFIG.jwtSecret, { expiresIn: '7d' });
  res.cookie('token', token, SESSION_COOKIE_OPTS);
  res.json({ ok: true });
});

// ─── Auth: Verify IP code ─────────────────────────────────────────────────────
app.post('/api/verify-ip', async (req, res) => {
  const { token, code } = req.body;
  if (!token || !code) return res.status(400).json({ error: 'Missing fields' });

  const row = await dbGet('SELECT * FROM ip_verify_tokens WHERE token = ?', [token]);
  if (!row)           return res.status(400).json({ error: 'Invalid or expired token.' });
  if (row.used)       return res.status(400).json({ error: 'Token already used.' });
  if (row.expires_at < Math.floor(Date.now() / 1000))
                      return res.status(400).json({ error: 'Code expired. Please sign in again.' });
  if (row.code !== String(code).trim())
                      return res.status(400).json({ error: 'Wrong code. Check your email.' });

  await dbRun('UPDATE ip_verify_tokens SET used = 1 WHERE token = ?', [token]);
  await dbRun('INSERT OR IGNORE INTO trusted_ips (user_id, ip) VALUES (?, ?)', [row.user_id, row.ip]);

  const user = await dbGet('SELECT id, username FROM users WHERE id = ?', [row.user_id]);
  if (!user) return res.status(500).json({ error: 'User not found.' });

  webhookPanel('IP Verified', '**' + user.username + '** verified new IP', 0x39d353,
    await ipFields(row.ip));

  const jwtToken = jwt.sign({ id: user.id, username: user.username }, CONFIG.jwtSecret, { expiresIn: '7d' });
  res.cookie('token', jwtToken, SESSION_COOKIE_OPTS);
  res.json({ ok: true });
});

// ─── Auth: Resend IP verify code ──────────────────────────────────────────────
app.post('/api/verify-ip/resend', async (req, res) => {
  const { token } = req.body;
  if (!token) return res.status(400).json({ error: 'Missing token' });

  const row = await dbGet('SELECT * FROM ip_verify_tokens WHERE token = ? AND used = 0', [token]);
  if (!row) return res.status(400).json({ error: 'Invalid token' });

  const user = await dbGet('SELECT * FROM users WHERE id = ?', [row.user_id]);
  if (!user || !user.email) return res.status(400).json({ error: 'No email on file' });

  // Generate fresh code, reset expiry
  const newCode = String(Math.floor(100000 + Math.random() * 900000));
  const newExp  = Math.floor(Date.now() / 1000) + 600;
  await dbRun('UPDATE ip_verify_tokens SET code = ?, expires_at = ? WHERE token = ?', [newCode, newExp, token]);

  const emailBody = `
    <p style="color:#e2e2f0;font-size:14px;line-height:1.7;margin:0 0 20px;">Here is your new verification code:</p>
    <div style="background:#13131f;border:1px solid #6c63ff;border-radius:8px;padding:20px;text-align:center;margin:0 0 20px;">
      <span style="font-family:'Courier New',monospace;font-size:32px;font-weight:700;color:#a78bfa;letter-spacing:0.3em;">${newCode}</span>
    </div>
    <p style="color:#6b6b8a;font-size:12px;margin:0;">Expires in 10 minutes.</p>
  `;
  await sendMail(user.email, '🔐 New code — OpenSource Proxy login verification', mailTemplate('New verification code', emailBody));
  res.json({ ok: true });
});

// ─── Auth: Logout ─────────────────────────────────────────────────────────────
app.post('/api/logout', (req, res) => {
  const { maxAge, ...clearOpts } = SESSION_COOKIE_OPTS;
  res.clearCookie('token', clearOpts);
  res.json({ ok: true });
});

// ─── Auth: Register ───────────────────────────────────────────────────────────
app.post('/api/register', async (req, res) => {
  const { key, username, email, password, cfToken } = req.body;
  if (!key || !username || !email || !password) return res.status(400).json({ error: 'Missing fields' });
  if (username.length < 3) return res.status(400).json({ error: 'Username too short (min 3)' });
  if (password.length < 6) return res.status(400).json({ error: 'Password too short (min 6)' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Invalid email address' });

  // Turnstile check
  const cfOk = await verifyTurnstile(cfToken, req.ip);
  if (!cfOk) return res.status(400).json({ error: 'CAPTCHA verification failed. Please try again.' });

  const licKey = await dbGet('SELECT * FROM license_keys WHERE key = ?', [key.trim().toUpperCase()]);
  if (!licKey)        return res.status(400).json({ error: 'Invalid key' });
  if (licKey.used_at) return res.status(400).json({ error: 'Key already used' });
  if (licKey.expires_at && new Date(licKey.expires_at) < new Date())
    return res.status(400).json({ error: 'Key expired' });

  const existing = await dbGet('SELECT id FROM users WHERE username = ?', [username]);
  if (existing) return res.status(400).json({ error: 'Username already taken' });

  const role    = isAdminUsername(username) ? 'admin' : 'customer';
  const subExp  = new Date(Date.now() + licKey.duration * 86400000).toISOString();
  const keyPlanType = licKey.plan || 'both';
  const hash    = await bcrypt.hash(password, 12);
  await dbRun(
    'INSERT INTO users (username, email, password, role, subscription_expires, plan_type) VALUES (?, ?, ?, ?, ?, ?)',
    [username, email.toLowerCase().trim(), hash, role, subExp, keyPlanType]
  );
  const user = await dbGet('SELECT id FROM users WHERE username = ?', [username]);
  await dbRun('UPDATE license_keys SET used_at = datetime("now"), used_by = ? WHERE key = ?', [user.id, licKey.key]);

  // Trust registration IP automatically
  const clientIp = req.ip || 'unknown';
  await dbRun('INSERT OR IGNORE INTO trusted_ips (user_id, ip) VALUES (?, ?)', [user.id, clientIp]);

  // Welcome email
  const ipInfo  = await getIpInfo(clientIp);
  const expDate = new Date(subExp).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
  const emailBody = `
    <p style="color:#e2e2f0;font-size:14px;line-height:1.7;margin:0 0 20px;">
      Welcome to OpenSource Proxy, <strong style="color:#fff;">${username}</strong>! Your account is ready.
    </p>
    <table style="width:100%;background:#13131f;border:1px solid #252535;border-radius:8px;margin:0 0 20px;" cellpadding="0" cellspacing="0">
      <tr><td style="padding:14px 18px;border-bottom:1px solid #1e1e2e;">
        <span style="color:#6b6b8a;font-size:11px;font-family:'Courier New',monospace;text-transform:uppercase;letter-spacing:0.08em;">Username</span><br>
        <span style="color:#fff;font-family:'Courier New',monospace;font-size:13px;">${username}</span>
      </td></tr>
      <tr><td style="padding:14px 18px;">
        <span style="color:#6b6b8a;font-size:11px;font-family:'Courier New',monospace;text-transform:uppercase;letter-spacing:0.08em;">Subscription expires</span><br>
        <span style="color:#4ade80;font-family:'Courier New',monospace;font-size:13px;">${expDate}</span>
      </td></tr>
    </table>
    <p style="color:#e2e2f0;font-size:14px;margin:0 0 20px;">
      Head to the dashboard to create your first route — setup takes under 30 seconds.
    </p>
    <a href="https://${CONFIG.cloudflare.baseDomain}/dashboard" style="display:inline-block;background:#6c63ff;color:#fff;text-decoration:none;padding:12px 28px;border-radius:6px;font-size:14px;font-weight:600;">Open dashboard →</a>
  `;
  await sendMail(email, '👋 Welcome to OpenSource Proxy', mailTemplate('Account created', emailBody));

  const regFields = await ipFields(clientIp);
  webhookPanel('Registration', '**' + username + '** registered', 0x39d353, [
    ...regFields,
    { name: 'Key',      value: licKey.key,            inline: true },
    { name: 'Duration', value: licKey.duration + 'd', inline: true },
    { name: 'Email',    value: email,                 inline: true },
  ]);
  res.json({ ok: true });
});

// ─── Auth: Forgot password ─────────────────────────────────────────────────────
app.post('/api/forgot-password', async (req, res) => {
  const { email } = req.body;
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'Invalid email address' });
  }

  const user = await dbGet('SELECT * FROM users WHERE email = ?', [email.toLowerCase().trim()]);

  // Always respond the same way so we don't leak which emails are registered
  if (user) {
    const token = crypto.randomBytes(32).toString('hex');
    const exp   = Math.floor(Date.now() / 1000) + 1800; // 30 min
    await dbRun('DELETE FROM password_reset_tokens WHERE user_id = ?', [user.id]);
    await dbRun(
      'INSERT INTO password_reset_tokens (token, user_id, expires_at) VALUES (?, ?, ?)',
      [token, user.id, exp]
    );

    const resetLink = `https://${CONFIG.cloudflare.baseDomain}/auth?reset=${token}`;
    const emailBody = `
      <p style="color:#e2e2f0;font-size:14px;line-height:1.7;margin:0 0 20px;">
        We received a request to reset the password for <strong style="color:#fff;">${user.username}</strong>.
        Click the button below to choose a new password.
      </p>
      <a href="${resetLink}" style="display:inline-block;background:#6c63ff;color:#fff;text-decoration:none;padding:12px 28px;border-radius:6px;font-size:14px;font-weight:600;margin:0 0 20px;">Reset password →</a>
      <p style="color:#6b6b8a;font-size:12px;margin:0;">This link expires in 30 minutes. If you didn't request this, you can safely ignore this email.</p>
    `;
    await sendMail(user.email, '🔑 Reset your OpenSource Proxy password', mailTemplate('Reset your password', emailBody));

    webhookPanel('Password Reset Requested', '**' + user.username + '** requested a password reset', 0xffe138,
      await ipFields(req.ip || 'unknown'));
  }

  res.json({ ok: true });
});

// ─── Auth: Reset password ──────────────────────────────────────────────────────
app.post('/api/reset-password', async (req, res) => {
  const { token, password } = req.body;
  if (!token || !password) return res.status(400).json({ error: 'Missing fields' });
  if (password.length < 6) return res.status(400).json({ error: 'Password too short (min 6)' });

  const row = await dbGet('SELECT * FROM password_reset_tokens WHERE token = ?', [token]);
  if (!row)     return res.status(400).json({ error: 'Invalid or expired link.' });
  if (row.used) return res.status(400).json({ error: 'This link has already been used.' });
  if (row.expires_at < Math.floor(Date.now() / 1000))
                return res.status(400).json({ error: 'This link has expired. Please request a new one.' });

  const user = await dbGet('SELECT * FROM users WHERE id = ?', [row.user_id]);
  if (!user) return res.status(400).json({ error: 'Account not found.' });

  const hash = await bcrypt.hash(password, 12);
  await dbRun('UPDATE users SET password = ? WHERE id = ?', [hash, user.id]);
  await dbRun('UPDATE password_reset_tokens SET used = 1 WHERE token = ?', [token]);

  if (user.email) {
    const emailBody = `
      <p style="color:#e2e2f0;font-size:14px;line-height:1.7;margin:0;">
        The password for <strong style="color:#fff;">${user.username}</strong> was just changed.
        If this wasn't you, please contact support immediately.
      </p>
    `;
    await sendMail(user.email, '✅ Your OpenSource Proxy password was changed', mailTemplate('Password changed', emailBody));
  }

  webhookPanel('Password Reset', '**' + user.username + '** reset their password', 0x39d353,
    await ipFields(req.ip || 'unknown'));

  res.json({ ok: true });
});

// ─── API: me ──────────────────────────────────────────────────────────────────
app.get('/api/me', requireAuth, async (req, res) => {
  const user = await dbGet('SELECT role, plan_type, subscription_expires FROM users WHERE id = ?', [req.user.id]);
  res.json({
    username:            req.user.username,
    role:                user ? user.role : 'customer',
    planType:            user ? (user.plan_type || 'both') : 'both',
    subscriptionExpires: user ? user.subscription_expires : null,
  });
});

app.get('/api/config', requireAuth, (req, res) => {
  res.json({
    locations:    Object.entries(LOCATIONS).map(([key, v]) => ({ key, label: v.label, flag: v.flag })),
    proxyRegions: PROXY_REGIONS,
  });
});

// ─── Routes ───────────────────────────────────────────────────────────────────
function formatRoute(r) {
  const loc = LOCATIONS[r.location] || {};
  return {
    id: r.id, subdomain: r.subdomain, hostname: r.hostname, port: r.port,
    plan: r.plan, proxyRegion: r.proxy_region, location: r.location,
    locationLabel: loc.label || r.location, locationFlag: loc.flag || '',
    serverAddress: r.server_address,
    experimental: !!r.experimental,
    createdAt: new Date(r.created_at * 1000).toISOString(),
  };
}

app.get('/api/routes', requireAuth, async (req, res) => {
  const routes = await dbAll('SELECT * FROM routes WHERE user_id = ? ORDER BY created_at DESC', [req.user.id]);
  res.json(routes.map(formatRoute));
});

app.post('/api/routes', requireAuth, async (req, res) => {
  try {
    const userSub = await dbGet('SELECT role, plan_type, subscription_expires FROM users WHERE id = ?', [req.user.id]);
    if (userSub && userSub.role !== 'admin') {
      if (!userSub.subscription_expires || new Date(userSub.subscription_expires) < new Date()) {
        return res.status(403).json({ error: 'Your subscription has expired. Please renew to create routes.' });
      }
    }

    const plan          = ['residential', 'datacenter'].includes(req.body.plan) ? req.body.plan : 'residential';

    // Enforce plan_type restriction: 'datacenter' keys cannot create residential routes
    if (userSub && userSub.role !== 'admin') {
      const userPlanType = userSub.plan_type || 'both';
      if (userPlanType === 'datacenter' && plan === 'residential') {
        return res.status(403).json({ error: 'Your plan only includes Dedicated (datacenter) routes.' });
      }
    }
    const locationKey   = LOCATIONS[req.body.location] ? req.body.location : 'fr';
    const proxyRegion   = PROXY_REGIONS.includes(req.body.proxyRegion) ? req.body.proxyRegion : 'France';
    const serverAddress = (req.body.serverAddress || '').trim();
    const experimental  = req.body.experimental === true;
    if (!serverAddress) return res.status(400).json({ error: 'Server address is required' });

    const port               = await allocatePort();
    ufwAllow(port);
    const subdomain          = randomSubdomain(16);
    const { cfId, hostname } = await createDnsRecord(subdomain, locationKey);

    await dbRun(
      'INSERT INTO routes (user_id, subdomain, hostname, cf_id, plan, proxy_region, location, server_address, port, experimental) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [req.user.id, subdomain, hostname, cfId, plan, proxyRegion, locationKey, serverAddress, port, experimental ? 1 : 0]
    );
    await dbRun('INSERT INTO used_ports (port, route_id) VALUES (?, last_insert_rowid())', [port]);

    const route = await dbGet('SELECT * FROM routes WHERE subdomain = ?', [subdomain]);
    webhookPanel('Route Created', '**' + req.user.username + '** created a route', 0x00f0ff, [
      { name: 'Subdomain', value: subdomain,     inline: true },
      { name: 'Server',    value: serverAddress, inline: true },
      { name: 'Plan',      value: plan,          inline: true },
      { name: 'Location',  value: locationKey,   inline: true },
      { name: 'Region',    value: proxyRegion,   inline: true },
    ]);
    res.json(formatRoute(route));
  } catch (err) {
    console.error('[ROUTE ERROR]', err); res.status(500).json({ error: err.message });
  }
});

app.delete('/api/routes/:subdomain', requireAuth, async (req, res) => {
  const route = await dbGet('SELECT * FROM routes WHERE subdomain = ? AND user_id = ?', [req.params.subdomain, req.user.id]);
  if (!route) return res.status(404).json({ error: 'Route not found' });
  await deleteDnsRecord(route.cf_id);
  ufwDelete(route.port);
  await dbRun('DELETE FROM used_ports WHERE port = ?', [route.port]);
  await dbRun('DELETE FROM routes WHERE id = ?', [route.id]);
  webhookPanel('Route Deleted', '**' + req.user.username + '** deleted a route', 0xff5f56, [
    { name: 'Subdomain', value: route.subdomain,      inline: true },
    { name: 'Server',    value: route.server_address, inline: true },
  ]);
  res.json({ ok: true });
});

// ─── Admin login (no Turnstile — panel has its own auth gate) ────────────────
app.post('/api/admin/login', async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) return res.status(400).json({ error: 'Missing fields' });

  const user = await dbGet('SELECT * FROM users WHERE username = ?', [username]);
  if (!user || !(await bcrypt.compare(password, user.password))) {
    webhookPanel('Failed Admin Login', '**' + username + '** tried to access admin panel', 0xff0000,
      await ipFields(req.ip || 'unknown'));
    return res.status(401).json({ error: 'Invalid credentials' });
  }
  if (user.role !== 'admin') {
    return res.status(403).json({ error: 'Access denied — admin only' });
  }

  webhookPanel('Admin Panel Login', '**' + username + '** accessed admin panel', 0xffe138,
    await ipFields(req.ip || 'unknown'));

  const token = jwt.sign({ id: user.id, username: user.username }, CONFIG.jwtSecret, { expiresIn: '7d' });
  res.cookie('token', token, SESSION_COOKIE_OPTS);
  res.json({ ok: true, username: user.username, role: user.role });
});

// ─── Admin ────────────────────────────────────────────────────────────────────
app.post('/api/admin/keys', requireAdmin, async (req, res) => {
  const { duration, count = 1, label = '', plan = 'both' } = req.body;
  if (!duration || isNaN(duration) || duration <= 0) return res.status(400).json({ error: 'Invalid duration (days)' });
  const keyPlan = ['both', 'datacenter'].includes(plan) ? plan : 'both';

  const keys = [];
  const n    = Math.min(parseInt(count), 50);
  for (let i = 0; i < n; i++) {
    const k   = crypto.randomBytes(12).toString('hex').toUpperCase().match(/.{4}/g).join('-');
    const exp = new Date(Date.now() + duration * 86400000).toISOString();
    await dbRun('INSERT INTO license_keys (key, duration, label, plan, expires_at) VALUES (?, ?, ?, ?, ?)', [k, duration, label || null, keyPlan, exp]);
    keys.push(k);
  }

  webhookPanel('Keys Generated', n + ' key(s) - ' + duration + 'd', 0xffe138, [
    { name: 'Label', value: label || 'none', inline: true },
    { name: 'Keys',  value: keys.join('\n'), inline: false },
  ]);
  res.json({ ok: true, keys });
});

app.get('/api/admin/keys', requireAdmin, async (req, res) => {
  const keys = await dbAll('SELECT * FROM license_keys ORDER BY created_at DESC', []);
  res.json(keys);
});

app.post('/api/admin/users', async (req, res) => {
  const { adminSecret, username, password } = req.body;
  if (!CONFIG.adminSecret || adminSecret !== CONFIG.adminSecret) return res.status(403).json({ error: 'Forbidden' });
  if (!username || !password) return res.status(400).json({ error: 'Missing fields' });
  try {
    const role = isAdminUsername(username) ? 'admin' : 'customer';
    const hash = await bcrypt.hash(password, 12);
    await dbRun('INSERT INTO users (username, password, role) VALUES (?, ?, ?)', [username, hash, role]);
    webhookPanel('Account Created', 'New account **' + username + '**', 0xffe138);
    res.json({ ok: true, username });
  } catch { res.status(409).json({ error: 'Username already exists' }); }
});

// GET all users (admin panel)
app.get('/api/admin/users', requireAdmin, async (req, res) => {
  const users = await dbAll('SELECT id, username, email, role, subscription_expires, created_at FROM users ORDER BY created_at DESC', []);
  res.json(users);
});

// PATCH user (edit role / subscription)
app.patch('/api/admin/users/:id', requireAdmin, async (req, res) => {
  const { role, days, expiry, email } = req.body;
  const id = parseInt(req.params.id);
  const user = await dbGet('SELECT * FROM users WHERE id = ?', [id]);
  if (!user) return res.status(404).json({ error: 'User not found' });

  if (role) await dbRun('UPDATE users SET role = ? WHERE id = ?', [role, id]);

  if (typeof email !== 'undefined') {
    const trimmed = String(email).trim();
    if (trimmed) {
      const emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed);
      if (!emailOk) return res.status(400).json({ error: 'Invalid email address' });
      const existing = await dbGet('SELECT id FROM users WHERE email = ? AND id != ?', [trimmed, id]);
      if (existing) return res.status(409).json({ error: 'Email already in use' });
      await dbRun('UPDATE users SET email = ? WHERE id = ?', [trimmed, id]);
    } else {
      await dbRun('UPDATE users SET email = NULL WHERE id = ?', [id]);
    }
  }

  if (days && days > 0) {
    const base = user.subscription_expires && new Date(user.subscription_expires) > new Date()
      ? new Date(user.subscription_expires)
      : new Date();
    const newExp = new Date(base.getTime() + days * 86400000).toISOString();
    await dbRun('UPDATE users SET subscription_expires = ? WHERE id = ?', [newExp, id]);
  } else if (expiry) {
    await dbRun('UPDATE users SET subscription_expires = ? WHERE id = ?', [new Date(expiry).toISOString(), id]);
  }

  webhookPanel('User Edited', '**' + user.username + '** edited by admin', 0xffe138, [
    { name: 'Role',   value: role || user.role,  inline: true },
    { name: 'Email',  value: typeof email !== 'undefined' ? (email || '—') : (user.email || '—'), inline: true },
    { name: 'Days',   value: String(days || 0),  inline: true },
    { name: 'Expiry', value: expiry || '—',       inline: true },
  ]);
  res.json({ ok: true });
});

// DELETE user (admin panel)
app.delete('/api/admin/users/:id', requireAdmin, async (req, res) => {
  const id = parseInt(req.params.id);
  const user = await dbGet('SELECT * FROM users WHERE id = ?', [id]);
  if (!user) return res.status(404).json({ error: 'User not found' });

  // Clean up routes + DNS
  const userRoutes = await dbAll('SELECT * FROM routes WHERE user_id = ?', [id]);
  for (const r of userRoutes) {
    await deleteDnsRecord(r.cf_id);
    ufwDelete(r.port);
    await dbRun('DELETE FROM used_ports WHERE port = ?', [r.port]);
  }
  await dbRun('DELETE FROM routes WHERE user_id = ?', [id]);
  await dbRun('DELETE FROM trusted_ips WHERE user_id = ?', [id]);
  await dbRun('DELETE FROM ip_verify_tokens WHERE user_id = ?', [id]);
  await dbRun('DELETE FROM users WHERE id = ?', [id]);

  webhookPanel('User Deleted', '**' + user.username + '** deleted by admin', 0xff5f56);
  res.json({ ok: true });
});

// GET all routes (admin panel)
app.get('/api/admin/routes', requireAdmin, async (req, res) => {
  const routes = await dbAll('SELECT * FROM routes ORDER BY created_at DESC', []);
  res.json(routes);
});

// DELETE route (admin panel)
app.delete('/api/admin/routes/:subdomain', requireAdmin, async (req, res) => {
  const route = await dbGet('SELECT * FROM routes WHERE subdomain = ?', [req.params.subdomain]);
  if (!route) return res.status(404).json({ error: 'Route not found' });
  await deleteDnsRecord(route.cf_id);
  ufwDelete(route.port);
  await dbRun('DELETE FROM used_ports WHERE port = ?', [route.port]);
  await dbRun('DELETE FROM routes WHERE id = ?', [route.id]);
  const owner = await dbGet('SELECT username FROM users WHERE id = ?', [route.user_id]);
  webhookPanel('Route Deleted (Admin)', '**' + (owner?.username || '?') + '** route removed by admin', 0xff5f56, [
    { name: 'Subdomain', value: route.subdomain,      inline: true },
    { name: 'Server',    value: route.server_address, inline: true },
  ]);
  res.json({ ok: true });
});

// GET login logs (admin panel) — reads from login_logs table if exists, else falls back to empty
app.get('/api/admin/logins', requireAdmin, async (req, res) => {
  try {
    // Ensure login_logs table exists
    await dbRun(`CREATE TABLE IF NOT EXISTS login_logs (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      username   TEXT    NOT NULL,
      ip         TEXT,
      role       TEXT,
      success    INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
    )`);
    const logs = await dbAll('SELECT * FROM login_logs ORDER BY created_at DESC LIMIT 50', []);
    res.json(logs);
  } catch { res.json([]); }
});

app.post('/api/profile/extend', requireAuth, async (req, res) => {
  const { key } = req.body;
  if (!key) return res.status(400).json({ error: 'Key required' });

  const licKey = await dbGet('SELECT * FROM license_keys WHERE key = ?', [key.trim().toUpperCase()]);
  if (!licKey)        return res.status(400).json({ error: 'Invalid key' });
  if (licKey.used_at) return res.status(400).json({ error: 'Key already used' });
  if (licKey.expires_at && new Date(licKey.expires_at) < new Date())
    return res.status(400).json({ error: 'Key expired' });

  const user   = await dbGet('SELECT subscription_expires FROM users WHERE id = ?', [req.user.id]);
  const base   = user && user.subscription_expires && new Date(user.subscription_expires) > new Date()
    ? new Date(user.subscription_expires)
    : new Date();
  const newExp = new Date(base.getTime() + licKey.duration * 86400000).toISOString();

  // If the new key is 'both', upgrade the user's plan_type
  const extPlan = licKey.plan || 'both';
  await dbRun('UPDATE users SET subscription_expires = ?, plan_type = ? WHERE id = ?', [newExp, extPlan, req.user.id]);
  await dbRun('UPDATE license_keys SET used_at = datetime("now"), used_by = ? WHERE key = ?', [req.user.id, licKey.key]);

  webhookPanel('Subscription Extended', '**' + req.user.username + '** extended subscription', 0x00f0ff, [
    { name: 'Key',     value: licKey.key,            inline: true },
    { name: 'Added',   value: licKey.duration + 'd', inline: true },
    { name: 'Expires', value: newExp.split('T')[0],  inline: true },
  ]);
  res.json({ ok: true, subscriptionExpires: newExp });
});

// ─── Profile: Change password ──────────────────────────────────────────────────
app.post('/api/profile/change-password', requireAuth, async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (!currentPassword || !newPassword) return res.status(400).json({ error: 'Missing fields' });
  if (newPassword.length < 6) return res.status(400).json({ error: 'New password too short (min 6)' });

  const user = await dbGet('SELECT * FROM users WHERE id = ?', [req.user.id]);
  if (!user) return res.status(404).json({ error: 'Account not found' });

  if (!(await bcrypt.compare(currentPassword, user.password))) {
    return res.status(401).json({ error: 'Current password is incorrect' });
  }
  if (await bcrypt.compare(newPassword, user.password)) {
    return res.status(400).json({ error: 'New password must be different from current password' });
  }

  const hash = await bcrypt.hash(newPassword, 12);
  await dbRun('UPDATE users SET password = ? WHERE id = ?', [hash, user.id]);

  if (user.email) {
    const emailBody = `
      <p style="color:#e2e2f0;font-size:14px;line-height:1.7;margin:0;">
        The password for <strong style="color:#fff;">${user.username}</strong> was just changed from your dashboard.
        If this wasn't you, please contact support immediately.
      </p>
    `;
    await sendMail(user.email, '✅ Your OpenSource Proxy password was changed', mailTemplate('Password changed', emailBody));
  }

  webhookPanel('Password Changed', '**' + user.username + '** changed their password from the dashboard', 0x39d353,
    await ipFields(req.ip || 'unknown'));

  res.json({ ok: true });
});

// ─── Internal (proxy daemon) ──────────────────────────────────────────────────
app.get('/api/internal/ports/:location', async (req, res) => {
  const token = req.headers['x-internal-token'];
  if (!INTERNAL_TOKEN || !token || token !== INTERNAL_TOKEN) return res.status(403).json({ error: 'Forbidden' });
  const rows = await dbAll('SELECT port FROM routes WHERE location = ?', [req.params.location]);
  res.json(rows.map(r => r.port));
});

app.get('/api/internal/resolve/:subdomain', async (req, res) => {
  const token = req.headers['x-internal-token'];
  if (!INTERNAL_TOKEN || !token || token !== INTERNAL_TOKEN) return res.status(403).json({ error: 'Forbidden' });
  const sub   = req.params.subdomain.replace(/-[a-z]{2}$/, '');
  const route = await dbGet(
    'SELECT r.server_address, r.plan, r.proxy_region, r.port, r.experimental, u.subscription_expires, u.role FROM routes r JOIN users u ON u.id = r.user_id WHERE r.subdomain = ?',
    [sub]
  );
  if (!route || !route.server_address) return res.status(404).json({ error: 'Not found' });

  // Check subscription — admins bypass
  if (route.role !== 'admin') {
    if (!route.subscription_expires || new Date(route.subscription_expires) < new Date()) {
      return res.status(403).json({ error: 'Subscription expired' });
    }
  }

  const parts = route.server_address.split(':');
  res.json({
    host:         parts[0],
    port:         parts[1] ? parseInt(parts[1], 10) : 25565,
    plan:         route.plan         || 'residential',
    proxyRegion:  route.proxy_region || null,
    listenPort:   route.port,
    experimental: !!route.experimental,
  });
});

app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.listen(CONFIG.port, '0.0.0.0', () => {
  console.log('[Panel] Listening on http://127.0.0.1:' + CONFIG.port);
  console.log('[Panel] Locations: ' + Object.keys(LOCATIONS).join(', '));
  console.log('[Panel] SMTP: ' + CONFIG.smtp.host + ':' + CONFIG.smtp.port);
});
