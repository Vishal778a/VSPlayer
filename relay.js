// Encrypted MQTT-over-WSS fallback transport & instant room-code verifier.
// Handles mobile background/resume cleanly:
//   - Auto-reconnects on WebSocket drop (e.g. switching to WhatsApp on a phone).
//   - Waits for broker SUBACK before announcing/probing so replies are never missed.
//   - Host listens on both brokers so either mobile carrier works even if one broker is blocked.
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
    constructor(fixedBrokerIdx = null, autoReconnect = true) {
      this.fixedBrokerIdx = fixedBrokerIdx;
      this.autoReconnect = autoReconnect;
      this.brokerIdx = fixedBrokerIdx || 0;
      this.ws = null;
      this.subs = new Map(); // topic -> fn(payloadText)
      this.pendingSubAcks = 0;
      this.buf = new Uint8Array(0);
      this.pingTimer = null;
      this.reconnectTimer = null;
      this.ready = false;
      this.closed = false;
      this.pktId = 1;
      this.onReady = () => {};
      this.onDrop = () => {};
    }

    connect(idx = this.brokerIdx) {
      if (this.closed) return;
      clearTimeout(this.reconnectTimer);
      this.brokerIdx = this.fixedBrokerIdx !== null ? this.fixedBrokerIdx : (idx % BROKERS.length);
      const url = BROKERS[this.brokerIdx];
      let settled = false;
      this.buf = new Uint8Array(0);
      this.ready = false;
      const ws = this.ws = new WebSocket(url, ['mqtt']);
      ws.binaryType = 'arraybuffer';

      const failTimer = setTimeout(() => {
        if (!settled && !this.closed && this.ws === ws) {
          settled = true;
          try { ws.close(); } catch (_) {}
          this._scheduleReconnect(this.brokerIdx + 1, 200);
        }
      }, 4500);

      ws.onopen = () => {
        const cid = 'vs_' + Math.random().toString(36).slice(2, 11);
        const cidBytes = enc.encode(cid);
        const vh = [0, 4, 77, 81, 84, 84, 4, 2, 0, 45];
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
        if (!settled && !this.closed && this.ws === ws) {
          settled = true; clearTimeout(failTimer);
          try { ws.close(); } catch (_) {}
          this._scheduleReconnect(this.brokerIdx + 1, 500);
        }
      };

      ws.onclose = () => {
        clearTimeout(failTimer);
        clearInterval(this.pingTimer);
        if (this.ws !== ws) return;
        const wasReady = this.ready;
        this.ready = false;
        this.pendingSubAcks = 0;
        if (this.closed) return;
        if (wasReady) this.onDrop();
        if (this.autoReconnect) {
          this._scheduleReconnect(settled ? this.brokerIdx : this.brokerIdx + 1, wasReady ? 800 : 1200);
        }
        settled = true;
      };
    }

    _scheduleReconnect(nextIdx, ms) {
      if (this.closed) return;
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = setTimeout(() => this.connect(nextIdx), ms);
    }

    wake() {
      if (this.closed) return;
      if (!this.ws || this.ws.readyState > 1) {
        this.connect(this.brokerIdx);
      } else if (this.ready && this.ws.readyState === 1) {
        try { this.ws.send(new Uint8Array([0xC0, 0x00])); } catch (_) { this.connect(this.brokerIdx); }
      }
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
            this.pendingSubAcks = this.subs.size;
            for (const topic of this.subs.keys()) this._sendSub(topic);
            clearInterval(this.pingTimer);
            this.pingTimer = setInterval(() => {
              if (this.ws && this.ws.readyState === 1) this.ws.send(new Uint8Array([0xC0, 0x00]));
            }, 20000);
            if (this.pendingSubAcks === 0) { this.ready = true; this.onReady(); }
          }
        } else if (type === 9) { // SUBACK
          if (this.pendingSubAcks > 0 && --this.pendingSubAcks === 0 && !this.ready) {
            this.ready = true;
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
      if (this.ws && this.ws.readyState === 1) this._sendSub(topic);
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
      clearTimeout(this.reconnectTimer);
      clearInterval(this.pingTimer);
      if (this.ws) {
        try { if (this.ws.readyState === 1) this.ws.send(new Uint8Array([0xE0, 0x00])); } catch (_) {}
        try { this.ws.close(); } catch (_) {}
        this.ws = null;
      }
    }
  }

  async function probeRoom(code, timeoutMs = 3000) {
    const hash = (await shaHex('vs-room:' + code)).slice(0, 24);
    const base = `vsplayer/v1/${hash}`;
    return new Promise(resolve => {
      const cli = new MqttClient(null, false);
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
      cli.connect(0);
    });
  }

  async function startHost(code, { getInfo, onData, onClose }) {
    const hash = (await shaHex('vs-room:' + code)).slice(0, 24);
    const key = await deriveKey(code);
    const base = `vsplayer/v1/${hash}`;
    // Connect to every broker so mobile ISPs never split host & guest onto different brokers.
    const clients = BROKERS.map((_, idx) => new MqttClient(idx, true));
    const conns = new Map(); // guestClientId -> virtual conn

    const getConn = (gid, cli) => {
      if (conns.has(gid)) {
        const existing = conns.get(gid);
        existing._cli = cli;
        return existing;
      }
      let sq = Promise.resolve();
      const c = {
        _cli: cli,
        send: s => { sq = sq.then(() => seal(key, s)).then(encText => c._cli.publish(base + '/to/' + gid, encText)).catch(() => {}); },
        close: () => {
          conns.delete(gid);
          sq = sq.then(() => seal(key, JSON.stringify({ __bye: true }))).then(encText => c._cli.publish(base + '/to/' + gid, encText)).catch(() => {});
          onClose(c);
        },
      };
      conns.set(gid, c);
      return c;
    };

    const publishInfo = cli => cli.publish(base + '/info', JSON.stringify({ up: true, ...getInfo() }));
    for (const cli of clients) {
      cli.subscribe(base + '/probe', () => publishInfo(cli));
      cli.subscribe(base + '/to/host', async body => {
        try {
          const env = JSON.parse(body);
          const text = await unseal(key, env.d);
          const c = getConn(env.from, cli);
          if (text === '{"__bye":true}') { conns.delete(env.from); onClose(c); return; }
          onData(c, text);
        } catch (_) {}
      });
      cli.onReady = () => publishInfo(cli);
      cli.connect();
    }

    return {
      announce: () => { for (const cli of clients) publishInfo(cli); },
      wake: () => { for (const cli of clients) cli.wake(); },
      close: () => {
        for (const cli of clients) {
          try { cli.publish(base + '/info', JSON.stringify({ up: false })); } catch (_) {}
          cli.close();
        }
        for (const c of conns.values()) { try { onClose(c); } catch (_) {} }
        conns.clear();
      },
    };
  }

  async function startGuest(code, clientId, { onOpen, onData, onClose, onStatus }) {
    const hash = (await shaHex('vs-room:' + code)).slice(0, 24);
    const key = await deriveKey(code);
    const base = `vsplayer/v1/${hash}`;
    const cli = new MqttClient(null, true);
    let opened = false, closed = false, probeTimer = null, tries = 0;

    let sq = Promise.resolve();
    const conn = {
      wake: () => cli.wake(),
      send: s => { sq = sq.then(() => seal(key, s)).then(encText => cli.publish(base + '/to/host', JSON.stringify({ from: clientId, d: encText }))).catch(() => {}); },
      close: () => {
        closed = true;
        clearInterval(probeTimer);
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
        if (d && d.up && !opened && cli.ready) {
          opened = true;
          clearInterval(probeTimer);
          onOpen(conn, d);
        }
      } catch (_) {}
    });

    const sendProbe = () => {
      if (closed || opened || !cli.ready) return;
      cli.publish(base + '/probe', '1');
      if (++tries >= 2 && onStatus) onStatus('no-reply');
      // Switch brokers if first broker got no reply after 2 probes (4s).
      if (tries % 3 === 0) cli.connect(cli.brokerIdx + 1);
    };

    cli.onReady = () => {
      sendProbe();
      clearInterval(probeTimer);
      probeTimer = setInterval(sendProbe, 2000);
    };
    cli.onDrop = () => {
      clearInterval(probeTimer);
      if (opened) { opened = false; onClose(conn); }
    };
    cli.connect(0);
    return conn;
  }

  window.CVPRelay = { probeRoom, startHost, startGuest };
})();
