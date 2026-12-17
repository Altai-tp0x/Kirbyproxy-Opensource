const net = require('net');

class Socks5Connector {

  static connect(proxy, targetHost, targetPort) {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(proxy.port, proxy.host);
      socket.setTimeout(10000);

      const useAuth = !!(proxy.username && proxy.password);

      const greeting = useAuth
        ? Buffer.from([0x05, 0x02, 0x00, 0x02])
        : Buffer.from([0x05, 0x01, 0x00]);

      let step = 'greeting';

      socket.on('error', reject);
      socket.on('timeout', () => reject(new Error('SOCKS5 connection timed out')));

      socket.once('connect', () => {
        socket.write(greeting);
      });

      socket.on('data', (chunk) => {
        if (step === 'greeting') {

          if (chunk.length < 2 || chunk[0] !== 0x05) {
            return reject(new Error('Invalid SOCKS5 greeting response'));
          }

          const method = chunk[1];

          if (method === 0xff) {
            return reject(new Error('SOCKS5: No acceptable authentication methods'));
          }

          if (method === 0x02) {

            if (!proxy.username || !proxy.password) {
              return reject(new Error('SOCKS5 proxy requires authentication'));
            }
            const userBuf = Buffer.from(proxy.username, 'utf8');
            const passBuf = Buffer.from(proxy.password, 'utf8');
            const authPacket = Buffer.concat([
              Buffer.from([0x01]), 
              Buffer.from([userBuf.length]),
              userBuf,
              Buffer.from([passBuf.length]),
              passBuf,
            ]);
            step = 'auth';
            socket.write(authPacket);
          } else if (method === 0x00) {

            step = 'request';
            sendConnectRequest();
          } else {
            return reject(new Error(`SOCKS5: Unsupported method ${method}`));
          }
        } else if (step === 'auth') {

          if (chunk.length < 2 || chunk[1] !== 0x00) {
            return reject(new Error('SOCKS5 authentication failed'));
          }
          step = 'request';
          sendConnectRequest();
        } else if (step === 'request') {

          if (chunk.length < 2 || chunk[0] !== 0x05) {
            return reject(new Error('Invalid SOCKS5 connect response'));
          }

          const reply = chunk[1];
          if (reply !== 0x00) {
            const errors = {
              0x01: 'General SOCKS server failure',
              0x02: 'Connection not allowed by ruleset',
              0x03: 'Network unreachable',
              0x04: 'Host unreachable',
              0x05: 'Connection refused',
              0x06: 'TTL expired',
              0x07: 'Command not supported',
              0x08: 'Address type not supported',
            };
            return reject(new Error(`SOCKS5 error: ${errors[reply] || `Unknown error ${reply}`}`));
          }


          socket.removeAllListeners('data');
          socket.setTimeout(0);
          resolve(socket);
        }
      });

      function sendConnectRequest() {
        const hostBuf = Buffer.from(targetHost, 'utf8');
        const request = Buffer.concat([
          Buffer.from([
            0x05, 
            0x01, 
            0x00,
            0x03, 
            hostBuf.length,
          ]),
          hostBuf, 
          Buffer.from([(targetPort >> 8) & 0xff, targetPort & 0xff]), 
        ]);
        socket.write(request);
      }
    });
  }
}

module.exports = Socks5Connector;
