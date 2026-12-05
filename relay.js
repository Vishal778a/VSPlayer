// Encrypted MQTT-over-WSS fallback transport & instant room-code verifier.
// Used for:
//   1. Automatically verifying whether a 6-letter room code is live as soon as it's typed.
//   2. Providing an automatic TLS (port 443) relay for sync, chat, and WebRTC signaling when
//      two phones on mobile data / strict Wi-Fi cannot establish a direct WebRTC DataChannel.
(function () {
  const BROKERS = [
    'wss://broker.emqx.io:8084/mqtt',
    'wss://broker.hivemq.com:8884/mqtt',
  ];
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  function encodeLen(n) {
    const out = [];
    do { let b = n % 128; n = Math.floor(n / 128); if (n > 0) b |= 128; out.push(b); } while (n > 0);
    return out;
  }

  async function shaHex(text) {
    const buf = await crypto.subtle.digest('SHA-256', enc.encode(text));
    return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
  }

  async function deriveKey(secret) {
    const raw = await crypto.subtle.digest('SHA-256', enc.encode('vs-e2ee:' + secret));
    return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  }

  async function seal(key, text) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(text)));
    const out = new Uint8Array(12 + ct.length);
    out.set(iv, 0); out.set(ct, 12);
    let bin = '';
    for (let i = 0; i < out.length; i++) bin += String.fromCharCode(out[i]);
    return btoa(bin);
  }

  async function unseal(key, b64) {
    const bin = atob(b64);
    const buf = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
    const iv = buf.subarray(0, 12), ct = buf.subarray(12);
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
    return dec.decode(pt);
  }

  class MqttClient {
    constructor() {
      this.ws = null;
      this.subs = new Map(); // topic -> fn(payloadText)
      this.buf = new Uint8Array(0);
      this.pingTimer = null;
      this.ready = false;
      this.closed = false;
      this.pktId = 1;
      this.onReady = () => {};
      this.onClose = () => {};
    }

    connect(brokerIdx = 0) {
      if (this.closed) return;
      const url = BROKERS[brokerIdx % BROKERS.length];
      let settled = false;
      const ws = this.ws = new WebSocket(url, ['mqtt']);
      ws.binaryType = 'arraybuffer';

      const failTimer = setTimeout(() => {
        if (!settled && !this.closed) {
          settled = true;
          try { ws.close(); } catch (_) {}
          this.connect(brokerIdx + 1);
        }
      }, 4000);

      ws.onopen = () => {
        const cid = 'vs_' + Math.random().toString(36).slice(2, 11);
        const cidBytes = enc.encode(cid);
        const vh = [0, 4, 77, 81, 84, 84, 4, 2, 0, 60];
        const pl = [cidBytes.length >> 8, cidBytes.length & 255, ...cidBytes];
        const rem = encodeLen(vh.length + pl.length);
        ws.send(new Uint8Array([0x10, ...rem, ...vh, ...pl]));
      };

      ws.onmessage = e => {
        const chunk = new Uint8Array(e.data);
        const merged = new Uint8Array(this.buf.length + chunk.length);
        merged.set(this.buf, 0); merged.set(chunk, this.buf.length);
        this.buf = merged;
        this._drain(() => {
          if (!settled) { settled = true; clearTimeout(failTimer); }
        });
      };

      ws.onerror = () => {
        if (!settled && !this.closed) {
          settled = true; clearTimeout(failTimer);
          try { ws.close(); } catch (_) {}
          this.connect(brokerIdx + 1);
        }
      };

      ws.onclose = () => {
        clearTimeout(failTimer);
        clearInterval(this.pingTimer);
        if (this.ws !== ws) return;
        const wasReady = this.ready;
        this.ready = false;
        if (!settled && !this.closed) {
          settled = true;
          setTimeout(() => this.connect(brokerIdx + 1), 800);
        } else if (wasReady && !this.closed) {
          this.onClose();
        }
      };
    }

    _drain(onConnack) {
      while (this.buf.length >= 2) {
        let mul = 1, rem = 0, i = 1, b = 0;
        do {
          if (i >= this.buf.length) return;
          b = this.buf[i++];
          rem += (b & 127) * mul;
          mul *= 128;
        } while (b & 128);
        const total = i + rem;
        if (this.buf.length < total) return;
        const pkt = this.buf.subarray(0, total);
        this.buf = this.buf.subarray(total);
        const type = pkt[0] >> 4;
        if (type === 2) { // CONNACK
          onConnack();
          if (pkt[3] === 0) {
            this.ready = true;
            for (const topic of this.subs.keys()) this._sendSub(topic);
            clearInterval(this.pingTimer);
            this.pingTimer = setInterval(() => {
              if (this.ws && this.ws.readyState === 1) this.ws.send(new Uint8Array([0xC0, 0x00]));
            }, 25000);
            this.onReady();
          }
        } else if (type === 3) { // PUBLISH
          const qos = (pkt[0] >> 1) & 3;
          let pos = i;
          const tLen = (pkt[pos] << 8) | pkt[pos + 1];
          pos += 2;
          const topic = dec.decode(pkt.subarray(pos, pos + tLen));
          pos += tLen;
          if (qos > 0) pos += 2;
          const body = dec.decode(pkt.subarray(pos));
          const fn = this.subs.get(topic);
          if (fn) fn(body);
        }
      }
    }

    _sendSub(topic) {
      if (!this.ws || this.ws.readyState !== 1) return;
      const tb = enc.encode(topic);
      const pid = this.pktId++ & 0xFFFF;
      const rem = encodeLen(2 + 2 + tb.length + 1);
      this.ws.send(new Uint8Array([0x82, ...rem, pid >> 8, pid & 255, tb.length >> 8, tb.length & 255, ...tb, 0]));
    }

    subscribe(topic, fn) {
      this.subs.set(topic, fn);
      if (this.ready) this._sendSub(topic);
    }

    publish(topic, text) {
      if (!this.ws || this.ws.readyState !== 1) return false;
      const tb = enc.encode(topic);
      const pb = enc.encode(text);
      const rem = encodeLen(2 + tb.length + pb.length);
      const out = new Uint8Array(1 + rem.length + 2 + tb.length + pb.length);
      let p = 0;
      out[p++] = 0x30;
      for (const x of rem) out[p++] = x;
      out[p++] = tb.length >> 8; out[p++] = tb.length & 255;
      out.set(tb, p); p += tb.length;
      out.set(pb, p);
      this.ws.send(out);
      return true;
    }

    close() {
      this.closed = true;
      clearInterval(this.pingTimer);
      if (this.ws) {
        try { if (this.ws.readyState === 1) this.ws.send(new Uint8Array([0xE0, 0x00])); } catch (_) {}
        try { this.ws.close(); } catch (_) {}
        this.ws = null;
      }
    }
  }

  async function probeRoom(code, timeoutMs = 2800) {
    const hash = (await shaHex('vs-room:' + code)).slice(0, 24);
    const base = `vsplayer/v1/${hash}`;
    return new Promise(resolve => {
      const cli = new MqttClient();
      let done = false;
      const finish = res => { if (done) return; done = true; clearTimeout(t); cli.close(); resolve(res); };
      const t = setTimeout(() => finish({ up: false }), timeoutMs);
      cli.subscribe(base + '/info', body => {
        try {
          const d = JSON.parse(body);
          if (d && d.up) finish(d);
        } catch (_) {}
      });
      cli.onReady = () => cli.publish(base + '/probe', '1');
      cli.connect();
    });
  }

  async function startHost(code, { getInfo, onData, onClose }) {
    const hash = (await shaHex('vs-room:' + code)).slice(0, 24);
    const key = await deriveKey(code);
    const base = `vsplayer/v1/${hash}`;
    const cli = new MqttClient();
    const conns = new Map(); // guestClientId -> virtual conn

    let sq = Promise.resolve();
    const getConn = gid => {
      if (conns.has(gid)) return conns.get(gid);
      const c = {
        send: s => { sq = sq.then(() => seal(key, s)).then(encText => cli.publish(base + '/to/' + gid, encText)).catch(() => {}); },
        close: () => {
          conns.delete(gid);
          sq = sq.then(() => seal(key, JSON.stringify({ __bye: true }))).then(encText => cli.publish(base + '/to/' + gid, encText)).catch(() => {});
          onClose(c);
        },
      };
      conns.set(gid, c);
      return c;
    };

    const publishInfo = () => cli.publish(base + '/info', JSON.stringify({ up: true, ...getInfo() }));
    cli.subscribe(base + '/probe', publishInfo);
    cli.subscribe(base + '/to/host', async body => {
      try {
        const env = JSON.parse(body);
        const text = await unseal(key, env.d);
        const c = getConn(env.from);
        if (text === '{"__bye":true}') { conns.delete(env.from); onClose(c); return; }
        onData(c, text);
      } catch (_) {}
    });
    cli.onReady = publishInfo;
    cli.connect();

    return {
      announce: publishInfo,
      close: () => {
        try { cli.publish(base + '/info', JSON.stringify({ up: false })); } catch (_) {}
        for (const c of conns.values()) { try { onClose(c); } catch (_) {} }
        conns.clear();
        cli.close();
      },
    };
  }

  async function startGuest(code, clientId, { onOpen, onData, onClose }) {
    const hash = (await shaHex('vs-room:' + code)).slice(0, 24);
    const key = await deriveKey(code);
    const base = `vsplayer/v1/${hash}`;
    const cli = new MqttClient();
    let opened = false;

    let sq = Promise.resolve();
    const conn = {
      send: s => { sq = sq.then(() => seal(key, s)).then(encText => cli.publish(base + '/to/host', JSON.stringify({ from: clientId, d: encText }))).catch(() => {}); },
      close: () => {
        if (opened) {
          opened = false;
          sq = sq.then(() => seal(key, JSON.stringify({ __bye: true }))).then(encText => cli.publish(base + '/to/host', JSON.stringify({ from: clientId, d: encText }))).catch(() => {});
        }
        cli.close();
      },
    };

    cli.subscribe(base + '/to/' + clientId, async body => {
      try {
        const text = await unseal(key, body);
        if (text === '{"__bye":true}') { if (opened) { opened = false; onClose(conn); } return; }
        onData(conn, text);
      } catch (_) {}
    });
    cli.subscribe(base + '/info', body => {
      try {
        const d = JSON.parse(body);
        if (d && d.up && !opened && cli.ready) { opened = true; onOpen(conn, d); }
      } catch (_) {}
    });
    cli.onReady = () => cli.publish(base + '/probe', '1');
    cli.onClose = () => { if (opened) { opened = false; onClose(conn); } };
    cli.connect();
    return conn;
  }

  window.CVPRelay = { probeRoom, startHost, startGuest };
})();
