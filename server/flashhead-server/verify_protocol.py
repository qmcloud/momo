"""Automated self-test for Codex to verify 100% Momo Avatar Protocol compatibility."""

from __future__ import annotations

import argparse
import asyncio
import base64
import io
import json
import struct
import time

import numpy as np
import websockets
from PIL import Image

from protocol import MOMO_AVATAR_PROTOCOL, TAG_AVATAR_AUDIO_INPUT, TAG_AVATAR_IDLE_LOOP, TAG_AVATAR_VIDEO_CHUNK


def make_test_image_b64() -> str:
    img = Image.new("RGB", (512, 512), color=(180, 175, 178))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode("ascii")


def encode_audio_input(run_id: str, turn_id: str, chunk_id: str, pcm: bytes) -> bytes:
    meta = json.dumps(
        {"run_id": run_id, "turn_id": turn_id, "chunk_id": chunk_id, "sample_rate": 16000},
        separators=(",", ":"),
    ).encode("utf-8")
    return struct.pack("<BI", TAG_AVATAR_AUDIO_INPUT, len(meta)) + meta + pcm


def inspect_media(packet: bytes, tag: int) -> tuple[dict, bytes, int]:
    assert isinstance(packet, bytes) and packet[0] == tag, "Unexpected media packet"
    meta_len = struct.unpack_from("<I", packet, 1)[0]
    offset = 5 + meta_len
    meta = json.loads(packet[5:offset])
    pcm = b""
    if tag == TAG_AVATAR_VIDEO_CHUNK:
        audio_len = struct.unpack_from("<I", packet, offset)[0]
        offset += 4
        pcm = packet[offset : offset + audio_len]
        offset += audio_len
    count = struct.unpack_from("<H", packet, offset)[0]
    offset += 2
    assert count > 0
    for _ in range(count):
        length = struct.unpack_from("<I", packet, offset)[0]
        offset += 4
        frame = packet[offset : offset + length]
        assert len(frame) == length
        with Image.open(io.BytesIO(frame)) as image:
            if meta["backend"] != "mock-avatar":
                assert image.format == "JPEG" and image.size == (meta["width"], meta["height"])
            image.load()
        offset += length
    assert offset == len(packet), "Trailing data in media packet"
    return meta, pcm, count


