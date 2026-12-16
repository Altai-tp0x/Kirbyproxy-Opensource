class MinecraftPacket {

  static readVarInt(buf, offset = 0) {
    let value = 0;
    let shift = 0;
    let bytesRead = 0;

    while (offset + bytesRead < buf.length) {
      const byte = buf[offset + bytesRead];
      bytesRead++;
      value |= (byte & 0x7f) << shift;
      shift += 7;
      if ((byte & 0x80) === 0) break;
      if (shift >= 35) throw new Error('VarInt too big');
    }

    return { value, bytesRead };
  }

  static writeVarInt(value) {
    const bytes = [];
    value = value >>> 0; // treat as unsigned
    do {
      let byte = value & 0x7f;
      value >>>= 7;
      if (value !== 0) byte |= 0x80;
      bytes.push(byte);
    } while (value !== 0);
    return Buffer.from(bytes);
  }

  static writeString(str) {
    const strBuf = Buffer.from(str, 'utf8');
    return Buffer.concat([MinecraftPacket.writeVarInt(strBuf.length), strBuf]);
  }

  static readString(buf, offset) {
    const { value: length, bytesRead } = MinecraftPacket.readVarInt(buf, offset);
    const str = buf.toString('utf8', offset + bytesRead, offset + bytesRead + length);
    return { value: str, bytesRead: bytesRead + length };
  }

  static makePacket(packetId, data) {
    const idBuf = MinecraftPacket.writeVarInt(packetId);
    const body = Buffer.concat([idBuf, data]);
    const lenBuf = MinecraftPacket.writeVarInt(body.length);
    return Buffer.concat([lenBuf, body]);
  }

  static parsePacket(buf, offset = 0) {
    if (buf.length <= offset) return null;

    const lenResult = MinecraftPacket.readVarInt(buf, offset);
    const totalBytes = lenResult.bytesRead + lenResult.value;

    if (buf.length < offset + totalBytes) return null; // need more data

    const packetBuf = buf.slice(offset + lenResult.bytesRead, offset + totalBytes);
    const idResult = MinecraftPacket.readVarInt(packetBuf, 0);

    return {
      length: lenResult.value,
      packetId: idResult.value,
      data: packetBuf.slice(idResult.bytesRead),
      totalBytes,
    };
  }
}

module.exports = MinecraftPacket;
