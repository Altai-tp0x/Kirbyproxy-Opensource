const net  = require('net');
const http = require('http');
const path = require('path');
const ProxyPool        = require('./src/ProxyPool');
const ProxySession     = require('./src/ProxySession');
const CloudflareRouter = require('./src/CloudflareRouter');
const sqlite3pkg       = require('sqlite3').verbose();

const SERVER_LOCATION = process.env.SERVER_LOCATION || 'fr';

const CONFIG = {
  proxyStrategy: 'round-robin',

  targetServer: {
    host: process.env.DEFAULT_TARGET_HOST || 'example.com',
    port: parseInt(process.env.DEFAULT_TARGET_PORT || '25565', 10),
  },

  motd: JSON.stringify({
    version: { name: '1.21', protocol: 767 },
    players: { max: 500, online: 0, sample: [] },
    description: { text: '§d§lOpenSource Proxy Gateway§r §8» §7Connecting...' },
    favicon: null,
  }),

  cloudflare: {
    apiToken:     process.env.CF_API_TOKEN || '',
    zoneId:       process.env.CF_ZONE_ID   || '',
    baseDomain:   process.env.CF_BASE_DOMAIN || 'example.com',
    targetIp:     process.env.SERVER_IP    || '',
    targetPort:   parseInt(process.env.ROUTE_TARGET_PORT || '1234', 10),
    subdomainLen: 16,
    ttl:          60,
  },

  statusPort: parseInt(process.env.STATUS_PORT || '1337', 10),
};

const panelDb = new sqlite3pkg.Database(
  process.env.DB_PATH || path.join(__dirname, '..', 'frontend', 'panel.db'),
  sqlite3pkg.OPEN_READONLY,
  (err) => {
    if (err) log('error', '[Gateway] Could not open panel DB:', err.message);
    else     log('log',   `[Gateway] Panel DB connected (location: ${SERVER_LOCATION})`);
  }
);

function dbGet(sql, params) {
  return new Promise((resolve) => {
    panelDb.get(sql, params, (err, row) => resolve(err ? null : row));
  });
}

function dbAll(sql, params) {
  return new Promise((resolve) => {
    panelDb.all(sql, params, (err, rows) => {
      if (err) { log('error', '[Gateway] DB error:', err.message); resolve([]); }
      else resolve(rows);
    });
  });
}

async function resolveTarget(subdomain) {
  const clean = subdomain.replace(/-[a-z]{2}$/, '');
  const row   = await dbGet(
    `SELECT r.server_address, r.plan, r.proxy_region, r.port, r.experimental,
            u.subscription_expires, u.role
     FROM routes r JOIN users u ON u.id = r.user_id
     WHERE r.subdomain = ?`,
    [clean]
  );

  if (!row?.server_address) return null;

  if (row.role !== 'admin') {
    if (!row.subscription_expires || new Date(row.subscription_expires) < new Date())
      return { _subscriptionExpired: true };
  }

  const [host, rawPort] = row.server_address.split(':');
  return {
    host,
    port:         rawPort ? parseInt(rawPort, 10) : 25565,
    plan:         row.plan         || 'residential',
    proxyRegion:  row.proxy_region || null,
    listenPort:   row.port,
    experimental: !!row.experimental,
  };
}

const PROXY_CONFIG = {
  datacenter: {
    host:     process.env.PROXY_DC_HOST     || '',
    port:     parseInt(process.env.PROXY_DC_PORT || '2002', 10),
    username: process.env.PROXY_DC_USERNAME || '',
    password: process.env.PROXY_DC_PASSWORD || '',
  },
  residential: {
    host:     process.env.PROXY_RES_HOST     || '',
    port:     parseInt(process.env.PROXY_RES_PORT || '1002', 10),
    username: process.env.PROXY_RES_USERNAME || '',
    password: process.env.PROXY_RES_PASSWORD || '',
  },
};

function proxyPassword(template, countryCode) {
  return template.replace(/\{country\}/g, countryCode);
}

function dcPool(prefix, region, countryCode, count = 20) {
  const cfg = PROXY_CONFIG.datacenter;
  return Array.from({ length: count }, (_, i) => ({
    id:       `${prefix}-dc-${String(i + 1).padStart(2, '0')}`,
    type:     'datacenter',
    region,
    protocol: 'socks5',
    host:     cfg.host,
    port:     cfg.port,
    username: cfg.username,
    password: proxyPassword(cfg.password, countryCode),
  }));
}

