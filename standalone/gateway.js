const fs   = require('fs');
const net  = require('net');
const path = require('path');

const ProxyPool    = require('./src/ProxyPool');
const ProxySession = require('./src/ProxySession');

const SERVER_LOCATION = (process.env.SERVER_LOCATION || 'fr').toLowerCase();
const LISTEN_HOST     = process.env.LISTEN_HOST || '0.0.0.0';
const ROUTES_PATH     = process.env.ROUTES_PATH || path.join(__dirname, 'routes.json');

// Supported exit countries and the proxy types available in each.
const REGIONS = {
  France:    { code: 'fr', types: ['residential', 'datacenter'] },
  Germany:   { code: 'de', types: ['residential', 'datacenter'] },
  Italy:     { code: 'it', types: ['residential'] },
  Spain:     { code: 'es', types: ['residential'] },
  UK:        { code: 'gb', types: ['residential', 'datacenter'] },
  USA:       { code: 'us', types: ['residential', 'datacenter'] },
  Canada:    { code: 'ca', types: ['residential', 'datacenter'] },
  Poland:    { code: 'pl', types: ['datacenter'] },
  Australia: { code: 'au', types: ['residential', 'datacenter'] },
};

const REGION_ALIASES = {
  fr: 'France',
  us: 'USA',
  gb: 'UK',
  uk: 'UK',
  de: 'Germany',
  pl: 'Poland',
  ca: 'Canada',
  au: 'Australia',
  es: 'Spain',
  it: 'Italy',
};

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

function buildProxyList() {
  const list = [];
  const addPool = (type, prefix, region, countryCode, cfg, count = 20) => {
    for (let i = 0; i < count; i++) {
      list.push({
        id:       `${prefix}-${String(i + 1).padStart(2, '0')}`,
        type,
        region,
        protocol: 'socks5',
        host:     cfg.host,
        port:     cfg.port,
        username: cfg.username,
        password: proxyPassword(cfg.password, countryCode),
      });
    }
  };

  for (const [region, info] of Object.entries(REGIONS)) {
    const code = info.code.toUpperCase();
    if (info.types.includes('datacenter')) {
      addPool('datacenter', `dc-${info.code}`, region, code, PROXY_CONFIG.datacenter);
    }
    if (info.types.includes('residential')) {
      addPool('residential', `res-${info.code}`, region, code, PROXY_CONFIG.residential);
    }
  }
  return list;
}

function missingProxyEnv() {
  const missing = [];
  const required = [
    ['PROXY_DC_HOST', PROXY_CONFIG.datacenter.host],
    ['PROXY_DC_USERNAME', PROXY_CONFIG.datacenter.username],
    ['PROXY_DC_PASSWORD', PROXY_CONFIG.datacenter.password],
    ['PROXY_RES_HOST', PROXY_CONFIG.residential.host],
    ['PROXY_RES_USERNAME', PROXY_CONFIG.residential.username],
    ['PROXY_RES_PASSWORD', PROXY_CONFIG.residential.password],
  ];
  for (const [name, value] of required) {
    if (!value) missing.push(name);
  }
  return missing;
}

function regionCode(region) {
  return REGIONS[region] ? REGIONS[region].code : null;
}

function proxySpec(route) {
  const prefix = route.proxyType === 'datacenter' ? 'dc' : 'resi';
  return `${prefix}-${regionCode(route.proxyRegion) || route.proxyRegion.toLowerCase()}`;
}

function buildMotd(route) {
  return JSON.stringify({
    version: { name: '1.21', protocol: 767 },
    players: { max: 500, online: 0, sample: [] },
    description: {
      text: `§d§lOpenSource Proxy§r §8» §7${route.targetHost}:${route.targetPort} §8via §b${route.proxyRegion}`,
    },
    favicon: null,
  });
}

function isPortAvailable(port, host) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, host, () => {
      probe.close(() => resolve(true));
    });
  });
}

class Gateway {
  constructor(options = {}) {
    this.routesPath = options.routesPath || ROUTES_PATH;
    this.listenHost = options.listenHost || LISTEN_HOST;
    this.log = options.log || ((level, ...args) => {
      const fn = console[level] || console.log;
      fn.call(console, `[${new Date().toISOString()}]`, ...args);
    });

    this.pool    = new ProxyPool(buildProxyList(), { strategy: 'round-robin' });
    this.routes  = [];
    this.servers = new Map();

    this.portMin = parseInt(process.env.PORT_MIN || '10000', 10);
    this.portMax = parseInt(process.env.PORT_MAX || '60000', 10);
    if (!Number.isInteger(this.portMin) || !Number.isInteger(this.portMax) ||
        this.portMin < 1 || this.portMax > 65535 || this.portMin > this.portMax) {
      throw new Error('Invalid PORT_MIN / PORT_MAX range');
    }
  }

  async init() {
    await this.pool.init();
    this.routes = this._loadRoutes();
    for (const route of this.routes) {
      try {
        await this._openRoute(route);
      } catch (err) {
        this.log('error', `[Gateway] Failed to open route port ${route.listenPort}: ${err.message}`);
      }
    }
  }

  _loadRoutes() {
    if (!fs.existsSync(this.routesPath)) return [];

    const raw = fs.readFileSync(this.routesPath, 'utf8');
    let data;
    try {
      data = JSON.parse(raw);
    } catch (err) {
      throw new Error(`Invalid routes file ${this.routesPath}: ${err.message}`);
    }

    const list = Array.isArray(data) ? data : (data && Array.isArray(data.routes) ? data.routes : null);
    if (!list) throw new Error(`Routes file must contain an array or { "routes": [...] }: ${this.routesPath}`);

    const routes = [];
    const seen = new Set();
    for (const item of list) {
      const route = this._validateRoute(item);
      if (seen.has(route.listenPort)) {
        throw new Error(`Duplicate listen port ${route.listenPort} in ${this.routesPath}`);
      }
      seen.add(route.listenPort);
      routes.push(route);
    }
    return routes;
  }

