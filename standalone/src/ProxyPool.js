const HttpToSocks5Bridge = require('./HttpToSocks5Bridge');

class ProxyPool {
  constructor(proxies = [], options = {}) {
    this.proxies = proxies.map((p, i) => ({
      ...p,
      id:        p.id || `proxy-${i}`,
      protocol:  p.protocol || 'socks5',
      type:      p.type || 'datacenter',
      region:    p.region || 'unknown',
      useCount:  0,
      failCount: 0,
      active:    true,
      _bridge:   null,
      _socks5:   null,
      _disabledAt: null,
    }));

    this.strategy       = options.strategy || 'round-robin';
    this._rrIndex       = 0;

    this._reEnableInterval = setInterval(() => this._autoReEnable(), 2 * 60 * 1000);
  }

  _autoReEnable() {
    const now = Date.now();
    let count = 0;
    for (const proxy of this.proxies) {
      if (!proxy.active && proxy._socks5 !== null && proxy._disabledAt) {
        // Re-enable after 2 minutes
        if (now - proxy._disabledAt >= 2 * 60 * 1000) {
          proxy.active      = true;
          proxy.failCount   = 0;
          proxy._disabledAt = null;
          count++;
        }
      }
    }
    if (count > 0) {
      console.log(`[ProxyPool] Re-enabled ${count} proxies`);
    }
  }

  async init() {
    for (const proxy of this.proxies) {
      if (proxy.protocol === 'http' || proxy.protocol === 'https') {
        await this._startBridge(proxy);
      } else {
        proxy._socks5 = { host: proxy.host, port: proxy.port, username: proxy.username, password: proxy.password };
      }
    }
    console.log(`[ProxyPool] Initialized: ${this.healthyCount} healthy proxies (${this._bridgeCount} HTTP bridges active)`);
  }

  async _startBridge(proxy) {
    try {
      const bridge = new HttpToSocks5Bridge({
        host:     proxy.host,
        port:     proxy.port,
        username: proxy.username,
        password: proxy.password,
      });
      const localPort  = await bridge.start();
      proxy._bridge    = bridge;
      proxy._socks5    = { host: '127.0.0.1', port: localPort };
      console.log(`[ProxyPool] HTTP bridge started for ${proxy.id} → 127.0.0.1:${localPort}`);
    } catch (err) {
      console.error(`[ProxyPool] Failed to start bridge for ${proxy.id}:`, err.message);
      proxy.active = false;
    }
  }

  get healthyCount() { return this.proxies.filter(p => p.active).length; }
  get _bridgeCount()  { return this.proxies.filter(p => p._bridge !== null).length; }

  select(filters = {}) {
    const isExp = (p) => p.id.includes('-exp-');

    let available = this.proxies.filter(p => p.active && p._socks5 !== null);
    if (filters.type)     available = available.filter(p => p.type     === filters.type);
    if (filters.region)   available = available.filter(p => p.region   === filters.region);
    if (filters.protocol) available = available.filter(p => p.protocol === filters.protocol);
    if (filters.experimental === true)  available = available.filter(p => isExp(p));
    if (filters.experimental === false) available = available.filter(p => !isExp(p));
    if (available.length === 0) return null;

    switch (this.strategy) {
      case 'random':
        return available[Math.floor(Math.random() * available.length)];
      case 'least-used':
        return available.reduce((a, b) => (a.useCount <= b.useCount ? a : b));
      case 'round-robin':
      default: {
        const start = this._rrIndex;
        for (let i = 0; i < this.proxies.length; i++) {
          const idx   = (start + i) % this.proxies.length;
          const proxy = this.proxies[idx];
          if (proxy.active && proxy._socks5 &&
              (!filters.type   || proxy.type   === filters.type) &&
              (!filters.region || proxy.region === filters.region) &&
              (filters.experimental === undefined || filters.experimental === isExp(proxy))) {
            this._rrIndex = (idx + 1) % this.proxies.length;
            return proxy;
          }
        }
        return null;
      }
    }
  }

  markSuccess(proxy) {
    proxy.useCount++;
    proxy.failCount   = 0;
    proxy.active      = true;
    proxy._disabledAt = null;
  }

  markFailure(proxy) {
    proxy.failCount++;
    if (proxy.failCount >= 10) {
      proxy.active      = false;
      proxy._disabledAt = Date.now();
      console.warn(`[ProxyPool] Proxy ${proxy.id} disabled after ${proxy.failCount} failures (will retry in 2min)`);
    }
  }

  reEnable(proxy) {
    proxy.active      = true;
    proxy.failCount   = 0;
    proxy._disabledAt = null;
  }

  reEnableAll() {
    let count = 0;
    for (const proxy of this.proxies) {
      if (!proxy.active && proxy._socks5) {
        proxy.active      = true;
        proxy.failCount   = 0;
        proxy._disabledAt = null;
        count++;
      }
    }
    console.log(`[ProxyPool] Re-enabled all ${count} disabled proxies`);
    return count;
  }

  add(proxy) {
    this.proxies.push({
      ...proxy,
      id:          proxy.id || `proxy-${this.proxies.length}`,
      protocol:    proxy.protocol || 'socks5',
      type:        proxy.type || 'datacenter',
      region:      proxy.region || 'unknown',
      useCount:    0,
      failCount:   0,
      active:      true,
      _bridge:     null,
      _socks5:     null,
      _disabledAt: null,
    });
  }

  async destroy() {
    clearInterval(this._reEnableInterval);
    for (const proxy of this.proxies) {
      if (proxy._bridge) await proxy._bridge.stop();
    }
  }

  stats() {
    return this.proxies.map(p => ({
      id:        p.id,
      protocol:  p.protocol,
      host:      p.host,
      port:      p.port,
      type:      p.type,
      region:    p.region,
      active:    p.active,
      useCount:  p.useCount,
      failCount: p.failCount,
      bridged:   p._bridge !== null,
    }));
  }
}

module.exports = ProxyPool;