function resPool(prefix, region, countryCode, count = 20) {
  const cfg = PROXY_CONFIG.residential;
  return Array.from({ length: count }, (_, i) => ({
    id:       `${prefix}-${String(i + 1).padStart(2, '0')}`,
    protocol: 'socks5',
    host:     cfg.host,
    port:     cfg.port,
    type:     'residential',
    region,
    username: cfg.username,
    password: proxyPassword(cfg.password, countryCode),
  }));
}

const PROXY_LIST = [
  ...dcPool('dc-fr', 'France',  'FR'),
  ...dcPool('dc-us', 'USA',     'US'),
  ...dcPool('dc-gb', 'UK',      'GB'),
  ...dcPool('dc-de', 'Germany', 'DE'),
  ...dcPool('dc-pl', 'Poland',  'PL'),
  ...dcPool('dc-ca', 'Canada',  'CA'),
  ...dcPool('dc-au', 'Australia',  'AU'),

  ...resPool('res-fr', 'France',  'FR'),
  ...resPool('res-gb', 'UK',      'GB'),
  ...resPool('res-de', 'Germany', 'DE'),
  ...resPool('res-es', 'Spain',   'ES'),
  ...resPool('res-it', 'Italy',   'IT'),
  ...resPool('res-us', 'USA',     'US'),
  ...resPool('res-ca', 'Canada',  'CA'),
  ...resPool('res-au', 'Australia', 'AU'),
];

const pool   = new ProxyPool(PROXY_LIST, { strategy: CONFIG.proxyStrategy });
const router = new CloudflareRouter(CONFIG.cloudflare);

let totalConnections  = 0;
let activeConnections = 0;

function log(level, ...args) {
  const fn = console[level] || console.log;
  fn(`[${new Date().toISOString()}]`, ...args);
}

const activeServers = new Map();

function createServerOnPort(port) {
  if (activeServers.has(port)) return;

  const srv = net.createServer((clientSocket) => {
    totalConnections++;
    activeConnections++;
    log('log', `[Gateway] New connection from ${clientSocket.remoteAddress}:${clientSocket.remotePort} on port ${port} (active: ${activeConnections})`);
    clientSocket.on('close', () => activeConnections--);
    new ProxySession(clientSocket, pool, CONFIG.targetServer, {
      motd: CONFIG.motd, onLog: log, resolveTarget, serverLocation: SERVER_LOCATION,
      webhookUrl: process.env.DISCORD_WEBHOOK_URL || '',
    });
  });

  srv.on('error', (err) => log('error', `[Gateway] Server error on port ${port}: ${err.message}`));
  srv.listen(port, '0.0.0.0', () => log('log', `[Gateway] Listening on 0.0.0.0:${port}`));
  activeServers.set(port, srv);
}

function closeServerOnPort(port) {
  const srv = activeServers.get(port);
  if (!srv) return;
  srv.close(() => log('log', `[Gateway] Closed port ${port}`));
  activeServers.delete(port);
}

async function loadPortsFromDb() {
  const rows = await dbAll('SELECT port FROM routes WHERE location = ?', [SERVER_LOCATION]);
  return rows.map(r => r.port);
}

async function syncPorts() {
  const dbPorts = await loadPortsFromDb();
  for (const port of dbPorts) {
    if (!activeServers.has(port)) {
      log('log', `[Gateway] New route port detected: ${port} — opening...`);
      createServerOnPort(port);
    }
  }
  for (const [port] of activeServers) {
    if (!dbPorts.includes(port)) {
      log('log', `[Gateway] Port ${port} removed from DB — closing...`);
      closeServerOnPort(port);
    }
  }
}

async function runLatencyTest() {
  const { SocksClient } = require('socks');
  const samples = pool.proxies.filter(p => p.type === 'residential').slice(0, 5);
  log('log', `[Latency] Testing ${samples.length} proxies against 1.1.1.1:443...`);

  let ok = 0, total = 0;
  for (const p of samples) {
    const start = Date.now();
    try {
      const conn = await SocksClient.createConnection({
        proxy:       { host: p.host, port: p.port, type: 5, userId: p.username, password: p.password },
        command:     'connect',
        destination: { host: '1.1.1.1', port: 443 },
        timeout:     3000,
      });
      conn.socket.destroy();
      const ms = Date.now() - start;
      ok++; total += ms;
      log('log', `[Latency] ${p.id} → ${ms}ms`);
    } catch {
      log('log', `[Latency] ${p.id} → timeout`);
    }
  }

  log('log', ok > 0
    ? `[Latency] avg ${Math.round(total / ok)}ms over ${ok}/${samples.length} proxies`
    : '[Latency] all samples timed out — check credentials'
  );
}

