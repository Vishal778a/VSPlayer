// Two-way camera + voice call over WebRTC so Vishal & Shristi can see and talk while watching.
// Runs on its own RTCPeerConnection alongside the sync data channel (and independently of screen sharing).
(function () {
  const DEFAULT_ICE = [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] },
  ];
  const getIce = () => (window.CVPGetIce ? window.CVPGetIce() : DEFAULT_ICE);
  const canCall = () => !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);

  class CamCall extends EventTarget {
    constructor(send, getPeerId, isHost) {
      super();
      this.send = send;
      this.getPeerId = getPeerId;
      this.isHost = isHost;
      this.pc = null;
      this.localStream = null;
      this.remoteStream = null;
      this.camOn = false;
      this.micOn = false;
      this.facing = 'user';
      this.remoteState = { active: false, cam: false, mic: false };
      this.senders = { video: null, audio: null };
      this.pending = [];
      this.makingOffer = false;
      this.ignoreOffer = false;
      this.settingRemoteAnswerPending = false;
      this.negotiating = false;
      this.needsNegotiate = false;
    }

    get active() { return !!(this.localStream || this.remoteState.active); }
    _emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
    _polite() { return !this.isHost(); }

    _sendState() {
      const id = this.getPeerId();
      if (!id) return;
      this.send({
        type: 'cam-state',
        active: !!this.localStream,
        cam: this.camOn,
        mic: this.micOn,
        to: id,
      });
    }

    _ensurePc() {
      if (this.pc) return this.pc;
      const pc = this.pc = new RTCPeerConnection({ iceServers: getIce() });
      pc.onicecandidate = e => {
        const id = this.getPeerId();
        if (e.candidate && id) this.send({ type: 'cam-rtc', c: e.candidate.toJSON(), to: id });
      };
      pc.ontrack = e => {
        const stream = e.streams[0] || this.remoteStream || new MediaStream();
        if (!stream.getTracks().includes(e.track)) stream.addTrack(e.track);
        this.remoteStream = stream;
        this._emit('remote-stream', stream);
        e.track.onmute = () => this._emit('change');
        e.track.onunmute = () => this._emit('change');
      };
      pc.onnegotiationneeded = () => this._negotiate();
      pc.onconnectionstatechange = () => {
        this._emit('state', pc.connectionState);
        if (pc.connectionState === 'failed') {
          this._emit('trouble', 'Video call connection dropped. Tap Cam or Mic to retry.');
        }
      };
      return pc;
    }

    async _negotiate() {
      const pc = this.pc, id = this.getPeerId();
      if (!pc || !id) return;
      if (this.negotiating) { this.needsNegotiate = true; return; }
      this.negotiating = true;
      try {
        this.makingOffer = true;
        const offer = await pc.createOffer();
        if (pc.signalingState !== 'stable') return;
        await pc.setLocalDescription(offer);
        this.send({ type: 'cam-rtc', sdp: pc.localDescription.toJSON(), to: id });
      } catch (e) {
        this._emit('trouble', e.message || 'Could not connect call.');
      } finally {
        this.makingOffer = false;
        this.negotiating = false;
        if (this.needsNegotiate) {
          this.needsNegotiate = false;
          this._negotiate();
        }
      }
    }

    async start({ video = true, audio = true } = {}) {
      if (!canCall()) throw new Error('Camera and microphone are not available in this browser.');
      const peerId = this.getPeerId();
      if (!peerId) throw new Error('Connect together first.');

      let stream;
      let gotVideo = video;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: video ? { facingMode: this.facing, width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 24 } } : false,
          audio: audio ? { echoCancellation: true, noiseSuppression: true, autoGainControl: true } : false,
        });
      } catch (e) {
        // Desktop with no webcam: fall back cleanly to voice-only if video was requested.
        if (video && audio && (e.name === 'NotFoundError' || e.name === 'DevicesNotFoundError' || e.name === 'OverconstrainedError')) {
          gotVideo = false;
          stream = await navigator.mediaDevices.getUserMedia({
            video: false,
            audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
          });
          this._emit('info', 'No camera found — joined with voice only.');
        } else {
          throw e;
        }
      }

      this._stopLocalTracks();
      this.localStream = stream;
      this.camOn = gotVideo && stream.getVideoTracks().length > 0;
      this.micOn = audio && stream.getAudioTracks().length > 0;

      const pc = this._ensurePc();
      await this._syncLocalTracks(pc, stream);
      this._sendState();
      this._emit('local-stream', stream);
      this._emit('change');
      return { cam: this.camOn, mic: this.micOn };
    }

    async _syncLocalTracks(pc, stream) {
      const vTrack = stream.getVideoTracks()[0] || null;
      const aTrack = stream.getAudioTracks()[0] || null;
      const findTx = kind => (pc.getTransceivers ? pc.getTransceivers().find(t => (t.receiver && t.receiver.track && t.receiver.track.kind === kind) || (t.sender && t.sender.track && t.sender.track.kind === kind)) : null);
      let reused = false;

      if (this.senders.audio) {
        await this.senders.audio.replaceTrack(aTrack);
      } else if (aTrack) {
        const tx = findTx('audio');
        if (tx) { tx.direction = 'sendrecv'; await tx.sender.replaceTrack(aTrack); this.senders.audio = tx.sender; reused = true; }
        else this.senders.audio = pc.addTrack(aTrack, stream);
      }

      if (this.senders.video) {
        await this.senders.video.replaceTrack(vTrack);
      } else if (vTrack) {
        const tx = findTx('video');
        if (tx) { tx.direction = 'sendrecv'; await tx.sender.replaceTrack(vTrack); this.senders.video = tx.sender; reused = true; }
        else this.senders.video = pc.addTrack(vTrack, stream);
      }

      if (reused) this._negotiate();
    }

    async toggleMic() {
      if (!this.localStream) return this.start({ video: false, audio: true });
      const aTrack = this.localStream.getAudioTracks()[0];
      if (!aTrack) {
        const s = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
        const t = s.getAudioTracks()[0];
        this.localStream.addTrack(t);
        this.micOn = true;
        await this._syncLocalTracks(this._ensurePc(), this.localStream);
      } else {
        this.micOn = !this.micOn;
        aTrack.enabled = this.micOn;
      }
      this._sendState();
      this._emit('change');
    }

    async toggleCam() {
      if (!this.localStream) return this.start({ video: true, audio: true });
      const current = this.localStream.getVideoTracks()[0];
      if (this.camOn && current) {
        // Stop hardware track immediately so the camera light turns off.
        current.stop();
        this.localStream.removeTrack(current);
        if (this.senders.video) await this.senders.video.replaceTrack(null).catch(() => {});
        this.camOn = false;
      } else {
        const s = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: this.facing, width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 24 } },
        });
        const vTrack = s.getVideoTracks()[0];
        this.localStream.addTrack(vTrack);
        this.camOn = true;
        await this._syncLocalTracks(this._ensurePc(), this.localStream);
      }
      this._sendState();
      this._emit('local-stream', this.localStream);
      this._emit('change');
    }

    async flipCam() {
      if (!this.localStream || !this.camOn) return;
      this.facing = this.facing === 'user' ? 'environment' : 'user';
      const old = this.localStream.getVideoTracks()[0];
      if (old) { old.stop(); this.localStream.removeTrack(old); }
      const s = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: this.facing, width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 24 } },
      });
      const vTrack = s.getVideoTracks()[0];
      this.localStream.addTrack(vTrack);
      await this._syncLocalTracks(this._ensurePc(), this.localStream);
      this._emit('local-stream', this.localStream);
      this._emit('change');
    }

    // Drop remote RTCPeerConnection on temporary link loss while keeping local tracks ready.
    resetRemote() {
      this._closePc();
      this.remoteState = { active: false, cam: false, mic: false };
      this._emit('remote-stream', null);
      this._emit('change');
    }

    // Re-attach local stream after a temporary room reconnect.
    async reconnect() {
      this._closePc();
      this.remoteState = { active: false, cam: false, mic: false };
      if (!this.localStream) { this._emit('change'); return; }
      const pc = this._ensurePc();
      await this._syncLocalTracks(pc, this.localStream);
      this._sendState();
      this._emit('change');
    }

    greet() {
      if (this.localStream) this._sendState();
    }

    async handle(m) {
      if (m.type === 'cam-state') {
        this.remoteState = { active: !!m.active, cam: !!m.cam, mic: !!m.mic };
        if (!m.active) {
          this.remoteStream = null;
          this._emit('remote-stream', null);
          if (!this.localStream) this._closePc();
        }
        this._emit('change');
        return;
      }
      if (m.type === 'cam-end') {
        this.remoteState = { active: false, cam: false, mic: false };
        this.remoteStream = null;
        this._emit('remote-stream', null);
        if (!this.localStream) this._closePc();
        this._emit('change');
        return;
      }

      const pc = this._ensurePc();
      if (m.sdp) {
        const readyForOffer = !this.makingOffer && (pc.signalingState === 'stable' || this.settingRemoteAnswerPending);
        const offerCollision = m.sdp.type === 'offer' && !readyForOffer;
        this.ignoreOffer = !this._polite() && offerCollision;
        if (this.ignoreOffer) return;

        if (offerCollision) {
          await pc.setLocalDescription({ type: 'rollback' }).catch(() => {});
        }
        this.settingRemoteAnswerPending = m.sdp.type === 'answer';
        await pc.setRemoteDescription(m.sdp);
        this.settingRemoteAnswerPending = false;
        await this._flush(pc);

        if (m.sdp.type === 'offer') {
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          this.send({ type: 'cam-rtc', sdp: pc.localDescription.toJSON(), to: m.from });
        }
      } else if (m.c) {
        try {
          if (pc.remoteDescription) await pc.addIceCandidate(m.c);
          else this.pending.push(m.c);
        } catch (e) {
          if (!this.ignoreOffer) throw e;
        }
      }
    }

    async _flush(pc) {
      const list = this.pending;
      this.pending = [];
      for (const c of list) await pc.addIceCandidate(c).catch(() => {});
    }

    _stopLocalTracks() {
      if (!this.localStream) return;
      for (const t of this.localStream.getTracks()) t.stop();
      this.localStream = null;
      this.camOn = false;
      this.micOn = false;
    }

    _closePc() {
      if (this.pc) { try { this.pc.close(); } catch (_) {} }
      this.pc = null;
      this.senders = { video: null, audio: null };
      this.remoteStream = null;
      this.pending = [];
      this.makingOffer = false;
      this.ignoreOffer = false;
      this.settingRemoteAnswerPending = false;
      this.negotiating = false;
      this.needsNegotiate = false;
    }

    stop(tell = true) {
      const hadLocal = !!this.localStream;
      this._stopLocalTracks();
      this._closePc();
      this.remoteState = { active: false, cam: false, mic: false };
      if (tell && hadLocal && this.getPeerId()) this.send({ type: 'cam-end', to: this.getPeerId() });
      this._emit('local-stream', null);
      this._emit('remote-stream', null);
      this._emit('change');
    }
  }

  window.CVPCam = { CamCall, canCall };
})();
