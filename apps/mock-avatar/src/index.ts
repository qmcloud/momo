import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, WebSocket } from "ws";
import {
  BIN_TAG,
  MOMO_AVATAR_PROTOCOL,
  decodeAvatarAudioInput,
  encodeAvatarIdleLoop,
  encodeAvatarVideoChunk,
  type AvatarModelType,
} from "@momo/protocol";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ASSETS_DIR = path.resolve(__dirname, "../../../assets");
const PORT = Number(process.env.AVATAR_PORT || 8790);
const FPS = 25;
const SLICE_FRAMES = 16; // 640ms slices for snappy local MVP testing (5090 uses 24 frames = 960ms)
const SAMPLE_RATE = 16000;
const SLICE_BYTES = Math.round((SLICE_FRAMES / FPS) * SAMPLE_RATE) * 2;

function detectMime(bytes: Uint8Array): "image/png" | "image/jpeg" | "image/webp" {
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return "image/png";
  }
  if (bytes.length >= 4 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) {
    return "image/webp";
  }
  return "image/jpeg";
}

function computeFrameRms(pcm: Uint8Array, frameCount: number): { overall: number; perFrame: number[] } {
  const totalSamples = Math.floor(pcm.byteLength / 2);
  if (totalSamples === 0) return { overall: 0, perFrame: Array(frameCount).fill(0) };
  const view = new DataView(pcm.buffer, pcm.byteOffset, totalSamples * 2);
  const perFrame: number[] = [];
  const step = Math.max(1, Math.floor(totalSamples / frameCount));
  let totalSq = 0;
  for (let f = 0; f < frameCount; f++) {
    const start = f * step;
    const end = f === frameCount - 1 ? totalSamples : Math.min(totalSamples, start + step);
    let sq = 0;
    for (let i = start; i < end; i++) {
      const s = view.getInt16(i * 2, true) / 32768;
      sq += s * s;
      totalSq += s * s;
    }
    const rms = Math.sqrt(sq / Math.max(1, end - start));
    perFrame.push(Number(Math.min(1, rms * 3.8).toFixed(3)));
  }
  const overall = Number(Math.min(1, Math.sqrt(totalSq / totalSamples) * 3.8).toFixed(3));
  return { overall, perFrame };
}

// Load default avatar image from repo assets if present
let currentAvatarId = "avatar-simli-portrait.png";
let currentModelType: AvatarModelType = "pro";
let currentImageBytes: Uint8Array = new Uint8Array(0);
let currentImageMime: "image/png" | "image/jpeg" | "image/webp" = "image/png";

const defaultPath = path.join(ASSETS_DIR, currentAvatarId);
if (fs.existsSync(defaultPath)) {
  currentImageBytes = new Uint8Array(fs.readFileSync(defaultPath));
  currentImageMime = detectMime(currentImageBytes);
}

const server = http.createServer((req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        ok: true,
        protocol: MOMO_AVATAR_PROTOCOL,
        backend: "mock-avatar",
        model_type: currentModelType,
        gpu: "Local Mock Placeholder (Protocol-Compatible with CompShare 5090)",
        fps: FPS,
        slice_frames: SLICE_FRAMES,
      })
    );
    return;
  }
  res.writeHead(404);
  res.end("Not found");
});

const wss = new WebSocketServer({ server, path: "/ws" });

