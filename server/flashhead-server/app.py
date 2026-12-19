"""Momo CompShare GPU Avatar Server (SoulX-FlashHead Pro/Lite, protocol: momo-avatar-v1)."""

from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import json
import os
import time
from collections import deque
from dataclasses import dataclass, field
from typing import Dict, List, Optional

import uvicorn
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware

from engine import FlashHeadEngine
from protocol import (
    MOMO_AVATAR_PROTOCOL,
    TAG_AVATAR_AUDIO_INPUT,
    decode_audio_input,
    encode_idle_loop,
    encode_video_chunk,
)

app = FastAPI(title="Momo FlashHead Server", version="0.3.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

ENGINE: Optional[FlashHeadEngine] = None
GPU_LOCK = asyncio.Lock()
# The single engine has one live motion/audio context shared by its GPU jobs.
ENGINE_RUN: Optional[tuple[object, str]] = None


@dataclass
class TurnAccumulator:
    run_id: str
    turn_id: str
    pcm_buf: bytearray = field(default_factory=bytearray)
    # Offsets mark the last byte of each input chunk for progressive & slice playback receipts.
    chunk_ends: deque[tuple[int, str]] = field(default_factory=deque)
    consumed: int = 0
    seq: int = 0
    slice_first_recv_ts: Optional[int] = None
    slice_last_recv_ts: Optional[int] = None
    slice_gw_first_send_ts: Optional[int] = None


@app.get("/health")
async def health() -> Dict[str, object]:
    assert ENGINE is not None
    m = ENGINE.get_meta()
    return {
        "ok": True,
        "protocol": MOMO_AVATAR_PROTOCOL,
        "backend": m.backend,
        "model_type": m.model_type,
        "gpu": m.gpu,
        "fps": m.fps,
        "slice_frames": m.slice_frames,
        "slice_ms": m.slice_ms,
        "mime": m.mime,
        "framing": m.framing,
        "jpeg_encoder": m.jpeg_encoder,
        "paste_box": ENGINE.current_paste_box,
        "benchmark_fps": m.benchmark_fps,
        "benchmark_rtf": m.benchmark_rtf,
    }


@app.websocket("/ws")
async def ws_endpoint(ws: WebSocket) -> None:
    global ENGINE_RUN
    assert ENGINE is not None
    await ws.accept()
    active_turn: Optional[TurnAccumulator] = None
    cancelled_runs: set[str] = set()
    infer_queue: asyncio.Queue[Optional[Dict[str, object]]] = asyncio.Queue()
    # Bounded send_queue prevents GPU from rendering 6+ slices ahead into SSH TCP buffers,
    # keeping post-interrupt recovery snappy (~1.3s instead of 4.7s) even in server-paced mode.
    send_queue: asyncio.Queue[Optional[Dict[str, object]]] = asyncio.Queue(maxsize=2)
    ws_send_lock = asyncio.Lock()
    disconnected = False
    enable_send_telemetry = False
    connection = object()

    async def enqueue_send(item: Dict[str, object]) -> None:
        run_id = str(item.get("run_id", ""))
        while True:
            if disconnected or (run_id and run_id in cancelled_runs):
                return
            try:
                send_queue.put_nowait(item)
                return
            except asyncio.QueueFull:
                await asyncio.sleep(0.01)

    async def safe_send_text(text: str) -> None:
        async with ws_send_lock:
            await ws.send_text(text)

    async def safe_send_bytes(data: bytes) -> None:
        async with ws_send_lock:
            await ws.send_bytes(data)

    async def send_ready() -> None:
        m = ENGINE.get_meta()
        await safe_send_text(
            json.dumps(
                {
                    "type": "ready",
                    "protocol": MOMO_AVATAR_PROTOCOL,
                    "backend": m.backend,
                    "model_type": m.model_type,
                    "gpu": m.gpu,
                    "fps": m.fps,
                    "slice_frames": m.slice_frames,
                    "slice_ms": m.slice_ms,
                    "benchmark_fps": m.benchmark_fps,
                    "benchmark_rtf": m.benchmark_rtf,
                }
            )
        )

    async def sender() -> None:
        nonlocal disconnected
        while True:
            item = await send_queue.get()
            if item is None:
                break
            run_id = str(item.get("run_id", ""))
            if run_id and run_id in cancelled_runs:
                continue
            kind = item.get("kind")
            try:
                if kind == "bytes":
                    send_start_ts = int(time.time() * 1000)
                    await safe_send_bytes(item["data"])  # type: ignore[arg-type]
                    send_done_ts = int(time.time() * 1000)
                    if enable_send_telemetry and item.get("chunk_seq") is not None:
                        await safe_send_text(
                            json.dumps(
                                {
                                    "type": "chunk_sent",
                                    "run_id": run_id,
                                    "chunk_seq": item["chunk_seq"],
                                    "send_enqueue_ts": item.get("send_enqueue_ts"),
                                    "send_start_ts": send_start_ts,
                                    "send_done_ts": send_done_ts,
                                }
                            )
                        )
                elif kind == "text":
                    await safe_send_text(str(item["data"]))
            except Exception:
                disconnected = True
                break

    async def worker() -> None:
        global ENGINE_RUN
        while True:
            job = await infer_queue.get()
            if job is None:
                break
            run_id = str(job["run_id"])
            turn_id = str(job["turn_id"])
            if run_id in cancelled_runs:
                continue

            if job.get("kind") == "turn_done":
                await enqueue_send(
                    {
                        "kind": "text",
                        "run_id": run_id,
                        "data": json.dumps(
                            {
                                "type": "turn_done",
                                "run_id": run_id,
                                "turn_id": turn_id,
                                "total_chunks": int(job.get("total_chunks", 0)),
                            }
                        ),
                    }
                )
                continue

            pcm: bytes = job["pcm"]  # type: ignore[assignment]
            chunk_ids: List[str] = job["chunk_ids"]  # type: ignore[assignment]
            chunk_offsets: List[Dict[str, object]] = job["chunk_offsets"]  # type: ignore[assignment]
            seq: int = int(job["seq"])
            is_final: bool = bool(job.get("is_final", False))
            is_tail: bool = len(pcm) < ENGINE.slice_bytes
            slice_ready_ts: int = int(job.get("slice_ready_ts", int(time.time() * 1000)))

            async with GPU_LOCK:
                if run_id in cancelled_runs:
                    continue
                gpu_start_ts = int(time.time() * 1000)
                try:
                    owner = (connection, run_id)
                    if ENGINE_RUN != owner:
                        ENGINE_RUN = owner
                        await asyncio.to_thread(ENGINE.reset_context)
                    if run_id in cancelled_runs:
                        ENGINE_RUN = None
                        continue
                    frames, infer_ms, rtf = await asyncio.to_thread(ENGINE.infer_slice, pcm)
                    gpu_end_ts = int(time.time() * 1000)
                    encode_ms = ENGINE.last_encode_ms
                    if run_id in cancelled_runs:
                        await asyncio.to_thread(ENGINE.reset_context)
                        ENGINE_RUN = None
                        continue
                except Exception as exc:
                    ENGINE_RUN = None
                    cancelled_runs.add(run_id)
                    await enqueue_send(
                        {
                            "kind": "text",
                            "run_id": "",
                            "data": json.dumps({"type": "error", "run_id": run_id, "message": str(exc)}),
                        }
                    )
                    continue

            if run_id in cancelled_runs:
                continue

            m = ENGINE.get_meta()
            frames_bytes = sum(len(f) for f in frames)
            meta: Dict[str, object] = {
                "runId": run_id,
                "turnId": turn_id,
                "chunkIds": chunk_ids,
                "chunkOffsets": chunk_offsets,
                "chunkSeq": seq,
                "fps": m.fps,
                "sampleRate": m.sample_rate,
                "width": m.width,
                "height": m.height,
                "mime": m.mime,
                "inferMs": infer_ms,
                "rtf": rtf,
                "backend": m.backend,
                "pasteBox": ENGINE.current_paste_box,
                "isFinal": is_final,
                "isTail": is_tail,
                "payloadBytes": len(pcm) + frames_bytes,
                "firstAudioRecvTs": job.get("first_audio_recv_ts"),
                "lastAudioRecvTs": job.get("last_audio_recv_ts"),
                "gwFirstSendTs": job.get("gw_first_send_ts"),
                "sliceReadyTs": slice_ready_ts,
                "gpuStartTs": gpu_start_ts,
                "gpuEndTs": gpu_end_ts,
                "encodeMs": encode_ms,
            }
            send_enqueue_ts = int(time.time() * 1000)
            packet = encode_video_chunk(meta, pcm, frames)
            await enqueue_send(
                {
                    "kind": "bytes",
                    "run_id": run_id,
                    "chunk_seq": seq,
                    "send_enqueue_ts": send_enqueue_ts,
                    "data": packet,
                }
            )

    sender_task = asyncio.create_task(sender())
    worker_task = asyncio.create_task(worker())
    await send_ready()

    def enqueue_ready_slices(turn: TurnAccumulator, flush_all: bool = False) -> int:
        slice_bytes = ENGINE.slice_bytes
        slices: List[bytes] = []
        while len(turn.pcm_buf) > 0 and (flush_all or len(turn.pcm_buf) >= slice_bytes):
            take = min(len(turn.pcm_buf), slice_bytes)
            slices.append(bytes(turn.pcm_buf[:take]))
            del turn.pcm_buf[:take]

        now_ms = int(time.time() * 1000)
        for idx, pcm in enumerate(slices):
            slice_start_byte = turn.consumed
            turn.seq += 1
            turn.consumed += len(pcm)
            cids: List[str] = []
            coffsets: List[Dict[str, object]] = []
            while turn.chunk_ends and turn.chunk_ends[0][0] <= turn.consumed:
                end_byte, chunk_id = turn.chunk_ends.popleft()
                if chunk_id not in cids:
                    cids.append(chunk_id)
                    rel_samples = max(1, (end_byte - slice_start_byte) // 2)
                    coffsets.append({"id": chunk_id, "endSample": rel_samples})
            is_final = flush_all and idx == len(slices) - 1
            infer_queue.put_nowait(
                {
                    "kind": "slice",
                    "run_id": turn.run_id,
                    "turn_id": turn.turn_id,
                    "pcm": pcm,
                    "chunk_ids": cids,
                    "chunk_offsets": coffsets,
                    "seq": turn.seq,
                    "is_final": is_final,
                    "first_audio_recv_ts": turn.slice_first_recv_ts,
                    "last_audio_recv_ts": turn.slice_last_recv_ts,
                    "gw_first_send_ts": turn.slice_gw_first_send_ts,
                    "slice_ready_ts": now_ms,
                }
            )
            # Reset slice timing markers for the next slice
            turn.slice_first_recv_ts = now_ms if len(turn.pcm_buf) > 0 else None
            turn.slice_last_recv_ts = now_ms if len(turn.pcm_buf) > 0 else None
            turn.slice_gw_first_send_ts = None
        return len(slices)

    try:
        while True:
            msg = await ws.receive()
            if msg["type"] == "websocket.disconnect":
                break

            if msg.get("bytes") is not None:
                raw: bytes = msg["bytes"]
                if not raw or raw[0] != TAG_AVATAR_AUDIO_INPUT:
                    continue
                recv_ts = int(time.time() * 1000)
                meta, pcm = decode_audio_input(raw)
                run_id = str(meta.get("run_id", ""))
                turn_id = str(meta.get("turn_id", ""))
                chunk_id = str(meta.get("chunk_id", ""))
                gw_send_ts = meta.get("gw_send_ts")
                if run_id in cancelled_runs:
                    continue
                if active_turn is None or active_turn.run_id != run_id or active_turn.turn_id != turn_id:
                    active_turn = TurnAccumulator(run_id=run_id, turn_id=turn_id)
                if active_turn.slice_first_recv_ts is None:
                    active_turn.slice_first_recv_ts = recv_ts
                if active_turn.slice_gw_first_send_ts is None and isinstance(gw_send_ts, (int, float)):
                    active_turn.slice_gw_first_send_ts = int(gw_send_ts)
                active_turn.slice_last_recv_ts = recv_ts
                active_turn.pcm_buf.extend(pcm)
                if chunk_id:
                    active_turn.chunk_ends.append((active_turn.consumed + len(active_turn.pcm_buf), chunk_id))
                enqueue_ready_slices(active_turn, flush_all=False)
                continue

            if msg.get("text") is not None:
                payload = json.loads(msg["text"])
                mtype = payload.get("type")

                if mtype == "hello":
                    if payload.get("enable_send_telemetry"):
                        enable_send_telemetry = True

                elif mtype == "set_avatar":
                    avatar_id = str(payload.get("avatar_id", "custom.png"))
                    img_b64 = str(payload.get("image_base64", ""))
                    request_idle = bool(payload.get("request_idle", True))
                    if img_b64:
                        try:
                            t_bind0 = time.perf_counter()
                            img_bytes = base64.b64decode(img_b64)
                            img_hash = hashlib.sha256(img_bytes).hexdigest()[:16]
                            async with GPU_LOCK:
                                cached_idle, _, cache_hit = await asyncio.to_thread(
                                    ENGINE.bind_avatar_image, img_bytes, avatar_id
                                )
                                ENGINE_RUN = None

                            idle_frames: List[bytes] = []
                            if cached_idle is not None:
                                idle_frames = cached_idle
                            elif request_idle:
                                # Bake 2 silent slices, releasing GPU_LOCK between slices so live audio can preempt.
                                baked: List[bytes] = []
                                for _ in range(2):
                                    async with GPU_LOCK:
                                        frames, _, _ = await asyncio.to_thread(ENGINE.bake_idle_slice)
                                        baked.extend(frames)
                                async with GPU_LOCK:
                                    await asyncio.to_thread(ENGINE.reset_context)
                                    ENGINE.cache_idle_frames(baked)
                                    ENGINE_RUN = None
                                idle_frames = baked
                            bake_ms = (time.perf_counter() - t_bind0) * 1000.0

                            await enqueue_send(
                                {
                                    "kind": "text",
                                    "run_id": "",
                                    "data": json.dumps(
                                        {
                                            "type": "avatar_ready",
                                            "avatar_id": avatar_id,
                                            "image_hash": img_hash,
                                            "bake_ms": round(bake_ms, 1),
                                            "idle_frames": len(idle_frames),
                                            "cache_hit": cache_hit,
                                            "paste_box": ENGINE.current_paste_box,
                                        }
                                    ),
                                }
                            )
                            if request_idle and idle_frames:
                                m = ENGINE.get_meta()
                                idle_pkt = encode_idle_loop(
                                    {
                                        "avatarId": avatar_id,
                                        "fps": m.fps,
                                        "width": m.width,
                                        "height": m.height,
                                        "mime": m.mime,
                                        "pingPong": True,
                                        "backend": m.backend,
                                        "pasteBox": ENGINE.current_paste_box,
                                    },
                                    idle_frames,
                                )
                                await enqueue_send({"kind": "bytes", "run_id": "", "data": idle_pkt})
                        except Exception as exc:
                            ENGINE_RUN = None
                            await enqueue_send(
                                {
                                    "kind": "text",
                                    "run_id": "",
                                    "data": json.dumps(
                                        {
                                            "type": "error",
                                            "stage": "set_avatar",
                                            "avatar_id": avatar_id,
                                            "message": str(exc),
                                        }
                                    ),
                                }
                            )

                elif mtype == "interrupt":
                    t0 = time.perf_counter()
                    run_id = str(payload.get("run_id", ""))
                    turn_id = str(payload.get("turn_id", ""))
                    if run_id:
                        cancelled_runs.add(run_id)
                    if active_turn is not None and active_turn.run_id == run_id:
                        active_turn = None
                    pending_infer = []
                    while not infer_queue.empty():
                        job = infer_queue.get_nowait()
                        if job is not None and job["run_id"] != run_id:
                            pending_infer.append(job)
                    for job in pending_infer:
                        infer_queue.put_nowait(job)

                    pending_send = []
                    while not send_queue.empty():
                        item = send_queue.get_nowait()
                        if item is not None and item.get("run_id") != run_id:
                            pending_send.append(item)
                    for item in pending_send:
                        send_queue.put_nowait(item)

                    if ENGINE_RUN == (connection, run_id) and not GPU_LOCK.locked():
                        async with GPU_LOCK:
                            await asyncio.to_thread(ENGINE.reset_context)
                            ENGINE_RUN = None
                    flush_ms = round((time.perf_counter() - t0) * 1000.0, 2)
                    await safe_send_text(
                        json.dumps(
                            {
                                "type": "interrupted",
                                "run_id": run_id,
                                "turn_id": turn_id,
                                "flush_ms": flush_ms,
                            }
                        )
                    )

                elif mtype == "end_turn":
                    run_id = str(payload.get("run_id", ""))
                    turn_id = str(payload.get("turn_id", ""))
                    if run_id in cancelled_runs:
                        continue
                    if (
                        active_turn is not None
                        and active_turn.run_id == run_id
                        and active_turn.turn_id == turn_id
                    ):
                        flushed = enqueue_ready_slices(active_turn, flush_all=True)
                        total_chunks = active_turn.seq
                        active_turn = None
                        if flushed == 0:
                            infer_queue.put_nowait(
                                {
                                    "kind": "turn_done",
                                    "run_id": run_id,
                                    "turn_id": turn_id,
                                    "total_chunks": total_chunks,
                                }
                            )

                elif mtype == "ping":
                    await safe_send_text(
                        json.dumps(
                            {
                                "type": "pong",
                                "ts": payload.get("ts"),
                                "server_ts": int(time.time() * 1000),
                            }
                        )
                    )
    except WebSocketDisconnect:
        disconnected = True
    finally:
        disconnected = True
        while not infer_queue.empty():
            infer_queue.get_nowait()
        infer_queue.put_nowait(None)
        while not send_queue.empty():
            send_queue.get_nowait()
        await asyncio.gather(worker_task, return_exceptions=True)
        while not send_queue.empty():
            send_queue.get_nowait()
        send_queue.put_nowait(None)
        await asyncio.gather(sender_task, return_exceptions=True)


def main() -> None:
    global ENGINE
    parser = argparse.ArgumentParser(description="Momo SoulX-FlashHead Streaming Server")
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--port", type=int, default=int(os.environ.get("AVATAR_PORT", "8790")))
    parser.add_argument("--model-type", choices=["pro", "lite"], default=os.environ.get("FLASHHEAD_MODEL_TYPE", "pro"))
    parser.add_argument("--repo-dir", default=os.environ.get("FLASHHEAD_REPO_DIR", ""))
    parser.add_argument("--ckpt-dir", default=os.environ.get("FLASHHEAD_CKPT_DIR", ""))
    parser.add_argument("--wav2vec-dir", default=os.environ.get("FLASHHEAD_WAV2VEC_DIR", ""))
    parser.add_argument("--jpeg-quality", type=int, default=76)
    parser.add_argument("--image-format", choices=["jpeg", "webp"], default="jpeg")
    parser.add_argument(
        "--output-size",
        type=int,
        default=int(os.environ.get("FLASHHEAD_OUTPUT_SIZE", "0")),
        help="0 = auto (448x448 for paste-back patches, 512x512 for full frame); or explicit e.g. 384/448/512",
    )
    parser.add_argument(
        "--framing",
        choices=["auto-paste", "full", "crop-only"],
        default=os.environ.get("FLASHHEAD_FRAMING", "auto-paste"),
        help="auto-paste: crop head+neck at 512x512 and send pasteBox for seamless full-portrait compositing",
    )
    parser.add_argument(
        "--paste-back-on-server",
        action="store_true",
        help="Composite head patch back onto full portrait on server instead of browser canvas",
    )
    parser.add_argument("--face-crop", action="store_true", help="Alias for --framing auto-paste")
    parser.add_argument("--mock", action="store_true", help="Run protocol mock mode without GPU")
    args = parser.parse_args()

    ENGINE = FlashHeadEngine(
        repo_dir=args.repo_dir,
        ckpt_dir=args.ckpt_dir,
        wav2vec_dir=args.wav2vec_dir,
        model_type=args.model_type,
        jpeg_quality=args.jpeg_quality,
        image_format=args.image_format,
        use_face_crop=args.face_crop,
        framing=args.framing,
        output_size=args.output_size,
        paste_back_on_server=args.paste_back_on_server,
        mock=args.mock,
    )
    uvicorn.run(app, host=args.host, port=args.port, ws_max_size=32 * 1024 * 1024)


if __name__ == "__main__":
    main()
