const net = require('net');

class HttpToSocks5Bridge {
  constructor(httpProxy, localPort = 0) {
    this.proxy     = httpProxy;
    this.localPort = localPort;
    this.server    = null;
  }

  start() {
    return new Promise((resolve, reject) => {
      this.server = net.createServer((client) => this._handleSocks5Client(client));
      this.server.on('error', reject);
      this.server.listen(this.localPort, '127.0.0.1', () => {
        this.localPort = this.server.address().port;
        resolve(this.localPort);
      });
    });
  }

  stop() {
    return new Promise((resolve) => {
      if (this.server) this.server.close(resolve);
      else resolve();
    });
  }

  asSocks5() {
    if (!this.server) throw new Error('Bridge not started yet.');
    return { host: '127.0.0.1', port: this.localPort };
  }

  _handleSocks5Client(client) {
    let buf  = Buffer.alloc(0);
    let step = 'greeting';

    client.on('error', () => { if (!client.destroyed) client.destroy(); });

    client.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);

      if (step === 'greeting') {
        if (buf.length < 2) return;
        const nMethods = buf[1];
        if (buf.length < 2 + nMethods) return;
        client.write(Buffer.from([0x05, 0x00]));
        buf  = buf.slice(2 + nMethods);
        step = 'request';
      }

      if (step === 'request') {
        if (buf.length < 4) return;

        const cmd  = buf[1];
        const atyp = buf[3];

        if (cmd !== 0x01) {
          client.write(Buffer.from([0x05, 0x07, 0x00, 0x01, 0,0,0,0, 0,0]));
          client.destroy();
          return;
        }

        let offset = 4, host;

        if (atyp === 0x01) {
          if (buf.length < offset + 6) return;
          host = `${buf[offset]}.${buf[offset+1]}.${buf[offset+2]}.${buf[offset+3]}`;
          offset += 4;
        } else if (atyp === 0x03) {
          const len = buf[offset++];
          if (buf.length < offset + len + 2) return;
          host = buf.toString('utf8', offset, offset + len);
          offset += len;
        } else if (atyp === 0x04) {
          if (buf.length < offset + 18) return;
          const parts = [];
          for (let i = 0; i < 16; i += 2) parts.push(buf.readUInt16BE(offset + i).toString(16));
          host = parts.join(':');
          offset += 16;
        } else {
          client.write(Buffer.from([0x05, 0x08, 0x00, 0x01, 0,0,0,0, 0,0]));
          client.destroy();
          return;
        }

        const port     = buf.readUInt16BE(offset);
        const leftover = buf.slice(offset + 2);
        buf  = Buffer.alloc(0);
        step = 'connecting';

        this._connectViaHttp(client, host, port, leftover);
      }
    });
  }



  _connectViaHttp(client, targetHost, targetPort, leftoverBuf) {
    const proxySocket = net.createConnection(this.proxy.port, this.proxy.host);
    proxySocket.setTimeout(10000);

    let settled = false;

    const fail = (reason) => {
      if (settled) return;
      settled = true;

      if (this.proxy.onError) {
        this.proxy.onError(reason);
      }

      if (!client.destroyed) {
        try { client.write(Buffer.from([0x05, 0x04, 0x00, 0x01, 0,0,0,0, 0,0])); } catch (_) {}
        client.destroy();
      }
      if (!proxySocket.destroyed) proxySocket.destroy();
    };

    proxySocket.on('error',   (err) => fail(`HTTP proxy error: ${err.message}`));
    proxySocket.on('timeout', ()    => fail('HTTP proxy timeout'));

    proxySocket.on('close',   ()    => { if (!settled) fail('HTTP proxy closed connection prematurely'); });

    proxySocket.once('connect', () => {
      let req  = `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\n`;
          req += `Host: ${targetHost}:${targetPort}\r\n`;
          req += `Proxy-Connection: Keep-Alive\r\n`;
          req += `User-Agent: Mozilla/5.0\r\n`;

      if (this.proxy.username && this.proxy.password) {
        const creds = Buffer.from(`${this.proxy.username}:${this.proxy.password}`).toString('base64');
        req += `Proxy-Authorization: Basic ${creds}\r\n`;
      }
      req += '\r\n';
      proxySocket.write(req);
    });


    let httpBuf = Buffer.alloc(0);

    proxySocket.on('data', (chunk) => {
      if (settled) return;
      httpBuf = Buffer.concat([httpBuf, chunk]);

      const headerEnd = httpBuf.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;

      const statusLine = httpBuf.toString('ascii', 0, headerEnd).split('\r\n')[0];
      const rest       = httpBuf.slice(headerEnd + 4);
      const match      = statusLine.match(/^HTTP\/\d\.\d\s+(\d+)/);

      if (!match || match[1] !== '200') {
        fail(`HTTP CONNECT failed: ${statusLine}`);
        return;
      }

      settled = true;

      client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0,0,0,0, 0,0]));

      if (leftoverBuf.length > 0) proxySocket.write(leftoverBuf);
      if (rest.length > 0)        client.write(rest);


      proxySocket.removeAllListeners('data');
      proxySocket.removeAllListeners('close');
      proxySocket.setTimeout(0);

      client.pipe(proxySocket);
      proxySocket.pipe(client);

      client.on('error',      () => { if (!proxySocket.destroyed) proxySocket.destroy(); });
      proxySocket.on('error', () => { if (!client.destroyed)      client.destroy(); });
      client.on('close',      () => { if (!proxySocket.destroyed) proxySocket.destroy(); });
      proxySocket.on('close', () => { if (!client.destroyed)      client.destroy(); });
    });
  }
}

module.exports = HttpToSocks5Bridge;