async def run_verify(url: str, image_path: str | None, require_gpu: bool = False, bake_timeout: int = 300) -> None:
    print(f"[verify] Connecting to {url} ...")
    async with websockets.connect(url, max_size=32 * 1024 * 1024) as ws:
        # 1. Expect ready
        raw = await asyncio.wait_for(ws.recv(), timeout=15)
        ready = json.loads(raw)
        assert ready["type"] == "ready", f"Expected ready, got {ready}"
        assert ready["protocol"] == MOMO_AVATAR_PROTOCOL
        if require_gpu:
            assert ready["backend"] == "soulx-flashhead", f"Expected GPU backend, got {ready['backend']}"
        print(f"[PASS 1/5] ready: backend={ready['backend']} model={ready['model_type']} gpu={ready['gpu']}")

        # 2. Send set_avatar -> expect avatar_ready + 0x21 idle_loop
        if image_path:
            with open(image_path, "rb") as f:
                b64 = base64.b64encode(f.read()).decode("ascii")
        else:
            b64 = make_test_image_b64()

        await ws.send(
            json.dumps(
                {
                    "type": "set_avatar",
                    "avatar_id": "verify-portrait.png",
                    "image_base64": b64,
                    "model_type": ready["model_type"],
                    "request_idle": True,
                }
            )
        )
        idle_frames = 0
        got_avatar_ready = False
        got_idle = False
        for _ in range(4):
            pkt = await asyncio.wait_for(ws.recv(), timeout=bake_timeout)
            if isinstance(pkt, str):
                j = json.loads(pkt)
                assert j.get("type") != "error", str(j)
                if j.get("type") == "avatar_ready":
                    assert j["avatar_id"] == "verify-portrait.png" and j["idle_frames"] > 0
                    idle_frames = j["idle_frames"]
                    got_avatar_ready = True
                    print(f"[PASS 2/5] avatar_ready: idle_frames={j['idle_frames']} bake_ms={j['bake_ms']}")
            else:
                idle, _, count = inspect_media(pkt, TAG_AVATAR_IDLE_LOOP)
                assert idle["avatarId"] == "verify-portrait.png" and count == idle_frames
                if require_gpu:
                    assert count == ready["slice_frames"] * 2
                got_idle = True
                print(f"[PASS 3/5] idle_loop binary packet received ({len(pkt)} bytes)")
            if got_avatar_ready and got_idle:
                break
        assert got_avatar_ready and got_idle, "Missing avatar_ready or idle_loop"

        # 3. Stream 1.2s of 16kHz PCM -> expect 0x20 video_chunk
        t0 = time.perf_counter()
        pcm = (np.sin(2 * np.pi * 440 * np.arange(int(16000 * 1.2)) / 16000.0) * 8000).astype(np.int16).tobytes()
        await ws.send(encode_audio_input("verify-run-1", "turn-1", "chunk-1", pcm))
        await ws.send(json.dumps({"type": "end_turn", "run_id": "verify-run-1", "turn_id": "turn-1"}))

        received = bytearray()
        sequence = 0
        total_frames = 0
        full_rtf = None
        receipts = []
        while len(received) < len(pcm):
            vpkt = await asyncio.wait_for(ws.recv(), timeout=60)
            assert isinstance(vpkt, bytes), str(vpkt)
            vmeta, audio, count = inspect_media(vpkt, TAG_AVATAR_VIDEO_CHUNK)
            sequence += 1
            assert audio and vmeta["chunkSeq"] == sequence and vmeta["sampleRate"] == 16000
            assert (vmeta["runId"], vmeta["turnId"]) == ("verify-run-1", "turn-1")
            if ready["backend"] != "mock-avatar":
                assert count == max(1, round(len(audio) * vmeta["fps"] / 32000))
            received.extend(audio)
            if vmeta["chunkIds"]:
                if ready["backend"] != "mock-avatar":
                    assert len(received) == len(pcm), "Early playback receipt"
                receipts.extend(vmeta["chunkIds"])
            if sequence == 1:
                full_rtf = vmeta["rtf"]
            total_frames += count
        assert received == pcm and receipts == ["chunk-1"]
        elapsed_ms = (time.perf_counter() - t0) * 1000
        print(
            f"[PASS 4/5] video_chunk: packets={sequence} pcm={len(received)} bytes frames={total_frames} "
            f"first_slice_rtf={full_rtf} wall={elapsed_ms:.1f}ms"
        )

        # 4. Test interrupt flush
        slice_bytes = ready["slice_frames"] * 32000 // ready["fps"]
        # Include a complete slice, queued work and a partial tail at barge-in.
        await ws.send(encode_audio_input("verify-run-2", "turn-2", "pending", bytes(2 * slice_bytes + 640)))
        await asyncio.sleep(0.05)
        await ws.send(json.dumps({"type": "interrupt", "run_id": "verify-run-2", "turn_id": "turn-2"}))
        while True:
            pkt = await asyncio.wait_for(ws.recv(), timeout=15)
            if isinstance(pkt, str):
                j = json.loads(pkt)
                if j.get("type") == "interrupted":
                    assert (j["run_id"], j["turn_id"]) == ("verify-run-2", "turn-2")
                    await ws.send(json.dumps({"type": "end_turn", "run_id": "verify-run-2", "turn_id": "turn-2"}))
                    await ws.send(encode_audio_input("verify-resume", "turn-3", "first", bytes(slice_bytes)))
                    reply = await asyncio.wait_for(ws.recv(), timeout=60)
                    resumed, resumed_audio, _ = inspect_media(reply, TAG_AVATAR_VIDEO_CHUNK)
                    assert resumed["runId"] == "verify-resume" and resumed_audio == bytes(slice_bytes)
                    print(f"[PASS 5/5] interrupt flush ok: flush_ms={j['flush_ms']} next turn resumed")
                    break

    print("\nALL 5 PROTOCOL CHECKS PASSED! Ready to connect Momo Web Workbench.")


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("--url", default="ws://127.0.0.1:8790/ws")
    p.add_argument("--image", default=None)
    p.add_argument("--require-gpu", action="store_true", help="Require a real SoulX-FlashHead backend")
    p.add_argument("--bake-timeout", type=int, default=300, help="Seconds for first avatar warmup")
    args = p.parse_args()
    asyncio.run(run_verify(args.url, args.image, args.require_gpu, args.bake_timeout))