pool.init().then(async () => {
  const initialPorts = await loadPortsFromDb();

  log('log', '═'.repeat(60));
  log('log', '  Minecraft Proxy Gateway started');
  log('log', `  Location        : ${SERVER_LOCATION}`);
  log('log', `  Active ports    : ${initialPorts.length > 0 ? initialPorts.join(', ') : 'none yet'}`);
  log('log', `  Proxy count     : ${pool.healthyCount} healthy`);
  log('log', `  Strategy        : ${CONFIG.proxyStrategy}`);
  log('log', '═'.repeat(60));

  for (const port of initialPorts) createServerOnPort(port);
  runLatencyTest().catch(() => {});
  setInterval(syncPorts, 5000);

}).catch(err => {
  log('error', '[Gateway] Failed to initialize proxy pool:', err.message);
  process.exit(1);
});

const statusServer = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Content-Type', 'application/json');

  const send = (code, data) => { res.writeHead(code); res.end(JSON.stringify(data, null, 2)); };

  if (req.method === 'GET' && req.url === '/status') {
    send(200, pool.stats().map(({ id, type, region, active, useCount, failCount }) =>
      ({ id, type, region, active, useCount, failCount })
    ));

  } else if (req.method === 'POST' && req.url === '/routes/generate') {
    try {
      const route = await router.generateRoute();
      log('log', `[API] Generated route: ${route.hostname}:${route.port}`);
      send(201, route);
    } catch (err) {
      log('error', '[API] Failed to generate route:', err.message);
      send(500, { error: err.message });
    }

  } else if (req.method === 'GET' && req.url === '/routes') {
    send(200, router.listRoutes());

  } else if (req.method === 'DELETE' && req.url.startsWith('/routes/')) {
    const subdomain = req.url.slice('/routes/'.length);
    try {
      await router.deleteRoute(subdomain);
      log('log', `[API] Deleted route: ${subdomain}`);
      send(200, { deleted: true, subdomain });
    } catch (err) {
      send(404, { error: err.message });
    }

  } else {
    send(404, { error: 'Not found' });
  }
});

statusServer.listen(CONFIG.statusPort, '127.0.0.1', () => {
  log('log', `  Status API      : http://127.0.0.1:${CONFIG.statusPort}/status`);
  log('log', `  Route API       : http://127.0.0.1:${CONFIG.statusPort}/routes`);
  log('log', '═'.repeat(60));
});

setInterval(async () => {
  const count = await router.pruneOldRoutes(24 * 60 * 60 * 1000);
  if (count > 0) log('log', `[CF] Pruned ${count} expired route(s)`);
}, 6 * 60 * 60 * 1000);

let isShuttingDown = false;

async function shutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  log('log', `[Gateway] ${signal} received — shutting down...`);

  const forceExit = setTimeout(() => {
    log('error', '[Gateway] Forced exit after timeout');
    process.exit(1);
  }, 10000);
  forceExit.unref();

  for (const [, srv] of activeServers) srv.close();
  activeServers.clear();
  statusServer.close();

  const routes = router.listRoutes();
  if (routes.length > 0) {
    log('log', `[CF] Removing ${routes.length} route(s)...`);
    await Promise.allSettled(routes.map(r =>
      router.deleteRoute(r.subdomain)
        .then(() => log('log',   `[CF] ✓ Deleted ${r.hostname}`))
        .catch(err => log('warn', `[CF] ✗ Failed ${r.subdomain}: ${err.message}`))
    ));
  }

  await pool.destroy();
  log('log', '[Gateway] Bye!');
  clearTimeout(forceExit);
  process.exit(0);
}

process.on('SIGINT',  () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGHUP',  () => shutdown('SIGHUP'));

process.on('unhandledRejection', (reason) =>
  log('error', '[Gateway] Unhandled rejection:', reason?.message || reason)
);
process.on('uncaughtException', (err) =>
  log('error', `[Gateway] Uncaught exception: ${err.message}`)
);