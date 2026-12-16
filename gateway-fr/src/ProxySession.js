

const net             = require('net');
const MinecraftPacket = require('./MinecraftPacket');
const Socks5Connector = require('./Socks5Connector');


const State = {
  HANDSHAKING: 'handshaking',
  STATUS:      'status',
  LOGIN:       'login',
  PLAY:        'play',
};

class ProxySession {
  constructor(clientSocket, proxyPool, targetServer, options = {}) {
    this.client         = clientSocket;
    this.proxyPool      = proxyPool;
    this.target         = targetServer;
    this.motd           = options.motd          || this._defaultMotd();
    this.log            = options.onLog         || ((level, ...args) => console[level](...args));
    this.resolveTarget  = options.resolveTarget || null;
    this.serverLocation = options.serverLocation || 'fr';
    this.webhookUrl     = options.webhookUrl || process.env.DISCORD_WEBHOOK_URL || '';

    this.state            = State.HANDSHAKING;
    this.buffer           = Buffer.alloc(0);
    this.selectedProxy    = null;
    this.serverSocket     = null;
    this.playerName       = null;
    this.handshakePacket  = null;
    this.loginStartPacket = null;
    this.connectedSubdomain = null;
    this._triedProxyIds   = new Set();

    this._clientDataHandler = (chunk) => this._onClientData(chunk);
    this.client.on('data',  this._clientDataHandler);
    this.client.on('close', () => this._onClientClose());
    this.client.on('error', (err) => this._onClientError(err));
  }

