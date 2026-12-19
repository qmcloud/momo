// Master-clock PCM S16LE playback processor with sub-10ms interrupt flush,
// per-run cumulative played_audio_ms accounting, progressive sub-chunk receipts, and underrun detection.
class PcmPlayerProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.queue = [];
    this.current = null;
    this.frameCounter = 0;
    this.playedMsByRun = new Map();
    this.endingRuns = new Set();
    this.lastActiveRunId = "";
    this.lastActiveTurnId = "";
    this.underrunRunId = null;
    this.underrunStartFrame = 0;

    this.port.onmessage = (e) => {
      const msg = e.data;
      if (!msg) return;

      if (msg.type === "enqueue") {
        const pcm = new Int16Array(msg.pcmBuffer);
        if (pcm.length === 0) return;
        const runId = msg.runId || "";
        const turnId = msg.turnId || "";
        if (runId && !this.playedMsByRun.has(runId)) {
          this.playedMsByRun.set(runId, 0);
          if (this.playedMsByRun.size > 32) {
            const oldestKey = this.playedMsByRun.keys().next().value;
            if (oldestKey && oldestKey !== runId) this.playedMsByRun.delete(oldestKey);
          }
        }
        if (this.underrunRunId && this.underrunRunId === runId) {
          const durationMs = Math.round(((this.frameCounter - this.underrunStartFrame) * 128 / sampleRate) * 1000);
          this.underrunRunId = null;
          this.port.postMessage({ type: "underrun", active: false, runId, durationMs });
        }
        const chunkOffsets = Array.isArray(msg.chunkOffsets)
          ? msg.chunkOffsets
              .filter((o) => o && o.id && typeof o.endSample === "number")
              .sort((a, b) => a.endSample - b.endSample)
          : [];
        this.queue.push({
          runId,
          turnId,
          chunkIds: msg.chunkIds || [],
          chunkOffsets,
          nextOffsetIdx: 0,
          emittedChunkIds: new Set(),
          videoKey: msg.videoKey || null,
          sampleRate: msg.sampleRate || 16000,
          isFinal: Boolean(msg.isFinal),
          pcm,
          srcPos: 0,
        });
      } else if (msg.type === "interrupt") {
        const requestedRunId = msg.runId || "";
        const targetRunId =
          requestedRunId || (this.current && this.current.runId) || this.lastActiveRunId || "";
        let stoppedTurnId = msg.turnId || "";
        let playedMs = targetRunId ? this.playedMsByRun.get(targetRunId) || 0 : 0;

        if (this.current) {
          if (!requestedRunId || this.current.runId === requestedRunId) {
            const clampedPos = Math.min(this.current.srcPos, this.current.pcm.length);
            playedMs += (clampedPos / this.current.sampleRate) * 1000;
            stoppedTurnId = stoppedTurnId || this.current.turnId;
            this.current = null;
          }
        }
        if (requestedRunId) {
          this.queue = this.queue.filter((s) => s.runId !== requestedRunId);
          this.playedMsByRun.delete(requestedRunId);
          this.endingRuns.delete(requestedRunId);
          if (this.underrunRunId === requestedRunId) this.underrunRunId = null;
        } else {
          this.queue = [];
          this.playedMsByRun.clear();
          this.endingRuns.clear();
          this.underrunRunId = null;
        }
        if (!stoppedTurnId && targetRunId === this.lastActiveRunId) {
          stoppedTurnId = this.lastActiveTurnId;
        }

        this.port.postMessage({
          type: "interrupted",
          runId: targetRunId,
          turnId: stoppedTurnId,
          playedAudioMs: Math.round(playedMs),
        });
      } else if (msg.type === "markTurnEnding") {
        const runId = msg.runId || "";
        if (runId) {
          this.endingRuns.add(runId);
          if (this.endingRuns.size > 32) {
            const oldestKey = this.endingRuns.values().next().value;
            if (oldestKey && oldestKey !== runId) this.endingRuns.delete(oldestKey);
          }
          if (this.underrunRunId === runId) this.underrunRunId = null;
        }
      } else if (msg.type === "markTurnFinished") {
        const runId = msg.runId || "";
        if (runId) {
          this.playedMsByRun.delete(runId);
          this.endingRuns.delete(runId);
          if (this.underrunRunId === runId) this.underrunRunId = null;
        }
      } else if (msg.type === "clear") {
        this.current = null;
        this.queue = [];
        this.playedMsByRun.clear();
        this.endingRuns.clear();
        this.lastActiveRunId = "";
        this.lastActiveTurnId = "";
        this.underrunRunId = null;
      }
    };
  }

  _emitCompletedSubChunks(seg) {
    while (
      seg.nextOffsetIdx < seg.chunkOffsets.length &&
      seg.srcPos >= seg.chunkOffsets[seg.nextOffsetIdx].endSample
    ) {
      const off = seg.chunkOffsets[seg.nextOffsetIdx++];
      if (!seg.emittedChunkIds.has(off.id)) {
        seg.emittedChunkIds.add(off.id);
        this.port.postMessage({
          type: "chunkDone",
          runId: seg.runId,
          turnId: seg.turnId,
          chunkId: off.id,
        });
      }
    }
  }

  _finishSegment(seg) {
    if (seg.runId) {
      const prev = this.playedMsByRun.get(seg.runId) || 0;
      const segMs = (seg.pcm.length / seg.sampleRate) * 1000;
      this.playedMsByRun.set(seg.runId, prev + segMs);
      this.lastActiveRunId = seg.runId;
      this.lastActiveTurnId = seg.turnId || "";
    }
    const remainingChunkIds = seg.chunkIds.filter((cid) => !seg.emittedChunkIds.has(cid));
    this.port.postMessage({
      type: "segmentDone",
      runId: seg.runId,
      turnId: seg.turnId,
      chunkIds: remainingChunkIds,
      videoKey: seg.videoKey,
    });
    if (!seg.isFinal && !this.endingRuns.has(seg.runId) && seg.runId && this.queue.length === 0) {
      this.underrunRunId = seg.runId;
      this.underrunStartFrame = this.frameCounter;
      this.port.postMessage({ type: "underrun", active: true, runId: seg.runId });
    }
    // Immediately promote the next queued chunk when available so the 60Hz clock NEVER
    // emits a transient `playing: false, videoKey: null` dip at a chunk boundary!
    if (this.queue.length > 0) {
      this.current = this.queue.shift();
      if (this.current.runId) {
        this.lastActiveRunId = this.current.runId;
        this.lastActiveTurnId = this.current.turnId || "";
      }
    } else {
      this.current = null;
    }
  }

  process(_inputs, outputs) {
    const out = outputs[0]?.[0];
    if (!out) return true;

    let sumSq = 0;
    for (let i = 0; i < out.length; i++) {
      if (!this.current) {
        if (this.queue.length > 0) {
          this.current = this.queue.shift();
          if (this.current.runId) {
            this.lastActiveRunId = this.current.runId;
            this.lastActiveTurnId = this.current.turnId || "";
          }
        } else {
          out[i] = 0;
          continue;
        }
      }

      const seg = this.current;
      const step = seg.sampleRate / sampleRate;
      const idx0 = Math.floor(seg.srcPos);
      if (idx0 >= seg.pcm.length) {
        this._finishSegment(seg);
        i--;
        continue;
      }
      const idx1 = Math.min(seg.pcm.length - 1, idx0 + 1);
      const frac = seg.srcPos - idx0;
      const s0 = seg.pcm[idx0] / 32768;
      const s1 = seg.pcm[idx1] / 32768;
      const sample = s0 + (s1 - s0) * frac;
      out[i] = sample;
      sumSq += sample * sample;
      seg.srcPos += step;

      if (seg.chunkOffsets.length > 0) {
        this._emitCompletedSubChunks(seg);
      }

      if (seg.srcPos >= seg.pcm.length) {
        this._finishSegment(seg);
      }
    }

    this.frameCounter++;
    // Emit sync clock ~60Hz (every 6 render quanta @ 48kHz = 16ms)
    if (this.frameCounter % 6 === 0) {
      const rms = Math.sqrt(sumSq / out.length);
      if (this.current) {
        const progress = Math.min(1, this.current.srcPos / Math.max(1, this.current.pcm.length));
        const queuedMs = this.queue.reduce(
          (acc, q) => acc + (q.pcm.length / q.sampleRate) * 1000,
          ((this.current.pcm.length - this.current.srcPos) / this.current.sampleRate) * 1000
        );
        this.port.postMessage({
          type: "clock",
          playing: true,
          runId: this.current.runId,
          turnId: this.current.turnId,
          videoKey: this.current.videoKey,
          progress,
          rms,
          queuedMs: Math.round(queuedMs),
        });
      } else {
        this.port.postMessage({
          type: "clock",
          playing: false,
          videoKey: null,
          progress: 0,
          rms: 0,
          queuedMs: 0,
        });
      }
    }

    return true;
  }
}

registerProcessor("pcm-player-processor", PcmPlayerProcessor);