  _validateRoute(input) {
    if (!input || typeof input !== 'object') throw new Error('Invalid route entry');

    const targetHost = String(input.targetHost || '').trim();
    if (!targetHost || /\s/.test(targetHost)) throw new Error('Invalid targetHost');

    const targetPort = Number(input.targetPort ?? 25565);
    if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
      throw new Error('Invalid targetPort');
    }

    const listenPort = Number(input.listenPort);
    if (!Number.isInteger(listenPort) || listenPort < 1 || listenPort > 65535) {
      throw new Error('Invalid listenPort');
    }

    const proxyType = String(input.proxyType || '');
    if (!['residential', 'datacenter'].includes(proxyType)) {
      throw new Error(`Invalid proxyType: ${proxyType}`);
    }

    const proxyRegion = String(input.proxyRegion || '');
    const info = REGIONS[proxyRegion];
    if (!info || !info.types.includes(proxyType)) {
      throw new Error(`Unsupported proxyType/proxyRegion: ${proxyType}/${proxyRegion}`);
    }

    return {
      targetHost,
      targetPort,
      proxyType,
      proxyRegion,
      listenPort,
      createdAt: input.createdAt || new Date().toISOString(),
    };
  }

  _saveRoutes() {
    fs.mkdirSync(path.dirname(this.routesPath), { recursive: true });
    const tmp = `${this.routesPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ routes: this.routes }, null, 2) + '\n');
    fs.renameSync(tmp, this.routesPath);
  }

  async allocatePort() {
    const span = this.portMax - this.portMin + 1;
    for (let attempt = 0; attempt < 200; attempt++) {
      const port = this.portMin + Math.floor(Math.random() * span);
      if (this.routes.some(r => r.listenPort === port) || this.servers.has(port)) continue;
      if (await isPortAvailable(port, this.listenHost)) return port;
    }
    throw new Error(`Could not find a free port in ${this.portMin}-${this.portMax}`);
  }

  async createRoute(input) {
    let listenPort = input.listenPort;
    if (listenPort !== undefined && listenPort !== null && listenPort !== '') {
      listenPort = Number(listenPort);
      if (!Number.isInteger(listenPort) || listenPort < 1 || listenPort > 65535) {
        throw new Error('Invalid listen port');
      }
      if (this.routes.some(r => r.listenPort === listenPort)) {
        throw new Error(`Port ${listenPort} already has a route`);
      }
    } else {
      listenPort = await this.allocatePort();
    }

    const route = this._validateRoute({
      targetHost: input.targetHost,
      targetPort: input.targetPort,
      proxyType: input.proxyType,
      proxyRegion: input.proxyRegion,
      listenPort,
    });

    await this._openRoute(route);
    this.routes.push(route);
    try {
      this._saveRoutes();
    } catch (err) {
      this.routes.pop();
      await this.closeRoute(route.listenPort);
      throw err;
    }
    return route;
  }

  async deleteRoute(listenPort) {
    const port = Number(listenPort);
    if (!Number.isInteger(port)) throw new Error('Invalid listen port');
    const index = this.routes.findIndex(r => r.listenPort === port);
    if (index === -1) throw new Error(`No route on port ${port}`);

    const [route] = this.routes.splice(index, 1);
    await this.closeRoute(port);
    try {
      this._saveRoutes();
    } catch (err) {
      this.routes.splice(index, 0, route);
      await this._openRoute(route).catch(() => {});
      throw err;
    }
    return route;
  }

  async _openRoute(route) {
    if (this.servers.has(route.listenPort)) {
      throw new Error(`Port ${route.listenPort} is already open`);
    }

    const sockets = new Set();
    const server = net.createServer((clientSocket) => {
      sockets.add(clientSocket);
      clientSocket.on('close', () => sockets.delete(clientSocket));
      this.log('log', `[Gateway] New connection from ${clientSocket.remoteAddress}:${clientSocket.remotePort} on port ${route.listenPort}`);
      new ProxySession(clientSocket, this.pool, { host: route.targetHost, port: route.targetPort }, {
        motd: buildMotd(route),
        onLog: this.log,
        proxyType: route.proxyType,
        proxyRegion: route.proxyRegion,
        serverLocation: SERVER_LOCATION,
        webhookUrl: process.env.DISCORD_WEBHOOK_URL || '',
      });
    });

    await new Promise((resolve, reject) => {
      const onError = (err) => {
        server.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        server.on('error', (err) => {
          this.log('error', `[Gateway] Server error on port ${route.listenPort}: ${err.message}`);
        });
        this.servers.set(route.listenPort, { server, sockets });
        this.log('log', `[Gateway] Listening on ${this.listenHost}:${route.listenPort} -> ${route.targetHost}:${route.targetPort} (${proxySpec(route)})`);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(route.listenPort, this.listenHost);
    });
  }

  async closeRoute(port) {
    const entry = this.servers.get(port);
    if (!entry) return;
    this.servers.delete(port);
    for (const socket of entry.sockets) {
      try { socket.destroy(); } catch (_) {}
    }
    await new Promise((resolve) => entry.server.close(() => resolve()));
  }

  listRoutes() {
    return this.routes.map(route => ({ ...route }));
  }

  async shutdown() {
    for (const port of [...this.servers.keys()]) {
      await this.closeRoute(port);
    }
    await this.pool.destroy();
  }
}

module.exports = {
  Gateway,
  REGIONS,
  REGION_ALIASES,
  proxySpec,
  missingProxyEnv,
  ROUTES_PATH,
  LISTEN_HOST,
};