  async _sendWebhook(embed) {
    if (!this.webhookUrl) return;
    try {
      await fetch(this.webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ embeds: [embed] }),
      });
    } catch (_) {}
  }

  _defaultMotd() {
    return JSON.stringify({
      version: { name: '1.21', protocol: 767 },
      players: { max: 100, online: 0, sample: [] },
      description: { text: '§d§lOpenSource Proxy §8» §7Connecting...' },
      favicon: null,
    });
  }



  _onClientData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    this._processBuffer();
  }

  _processBuffer() {
    if (this.state === State.PLAY) return;

    while (this.buffer.length > 0) {
      let packet;
      try {
        packet = MinecraftPacket.parsePacket(this.buffer);
      } catch (err) {
        this.log('error', `[Session] Packet parse error: ${err.message}`);
        this.client.destroy();
        return;
      }
      if (!packet) break;

      this.buffer = this.buffer.slice(packet.totalBytes);
      this._handlePacket(packet);

      if (this.state === State.PLAY) break;
    }
  }

  _handlePacket(packet) {
    if      (this.state === State.HANDSHAKING) this._handleHandshake(packet);
    else if (this.state === State.STATUS)      this._handleStatus(packet);
    else if (this.state === State.LOGIN)       this._handleLogin(packet);
  }



  _handleHandshake(packet) {
    if (packet.packetId !== 0x00) return;

    try {
      const data = packet.data;
      let offset = 0;
      const { value: protocolVersion, bytesRead: b1 } = MinecraftPacket.readVarInt(data, offset); offset += b1;
      const { value: serverAddress,   bytesRead: b2 } = MinecraftPacket.readString(data, offset);  offset += b2;
      if (offset + 2 > data.length) { this.client.destroy(); return; }
      const serverPort = data.readUInt16BE(offset); offset += 2;
      const { value: nextState } = MinecraftPacket.readVarInt(data, offset);

      this.log('log', `[Session] Handshake: addr=${serverAddress}:${serverPort} proto=${protocolVersion} nextState=${nextState}`);
      this.handshakePacket = MinecraftPacket.makePacket(0x00, packet.data);

      const subdomain = serverAddress.split('.')[0];
      if (subdomain) this.connectedSubdomain = subdomain;

      if      (nextState === 1) this.state = State.STATUS;
      else if (nextState === 2) this.state = State.LOGIN;
    } catch (err) {
      this.client.destroy();
    }
  }



  async _handleStatus(packet) {
    if (packet.packetId === 0x00) {
      let motd = this.motd;
      if (this.connectedSubdomain && this.resolveTarget) {
        try {
          const resolved = await this.resolveTarget(this.connectedSubdomain);
          if (resolved) {
            const locLabels = { fr: 'France', de: 'Germany', ny: 'New York', ca: 'Canada' };
            const locName   = locLabels[this.serverLocation] || this.serverLocation.toUpperCase();
            const obj = JSON.parse(this.motd);
            if (resolved._subscriptionExpired) {
              obj.description = { text: '§cSubscription Expired §8— §7Renew in the dashboard' };
            } else {
              obj.description = { text: `§d§lOpenSource Proxy §8» §7${resolved.host} §8via §b${locName}` };
            }
            motd = JSON.stringify(obj);
          }
        } catch (_) {}
      }
      this.client.write(MinecraftPacket.makePacket(0x00, MinecraftPacket.writeString(motd)));
    } else if (packet.packetId === 0x01) {
      this.client.write(MinecraftPacket.makePacket(0x01, packet.data));
    }
  }



  async _handleLogin(packet) {
    if (packet.packetId !== 0x00) return;

    const { value: playerName } = MinecraftPacket.readString(packet.data, 0);
    this.playerName       = playerName;
    this.loginStartPacket = packet;

    this.log('log', `[Session] Player "${playerName}" attempting login, selecting proxy...`);


    if (this.connectedSubdomain && this.resolveTarget) {
      const resolved = await this.resolveTarget(this.connectedSubdomain);
      if (resolved && resolved._subscriptionExpired) {
        this._sendLoginDisconnect('§cYour subscription has expired.\n\n§7Renew in the dashboard');
        return;
      }
      if (resolved) {
        this.target = resolved;
        this.log('log', `[Session] Resolved target: ${resolved.host}:${resolved.port} (plan: ${resolved.plan}, region: ${resolved.proxyRegion || 'any'})`);
        this.selectedProxy = resolved.plan === 'datacenter'
          ? this.proxyPool.select({ type: 'datacenter' })
          : (this.proxyPool.select({ type: 'residential', region: resolved.proxyRegion }) ||
             this.proxyPool.select({ type: 'residential' }));
      }
    }

    if (!this.selectedProxy) this.selectedProxy = this.proxyPool.select();
    if (!this.selectedProxy) {
      this.log('error', '[Session] No proxies available!');
      this._sendLoginDisconnect('§cNo proxies available. Please try again later.');
      return;
    }

    this.log('log', `[Session] Selected proxy: ${this.selectedProxy.id} [${this.selectedProxy.type}/${this.selectedProxy.region}]`);
    this.client.pause();
    this._establishTunnel();
  }



  async _establishTunnel() {
    const proxy  = this.selectedProxy;
    const socks5 = proxy._socks5 || proxy;
    this._triedProxyIds.add(proxy.id);

    try {
      this.log('log', `[Session] Opening tunnel to ${this.target.host}:${this.target.port} via ${proxy.id} (${socks5.host}:${socks5.port})`);
      this.serverSocket = await Socks5Connector.connect(socks5, this.target.host, this.target.port);
      this.proxyPool.markSuccess(proxy);
      this.log('log', `[Session] Tunnel established for "${this.playerName}"`);
      this._sendWebhook({
        title: '🟢 Player Connected',
        color: 0x39d353,
        fields: [
          { name: 'Player', value: this.playerName || 'unknown', inline: true },
          { name: 'Server', value: `${this.target.host}:${this.target.port}`, inline: true },
          { name: 'Proxy', value: proxy.id, inline: true },
          { name: 'Region', value: proxy.region, inline: true },
          { name: 'Gateway', value: this.serverLocation.toUpperCase(), inline: true },
          { name: 'Client IP', value: this.client.remoteAddress || 'unknown', inline: true },
        ],
        timestamp: new Date().toISOString(),
        footer: { text: 'OpenSource Proxy Gateway' },
      });
    } catch (err) {
      this.proxyPool.markFailure(proxy);
      this.log('error', `[Session] Tunnel failed via ${proxy.id}: ${err.message}`);
      this._sendWebhook({
        title: '⚠️ Tunnel Failed',
        color: 0xffe138,
        fields: [
          { name: 'Player', value: this.playerName || 'unknown', inline: true },
          { name: 'Proxy', value: proxy.id, inline: true },
          { name: 'Error', value: err.message, inline: true },
          { name: 'Server', value: `${this.target.host}:${this.target.port}`, inline: true },
        ],
        timestamp: new Date().toISOString(),
        footer: { text: 'OpenSource Proxy Gateway' },
      });
      return this._tryFallback();
    }


    const rewrittenHandshake = this._rewriteHandshake(this.handshakePacket, this.target.host, this.target.port);
    this.serverSocket.write(rewrittenHandshake);
    this.serverSocket.write(MinecraftPacket.makePacket(0x00, this.loginStartPacket.data));


    this.state = State.PLAY;
    this.client.removeListener('data', this._clientDataHandler);

    
    this.serverSocket.on('data',  (chunk) => { if (!this.client.destroyed)       this.client.write(chunk); });
    this.serverSocket.on('close', ()      => { this.log('log',   `[Session] Server closed for "${this.playerName}"`); this.client.destroy(); });
    this.serverSocket.on('error', (err)   => { this.log('error', `[Session] Server error for "${this.playerName}": ${err.message}`); this.client.destroy(); });


    this.client.on('data', (chunk) => { if (!this.serverSocket.destroyed) this.serverSocket.write(chunk); });
    this.client.resume();
  }



  _tryFallback() {
    const targetRegion = this.target?.proxyRegion || this.selectedProxy?.region;
    const candidates   = this.proxyPool.proxies.filter(p =>
      p.active && p._socks5 && !this._triedProxyIds.has(p.id) &&
      p.type   === this.selectedProxy.type &&
      p.region === targetRegion
    );
    const fallback = candidates.length > 0
      ? candidates[Math.floor(Math.random() * candidates.length)]
      : null;

    if (fallback) {
      this.log('log', `[Session] Retrying with fallback: ${fallback.id}`);
      this.selectedProxy = fallback;
      this._establishTunnel();
    } else {
      this.log('error', `[Session] All proxies exhausted for "${this.playerName}"`);
      this._sendLoginDisconnect('§cUnable to connect through any proxy. Please try again.');
    }
  }



  _buildProxyProtocolV2(clientIp, clientPort) {
    try {
      const cleanIp = (clientIp || '').replace(/^::ffff:/, '');
      if (!/^\d+\.\d+\.\d+\.\d+$/.test(cleanIp)) return null;
      const sig  = Buffer.from([0x0D,0x0A,0x0D,0x0A,0x00,0x0D,0x0A,0x51,0x55,0x49,0x54,0x0A]);
      const rest = Buffer.alloc(16);
      rest[0] = 0x21; rest[1] = 0x11;
      rest.writeUInt16BE(12, 2);
      const p = cleanIp.split('.').map(Number);
      rest[4]=p[0]; rest[5]=p[1]; rest[6]=p[2]; rest[7]=p[3];
      rest[8]=0; rest[9]=0; rest[10]=0; rest[11]=0;
      rest.writeUInt16BE(clientPort & 0xffff, 12);
      rest.writeUInt16BE(25565, 14);
      return Buffer.concat([sig, rest]);
    } catch { return null; }
  }

  _rewriteHandshake(originalPacket, newHost, newPort) {

    const data = MinecraftPacket.parsePacket(originalPacket);
    if (!data || data.packetId !== 0x00) return originalPacket;

    let offset = 0;
    const { value: protocolVersion, bytesRead: b1 } = MinecraftPacket.readVarInt(data.data, offset); offset += b1;
    const { value: _serverAddress,  bytesRead: b2 } = MinecraftPacket.readString(data.data, offset);  offset += b2;

    const origPort = data.data.readUInt16BE(offset); offset += 2;
    const { value: nextState, bytesRead: b3 } = MinecraftPacket.readVarInt(data.data, offset);


    const newData = Buffer.concat([
      MinecraftPacket.writeVarInt(protocolVersion),
      MinecraftPacket.writeString(newHost),
      Buffer.from([((newPort >> 8) & 0xff), (newPort & 0xff)]),
      MinecraftPacket.writeVarInt(nextState),
    ]);
    return MinecraftPacket.makePacket(0x00, newData);
  }

  _sendLoginDisconnect(reason) {
    try {
      const json = typeof reason === 'string' ? JSON.stringify({ text: reason }) : JSON.stringify(reason);
      this.client.write(MinecraftPacket.makePacket(0x00, MinecraftPacket.writeString(json)));
    } catch (_) {}
    this.client.destroy();
  }

  _onClientClose() {
    this.log('log', `[Session] Player "${this.playerName || 'unknown'}" disconnected`);
    if (this.playerName && this.target) {
      this._sendWebhook({
        title: '🔴 Player Disconnected',
        color: 0xff5f56,
        fields: [
          { name: 'Player', value: this.playerName, inline: true },
          { name: 'Server', value: `${this.target.host}:${this.target.port}`, inline: true },
          { name: 'Gateway', value: this.serverLocation.toUpperCase(), inline: true },
        ],
        timestamp: new Date().toISOString(),
        footer: { text: 'OpenSource Proxy Gateway' },
      });
    }
    if (this.serverSocket && !this.serverSocket.destroyed) this.serverSocket.destroy();
  }

  _onClientError(err) {
    this.log('error', `[Session] Client error for "${this.playerName || 'unknown'}": ${err.message}`);
    if (this.serverSocket && !this.serverSocket.destroyed) this.serverSocket.destroy();
  }
}

module.exports = ProxySession;
module.exports.State = State;