wss.on("connection", (ws: WebSocket) => {
  interface TurnBuffer {
    runId: string;
    turnId: string;
    chunks: Uint8Array[];
    byteLen: number;
    chunkIds: string[];
    seq: number;
  }
  let activeTurn: TurnBuffer | null = null;

  const sendReady = () => {
    ws.send(
      JSON.stringify({
        type: "ready",
        protocol: MOMO_AVATAR_PROTOCOL,
        backend: "mock-avatar",
        model_type: currentModelType,
        gpu: "Local Mock (Replace with CompShare RTX 5090)",
        fps: FPS,
        slice_frames: SLICE_FRAMES,
        slice_ms: Math.round((SLICE_FRAMES / FPS) * 1000),
        benchmark_fps: 120.0,
        benchmark_rtf: 0.21,
      })
    );
  };

  const emitIdleLoop = () => {
    if (currentImageBytes.byteLength === 0 || ws.readyState !== WebSocket.OPEN) return;
    const pkt = encodeAvatarIdleLoop(
      {
        avatarId: currentAvatarId,
        fps: FPS,
        width: 512,
        height: 512,
        mime: currentImageMime,
        pingPong: true,
        backend: "mock-avatar",
      },
      [currentImageBytes]
    );
    ws.send(pkt);
  };

  const flushSlice = (turn: TurnBuffer, forceAll: boolean): number => {
    let flushedCount = 0;
    while (turn.byteLen > 0 && (forceAll || turn.byteLen >= SLICE_BYTES)) {
      const t0 = performance.now();
      const takeBytes = Math.min(turn.byteLen, SLICE_BYTES);
      const isTail = takeBytes < SLICE_BYTES;
      const merged = new Uint8Array(turn.byteLen);
      let off = 0;
      for (const c of turn.chunks) {
        merged.set(c, off);
        off += c.byteLength;
      }
      const slicePcm = merged.subarray(0, takeBytes);
      const rest = merged.subarray(takeBytes);
      turn.chunks = rest.byteLength > 0 ? [rest] : [];
      turn.byteLen = rest.byteLength;
      const isFinal = forceAll && turn.byteLen === 0;

      const durationSec = slicePcm.byteLength / 2 / SAMPLE_RATE;
      const frameCount = Math.max(1, Math.round(durationSec * FPS));
      const rmsInfo = computeFrameRms(slicePcm, frameCount);

      // In mock mode, send 1 keyframe image + per-frame RMS so bandwidth stays tiny
      // while exercising the exact 0x20 binary decoder & chunk-locked A/V sync player!
      const frames: Uint8Array[] = currentImageBytes.byteLength > 0 ? [currentImageBytes] : [];
      const inferMs = Number((performance.now() - t0 + 18).toFixed(1));
      const rtf = Number((inferMs / Math.max(1, durationSec * 1000)).toFixed(3));
      const payloadBytes = slicePcm.byteLength + frames.reduce((a, b) => a + b.byteLength, 0);

      const pkt = encodeAvatarVideoChunk(
        {
          runId: turn.runId,
          turnId: turn.turnId,
          chunkIds: [...turn.chunkIds],
          chunkSeq: ++turn.seq,
          fps: FPS,
          sampleRate: SAMPLE_RATE,
          width: 512,
          height: 512,
          mime: currentImageMime,
          inferMs,
          rtf,
          backend: "mock-avatar",
          rms: rmsInfo.overall,
          frameRms: rmsInfo.perFrame,
          isFinal,
          isTail,
          payloadBytes,
        },
        slicePcm,
        frames
      );
      turn.chunkIds = [];
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(pkt);
      }
      flushedCount++;
    }
    return flushedCount;
  };

  sendReady();

  ws.on("message", (raw, isBinary) => {
    if (isBinary) {
      const buf = Buffer.isBuffer(raw)
        ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
        : new Uint8Array(raw as ArrayBuffer);
      if (buf[0] !== BIN_TAG.AVATAR_AUDIO_INPUT) return;
      const { meta, pcm } = decodeAvatarAudioInput(buf);
      if (!activeTurn || activeTurn.runId !== meta.run_id || activeTurn.turnId !== meta.turn_id) {
        activeTurn = {
          runId: meta.run_id,
          turnId: meta.turn_id,
          chunks: [],
          byteLen: 0,
          chunkIds: [],
          seq: 0,
        };
      }
      activeTurn.chunks.push(pcm);
      activeTurn.byteLen += pcm.byteLength;
      if (!activeTurn.chunkIds.includes(meta.chunk_id)) {
        activeTurn.chunkIds.push(meta.chunk_id);
      }
      flushSlice(activeTurn, false);
      return;
    }

    let msg: Record<string, any>;
    try {
      msg = JSON.parse(raw.toString("utf8"));
    } catch {
      return;
    }

    switch (msg.type) {
      case "hello":
        break;

      case "set_avatar": {
        const t0 = performance.now();
        currentAvatarId = String(msg.avatar_id || currentAvatarId);
        if (msg.model_type === "lite" || msg.model_type === "pro") {
          currentModelType = msg.model_type;
        }
        if (typeof msg.image_base64 === "string" && msg.image_base64.length > 0) {
          currentImageBytes = new Uint8Array(Buffer.from(msg.image_base64, "base64"));
          currentImageMime = detectMime(currentImageBytes);
        }
        ws.send(
          JSON.stringify({
            type: "avatar_ready",
            avatar_id: currentAvatarId,
            bake_ms: Math.round(performance.now() - t0),
            idle_frames: 1,
          })
        );
        if (msg.request_idle !== false) {
          emitIdleLoop();
        }
        break;
      }

      case "interrupt": {
        const t0 = performance.now();
        activeTurn = null;
        ws.send(
          JSON.stringify({
            type: "interrupted",
            run_id: msg.run_id ?? "",
            turn_id: msg.turn_id ?? "",
            flush_ms: Number((performance.now() - t0).toFixed(2)),
          })
        );
        break;
      }

      case "end_turn": {
        if (activeTurn && activeTurn.runId === msg.run_id) {
          const flushed = flushSlice(activeTurn, true);
          const totalChunks = activeTurn.seq;
          const turnId = activeTurn.turnId;
          activeTurn = null;
          if (flushed === 0 && ws.readyState === WebSocket.OPEN) {
            ws.send(
              JSON.stringify({
                type: "turn_done",
                run_id: msg.run_id,
                turn_id: turnId,
                total_chunks: totalChunks,
              })
            );
          }
        }
        break;
      }

      case "ping":
        ws.send(JSON.stringify({ type: "pong", ts: msg.ts, server_ts: Date.now() }));
        break;
    }
  });
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[mock-avatar] Protocol-compatible Mock Avatar Server on ws://127.0.0.1:${PORT}/ws`);
});
