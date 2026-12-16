// Native Zero-Dependency RFC 6455 WebSocket Hub for Chrome MV3 Keep-Alive & Instant Push
import crypto from 'node:crypto';

export class WebSocketHub {
  constructor() {
    this.clients = new Set();
    this.messageListeners = new Set();
    this.heartbeatInterval = null;
  }

  onMessage(listener) {
    if (typeof listener === 'function') this.messageListeners.add(listener);
    return () => this.messageListeners.delete(listener);
  }

  startHeartbeat(intervalMs = 20000) {
    if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
    this.heartbeatInterval = setInterval(() => {
      // 20s ping resets Chrome 116+ MV3 Service Worker 30s idle timer!
      this.broadcast({ type: 'ping', ts: Date.now() });
    }, intervalMs);
    if (this.heartbeatInterval.unref) this.heartbeatInterval.unref();
  }

  stop() {
    if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
    for (const client of this.clients) {
      try { client.socket.destroy(); } catch {}
    }
    this.clients.clear();
  }

  handleUpgrade(req, socket, head) {
    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.destroy();
      return null;
    }

    const accept = crypto
      .createHash('sha1')
      .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');

    const headers = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '\r\n'
    ];

    socket.write(headers.join('\r\n'));

    const client = {
      id: crypto.randomUUID(),
      socket,
      connectedAt: Date.now()
    };
    this.clients.add(client);
    console.log(`[WS Hub] Chrome Extension connected via WebSocket (active clients: ${this.clients.size})`);

    let buffer = Buffer.alloc(0);

    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        const frame = this.decodeFrame(buffer);
        if (!frame) break;
        buffer = buffer.subarray(frame.totalLen);

        if (frame.opcode === 0x8) {
          socket.destroy();
          break;
        } else if (frame.opcode === 0x9) {
          this.sendFrame(socket, 0xA, frame.payload);
        } else if (frame.opcode === 0x1) {
          try {
            const data = JSON.parse(frame.payload);
            if (data.type === 'pong') {
              client.lastPong = Date.now();
            }
            for (const fn of this.messageListeners) {
              try { fn(data, client); } catch {}
            }
          } catch {}
        }
      }
    });

    socket.on('close', () => {
      this.clients.delete(client);
      console.log(`[WS Hub] Client disconnected (active clients: ${this.clients.size})`);
    });

    socket.on('error', () => {
      try { socket.destroy(); } catch {}
      this.clients.delete(client);
    });

    return client;
  }

  send(client, message) {
    if (!client || client.socket.destroyed) return;
    const text = typeof message === 'string' ? message : JSON.stringify(message);
    this.sendFrame(client.socket, 0x1, text);
  }

  broadcast(message) {
    const text = typeof message === 'string' ? message : JSON.stringify(message);
    for (const client of this.clients) {
      if (!client.socket.destroyed) {
        this.sendFrame(client.socket, 0x1, text);
      }
    }
  }

  sendFrame(socket, opcode, textOrBuf) {
    try {
      const payload = Buffer.isBuffer(textOrBuf) ? textOrBuf : Buffer.from(textOrBuf, 'utf8');
      const len = payload.length;
      let header;
      if (len < 126) {
        header = Buffer.from([0x80 | opcode, len]);
      } else if (len < 65536) {
        header = Buffer.alloc(4);
        header[0] = 0x80 | opcode;
        header[1] = 126;
        header.writeUInt16BE(len, 2);
      } else {
        header = Buffer.alloc(10);
        header[0] = 0x80 | opcode;
        header[1] = 127;
        header.writeBigUInt64BE(BigInt(len), 2);
      }
      socket.write(Buffer.concat([header, payload]));
    } catch {}
  }

  decodeFrame(buf) {
    if (buf.length < 2) return null;
    const opcode = buf[0] & 0x0f;
    const isMasked = (buf[1] & 0x80) !== 0;
    let len = buf[1] & 0x7f;
    let offset = 2;

    if (len === 126) {
      if (buf.length < 4) return null;
      len = buf.readUInt16BE(offset);
      offset += 2;
    } else if (len === 127) {
      if (buf.length < 10) return null;
      len = Number(buf.readBigUInt64BE(offset));
      offset += 8;
    }

    let maskKey = null;
    if (isMasked) {
      if (buf.length < offset + 4) return null;
      maskKey = buf.subarray(offset, offset + 4);
      offset += 4;
    }

    if (buf.length < offset + len) return null;

    const payload = buf.subarray(offset, offset + len);
    if (isMasked && maskKey) {
      for (let i = 0; i < payload.length; i++) {
        payload[i] ^= maskKey[i % 4];
      }
    }

    return {
      opcode,
      payload: opcode === 0x1 ? payload.toString('utf8') : payload,
      totalLen: offset + len
    };
  }
}
