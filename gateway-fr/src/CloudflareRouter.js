const https = require('https');

class CloudflareRouter {
  /**
   * @param {Object} config
   * @param {string} config.apiToken    
   * @param {string} config.zoneId       
   * @param {string} config.baseDomain   
   * @param {string} config.targetIp     
   * @param {number} config.targetPort   
   * @param {number} config.subdomainLen 
   * @param {number} config.ttl          
   */
  constructor(config) {
    this.apiToken     = config.apiToken;
    this.zoneId       = config.zoneId;
    this.baseDomain   = config.baseDomain   || 'example.com';
    this.targetIp     = config.targetIp;
    this.targetPort   = config.targetPort   || 1234;
    this.subdomainLen = config.subdomainLen || 16;
    this.ttl          = config.ttl          || 60;


    this.routes = new Map();
  }

  async generateRoute() {
    const subdomain = this._randomSubdomain();
    const hostname  = `${subdomain}.${this.baseDomain}`;

    const record = await this._createDnsRecord(subdomain);

    this.routes.set(subdomain, {
      recordId:  record.id,
      hostname,
      createdAt: Date.now(),
    });

    console.log(`[CF] Created route: ${hostname}:${this.targetPort} → ${this.targetIp}`);
    return { subdomain, hostname, port: this.targetPort };
  }

  async deleteRoute(subdomain) {
    const route = this.routes.get(subdomain);
    if (!route) throw new Error(`No route found for subdomain: ${subdomain}`);

    await this._deleteDnsRecord(route.recordId);
    this.routes.delete(subdomain);

    console.log(`[CF] Deleted route: ${route.hostname}`);
  }

  listRoutes() {
    return Array.from(this.routes.entries()).map(([subdomain, info]) => ({
      subdomain,
      hostname:  info.hostname,
      port:      this.targetPort,
      createdAt: new Date(info.createdAt).toISOString(),
    }));
  }

  async pruneOldRoutes(maxAgeMs = 24 * 60 * 60 * 1000) {
    const now = Date.now();
    const expired = [];

    for (const [subdomain, info] of this.routes.entries()) {
      if (now - info.createdAt > maxAgeMs) {
        expired.push(subdomain);
      }
    }

    for (const subdomain of expired) {
      try {
        await this.deleteRoute(subdomain);
        console.log(`[CF] Pruned expired route: ${subdomain}.${this.baseDomain}`);
      } catch (err) {
        console.error(`[CF] Failed to prune ${subdomain}:`, err.message);
      }
    }

    return expired.length;
  }

  _randomSubdomain() {
    const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
    let result = '';
    for (let i = 0; i < this.subdomainLen; i++) {
      result += chars[Math.floor(Math.random() * chars.length)];
    }
    return result;
  }

  async _createDnsRecord(subdomain) {
    const body = JSON.stringify({
      type:    'A',
      name:    `${subdomain}.${this.baseDomain}`,
      content: this.targetIp,
      ttl:     this.ttl,
      proxied: false,  
    });

    return this._cfRequest('POST', `/zones/${this.zoneId}/dns_records`, body);
  }

  async _deleteDnsRecord(recordId) {
    return this._cfRequest('DELETE', `/zones/${this.zoneId}/dns_records/${recordId}`);
  }

  _cfRequest(method, path, body = null) {
    return new Promise((resolve, reject) => {
      const options = {
        hostname: 'api.cloudflare.com',
        path:     `/client/v4${path}`,
        method,
        headers: {
          'Authorization': `Bearer ${this.apiToken}`,
          'Content-Type':  'application/json',
        },
      };

      const req = https.request(options, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
          if (method === 'DELETE' && res.statusCode === 200) {
            return resolve({ deleted: true });
          }

          try {
            const json = JSON.parse(data);
            if (!json.success) {
              const errors = (json.errors || []).map(e => e.message).join(', ');
              return reject(new Error(`Cloudflare API error: ${errors}`));
            }
            resolve(json.result);
          } catch (e) {
            reject(new Error(`Failed to parse Cloudflare response: ${data}`));
          }
        });
      });

      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });
  }
}

module.exports = CloudflareRouter;
