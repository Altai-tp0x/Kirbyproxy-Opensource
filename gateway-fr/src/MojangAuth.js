
const crypto = require('crypto');
const https  = require('https');

class MojangAuth {

  static generateServerKeys() {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 1024,
      publicKeyEncoding:  { type: 'spki',  format: 'der' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const verifyToken = crypto.randomBytes(4);
    return { publicKey, privateKey, verifyToken };
  }

  static rsaDecrypt(privateKeyPem, encryptedBuf) {
    return crypto.privateDecrypt(
      { key: privateKeyPem, padding: crypto.constants.RSA_PKCS1_PADDING },
      encryptedBuf
    );
  }

  static mcHexDigest(serverId, sharedSecret, serverPublicKeyDer) {
    const hash = crypto.createHash('sha1');
    hash.update(Buffer.from(serverId, 'utf8'));
    hash.update(sharedSecret);
    hash.update(serverPublicKeyDer);
    const digest = hash.digest();

    const negative = (digest[0] & 0x80) !== 0;
    if (negative) {
      // Two's complement
      let carry = true;
      for (let i = digest.length - 1; i >= 0; i--) {
        const val = (~digest[i] & 0xff) + (carry ? 1 : 0);
        digest[i] = val & 0xff;
        carry = val > 0xff;
      }
      return '-' + digest.toString('hex').replace(/^0+/, '');
    }
    return digest.toString('hex').replace(/^0+/, '');
  }


  static async hasJoined(username, serverHash, clientIp = null) {
    return new Promise((resolve) => {
      let url = `https://sessionserver.mojang.com/session/minecraft/hasJoined?username=${encodeURIComponent(username)}&serverId=${encodeURIComponent(serverHash)}`;
      if (clientIp) url += `&ip=${encodeURIComponent(clientIp)}`;

      https.get(url, (res) => {
        if (res.statusCode === 204 || res.statusCode === 403) {
          resolve(null);
          return;
        }
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
          try { resolve(JSON.parse(data)); }
          catch { resolve(null); }
        });
      }).on('error', () => resolve(null));
    });
  }


  static buildEncryptionRequest(serverId, publicKeyDer, verifyToken) {
    const MP = require('./MinecraftPacket');
    const serverIdBuf    = MP.writeString(serverId);
    const pubKeyLenBuf   = MP.writeVarInt(publicKeyDer.length);
    const verifyLenBuf   = MP.writeVarInt(verifyToken.length);
    // 1.20.2+ requires shouldAuthenticate boolean (0x01 = true) at end
    const shouldAuth     = Buffer.from([0x01]);
    const data = Buffer.concat([serverIdBuf, pubKeyLenBuf, publicKeyDer, verifyLenBuf, verifyToken, shouldAuth]);
    return MP.makePacket(0x01, data);
  }

  static parseEncryptionResponse(packetData) {
    const MP = require('./MinecraftPacket');
    let offset = 0;
    const { value: secretLen, bytesRead: b1 } = MP.readVarInt(packetData, offset);
    offset += b1;
    const encryptedSecret = packetData.slice(offset, offset + secretLen);
    offset += secretLen;
    const { value: tokenLen, bytesRead: b2 } = MP.readVarInt(packetData, offset);
    offset += b2;
    const encryptedVerifyToken = packetData.slice(offset, offset + tokenLen);
    return { encryptedSecret, encryptedVerifyToken };
  }

  static buildLoginSuccess(uuid, username, properties = []) {
    const MP = require('./MinecraftPacket');

    const uuidFormatted = uuid.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');

    const uuidBuf = Buffer.from(uuid.replace(/-/g, ''), 'hex');
    const nameBuf = MP.writeString(username);

    const propsBuf = MP.writeVarInt(properties.length);
    const data = Buffer.concat([uuidBuf, nameBuf, propsBuf]);
    return MP.makePacket(0x02, data);
  }


  static buildLoginDisconnect(reason) {
    const MP = require('./MinecraftPacket');
    const json = typeof reason === 'string' ? JSON.stringify({ text: reason }) : JSON.stringify(reason);
    return MP.makePacket(0x00, MP.writeString(json));
  }
}

module.exports = MojangAuth;
