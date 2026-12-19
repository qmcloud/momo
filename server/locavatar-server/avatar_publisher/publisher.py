#!/usr/bin/env python3
"""avatar_publisher (candidate) — moves LocAvatar media between the bridge and a LiveKit room.

Stage 0 probe, NOT yet validated on a GPU host. See README.md in this folder for the room
model, the tee alternative and the acceptance checklist.

What it does:
  1. Opens the single bridge WebSocket session (`/api/avatar-live/stream`), sends the first
     dialogue frame (LLM + optional system_prompt) and receives fMP4 media + stage events.
  2. Feeds the same fMP4 bytes to two ffmpeg pipes: raw RGB video (→ LiveKit VideoSource) and
     s16le 48 kHz stereo audio (→ LiveKit AudioSource), publishing `avatar` / `avatar-audio`.
  3. Subscribes to browser microphone tracks in the room and streams 16 kHz mono PCM back to
     the bridge in 640-byte (20 ms) binary frames (browser side does AEC/NS/AGC).

Dependencies: pip install "livekit>=0.18" aiohttp numpy  (+ ffmpeg on PATH).
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import json
import logging
import shutil
import sys
import time
from typing import Any

import aiohttp

try:
    from livekit import api, rtc
except ImportError:  # pragma: no cover - only runs on the GPU host
    print("The LiveKit Python SDK is required: pip install 'livekit>=0.18'", file=sys.stderr)
    raise

LOG = logging.getLogger("avatar-publisher")
BRIDGE_SAMPLE_RATE = 16000
BRIDGE_FRAME_BYTES = BRIDGE_SAMPLE_RATE // 50 * 2  # 640 bytes = 20 ms mono s16le
LIVEKIT_RATE = 48000
LIVEKIT_CHANNELS = 2
LIVEKIT_CHUNK_SAMPLES = LIVEKIT_RATE // 100  # 10 ms audio frames handed to LiveKit


def auth_headers(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"} if token else {}


async def fetch_status(session: aiohttp.ClientSession, base: str, token: str) -> dict[str, Any]:
    async with session.get(f"{base}/api/avatar-live/status", headers=auth_headers(token)) as resp:
        if resp.status != 200:
            raise SystemExit(f"bridge status -> HTTP {resp.status}: {await resp.text()}")
        return await resp.json()


def sign_livekit_token(args: argparse.Namespace) -> str:
    if args.token:
        with open(args.token, "r", encoding="utf-8") as handle:
            return handle.read().strip()
    if not (args.api_key and args.api_secret):
        raise SystemExit("Provide --api-key/--api-secret or a pre-signed JWT via --token")
    grants = api.VideoGrants(room_join=True, room=args.room, can_publish=True, can_subscribe=True,
                             can_publish_data=True, hidden=True)
    return (api.AccessToken(args.api_key, args.api_secret)
            .with_identity(args.identity)
            .with_name("LocAvatar Publisher")
            .with_grants(grants)
            .to_jwt())


class FfmpegPipe:
    """An ffmpeg decoder reading fragmented MP4 from stdin and emitting raw frames on stdout."""

    def __init__(self, fmt_args: list[str], label: str) -> None:
        ffmpeg = shutil.which("ffmpeg")
        if not ffmpeg:
            raise SystemExit("ffmpeg not found on PATH (required for the decode publisher)")
        cmd = [ffmpeg, "-hide_banner", "-loglevel", "error", "-f", "mp4", "-i", "pipe:0",
               "-fflags", "nobuffer", "-flags", "low_delay", *fmt_args, "-"]
        self.label = label
        self.proc = asyncio.create_subprocess_exec(
            *cmd,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        self._proc: asyncio.subprocess.Process | None = None

    async def start(self) -> None:
        self._proc = await self.proc
        LOG.info("started ffmpeg decoder %s (pid=%s)", self.label, self._proc.pid)

    def write(self, chunk: bytes) -> None:
        proc = self._proc
        if proc is None or proc.stdin is None or proc.returncode is not None:
            return
        try:
            proc.stdin.write(chunk)
        except (BrokenPipeError, ConnectionResetError):
            LOG.warning("ffmpeg pipe %s closed", self.label)

    async def flush(self) -> None:
        proc = self._proc
        if proc is not None and proc.stdin is not None and not proc.stdin.is_closing():
            with contextlib.suppress(Exception):
                await proc.stdin.drain()

    async def read(self, size: int) -> bytes:
        proc = self._proc
        if proc is None or proc.stdout is None:
            return b""
        try:
            return await proc.stdout.readexactly(size)
        except (asyncio.IncompleteReadError, ConnectionResetError):
            return b""

    async def close(self) -> None:
        proc = self._proc
        if proc is None:
            return
        with contextlib.suppress(Exception):
            if proc.stdin is not None:
                proc.stdin.close()
        with contextlib.suppress(Exception):
            await asyncio.wait_for(proc.wait(), timeout=3)
        if proc.returncode is None:
            proc.kill()


class Publisher:
    def __init__(self, args: argparse.Namespace) -> None:
        self.args = args
        self.base = args.bridge_url.rstrip("/")
        self.stop_event = asyncio.Event()
        self.width = args.width
        self.height = args.height
        self.ws: aiohttp.ClientWebSocketResponse | None = None
        self.session: aiohttp.ClientSession | None = None
        self.video_source: rtc.VideoSource | None = None
        self.audio_source: rtc.AudioSource | None = None
        self.room: rtc.Room | None = None
        self.mic_tasks: set[asyncio.Task] = set()
        self.pcm_buffer = bytearray()
        self.last_pcm_send = 0.0

    # ------------------------------------------------------------ bridge side
    async def open_bridge(self) -> None:
        args = self.args
        self.session = aiohttp.ClientSession()
        status = await fetch_status(self.session, self.base, args.bridge_token)
        self.width = self.width or int(status.get("output_width") or 0)
        self.height = self.height or int(status.get("output_height") or 0)
        if not self.width or not self.height:
            raise SystemExit("Could not determine bridge output size (pass --width/--height)")
        if status.get("session_active"):
            raise SystemExit("Bridge already has an active session: stop the gateway/other consumer "
                             "or POST /api/avatar-live/session/close first")
        url = self.base.replace("http://", "ws://").replace("https://", "wss://")
        url += f"/api/avatar-live/stream?rate={BRIDGE_SAMPLE_RATE}&language={args.language}"
        self.ws = await self.session.ws_connect(
            url, headers=auth_headers(args.bridge_token), max_msg_size=0, heartbeat=20)
        dialogue: dict[str, Any] = {
            "endpoint": args.llm_endpoint, "model": args.llm_model, "api_key": args.llm_api_key,
            "system_prompt": args.system_prompt, "history_limit": args.history_limit,
        }
        await self.ws.send_str(json.dumps({k: v for k, v in dialogue.items() if v not in ("", None)}))
        LOG.info("bridge session open (%dx%d, language=%s)", self.width, self.height, args.language)

    async def bridge_reader(self, video: FfmpegPipe, audio: FfmpegPipe) -> None:
        assert self.ws is not None
        async for msg in self.ws:
            if msg.type == aiohttp.WSMsgType.BINARY:
                chunk = bytes(msg.data)
                video.write(chunk)
                audio.write(chunk)
            elif msg.type == aiohttp.WSMsgType.TEXT:
                try:
                    event = json.loads(msg.data)
                except ValueError:
                    continue
                stage = event.get("stage")
                if stage in ("say_start", "reply_text", "speaking", "idle", "error", "llm_fallback"):
                    LOG.info("bridge event %s %s", stage, {k: v for k, v in event.items() if k != "stage"})
            elif msg.type in (aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.CLOSE, aiohttp.WSMsgType.ERROR):
                break
        LOG.warning("bridge stream ended; stopping publisher")
        self.stop_event.set()

    async def video_pump(self, pipe: FfmpegPipe) -> None:
        frame_bytes = self.width * self.height * 3
        assert self.video_source is not None
        while not self.stop_event.is_set():
            data = await pipe.read(frame_bytes)
            if len(data) != frame_bytes:
                break
            frame = rtc.VideoFrame(self.width, self.height, rtc.VideoFrameFormat.VIDEO_FORMAT_RGB24, data)
            self.video_source.capture_frame(frame)

    async def audio_pump(self, pipe: FfmpegPipe) -> None:
        chunk_bytes = LIVEKIT_CHUNK_SAMPLES * LIVEKIT_CHANNELS * 2
        assert self.audio_source is not None
        started = time.monotonic()
        sent = 0
        while not self.stop_event.is_set():
            data = await pipe.read(chunk_bytes)
            if len(data) != chunk_bytes:
                break
            frame = rtc.AudioFrame(data=data, sample_rate=LIVEKIT_RATE, num_channels=LIVEKIT_CHANNELS,
                                   samples_per_channel=LIVEKIT_CHUNK_SAMPLES)
            self.audio_source.capture_frame(frame)
            sent += 1
            # Pace the capture to real time so LiveKit does not receive the whole clip at once.
            target = started + sent * (LIVEKIT_CHUNK_SAMPLES / LIVEKIT_RATE)
            delay = target - time.monotonic()
            if delay > 0:
                await asyncio.sleep(delay)

    # ------------------------------------------------------------ livekit side
    async def join_room(self) -> None:
        args = self.args
        token = sign_livekit_token(args)
        self.room = rtc.Room()
        self.video_source = rtc.VideoSource(self.width, self.height)
        self.audio_source = rtc.AudioSource(LIVEKIT_RATE, LIVEKIT_CHANNELS)

        @self.room.on("track_subscribed")
        def on_track(track: rtc.Track, publication: Any, participant: rtc.RemoteParticipant) -> None:
            if participant.identity == args.identity:
                return
            if track.kind != rtc.TrackKind.KIND_AUDIO:
                return
            LOG.info("subscribed mic track from %s", participant.identity)
            task = asyncio.create_task(self.mic_pump(track, participant.identity))
            self.mic_tasks.add(task)
            task.add_done_callback(self.mic_tasks.discard)

        @self.room.on("disconnected")
        def on_disconnect(*_args: Any) -> None:
            LOG.warning("LiveKit room disconnected")
            self.stop_event.set()

        await self.room.connect(args.livekit_url, token)
        video_track = rtc.LocalVideoTrack.create_video_track("avatar", self.video_source)
        audio_track = rtc.LocalAudioTrack.create_audio_track("avatar-audio", self.audio_source)
        await self.room.local_participant.publish_track(
            video_track, rtc.TrackPublishOptions(source=rtc.TrackSource.SOURCE_CAMERA))
        await self.room.local_participant.publish_track(
            audio_track, rtc.TrackPublishOptions(source=rtc.TrackSource.SOURCE_MICROPHONE))
        LOG.info("published avatar tracks to room %s as %s", args.room, args.identity)

    async def mic_pump(self, track: rtc.Track, identity: str) -> None:
        """Forward a browser microphone track to the bridge as 16 kHz mono PCM frames."""
        stream = rtc.AudioStream(track, sample_rate=BRIDGE_SAMPLE_RATE, num_channels=1)
        try:
            async for event in stream:
                if self.stop_event.is_set() or self.ws is None:
                    break
                self.pcm_buffer.extend(event.frame.data.tobytes())
                # 20 ms pacing: flush whole 640-byte frames at most once per 20 ms.
                while len(self.pcm_buffer) >= BRIDGE_FRAME_BYTES:
                    if time.monotonic() - self.last_pcm_send < 0.015:
                        await asyncio.sleep(0.005)
                        continue
                    frame = bytes(self.pcm_buffer[:BRIDGE_FRAME_BYTES])
                    del self.pcm_buffer[:BRIDGE_FRAME_BYTES]
                    try:
                        await self.ws.send_bytes(frame)
                    except (ConnectionResetError, RuntimeError):
                        return
                    self.last_pcm_send = time.monotonic()
        except Exception as error:  # noqa: BLE001 - a dropped mic track must not kill the publisher
            LOG.warning("mic pump for %s stopped: %s", identity, error)
        finally:
            with contextlib.suppress(Exception):
                await stream.aclose()

    # ------------------------------------------------------------ lifecycle
    async def run(self) -> None:
        await self.open_bridge()
        video = FfmpegPipe(["-an", "-f", "rawvideo", "-pix_fmt", "rgb24"], "video")
        audio = FfmpegPipe(["-vn", "-f", "s16le", "-ac", str(LIVEKIT_CHANNELS), "-ar", str(LIVEKIT_RATE)],
                           "audio")
        try:
            await video.start()
            await audio.start()
            await self.join_room()
            tasks = [
                asyncio.create_task(self.bridge_reader(video, audio), name="bridge-reader"),
                asyncio.create_task(self.video_pump(video), name="video-pump"),
                asyncio.create_task(self.audio_pump(audio), name="audio-pump"),
            ]
            stopper = asyncio.create_task(self.stop_event.wait(), name="stop")
            done, _ = await asyncio.wait([*tasks, stopper], return_when=asyncio.FIRST_COMPLETED)
            for task in done:
                if task is not stopper and task.exception() is not None:
                    LOG.error("task %s failed: %s", task.get_name(), task.exception())
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
        finally:
            self.stop_event.set()
            for task in list(self.mic_tasks):
                task.cancel()
            await asyncio.gather(*self.mic_tasks, return_exceptions=True)
            await video.close()
            await audio.close()
            if self.room is not None:
                with contextlib.suppress(Exception):
                    await self.room.disconnect()
            await self.release_bridge()

    async def release_bridge(self) -> None:
        if self.ws is not None:
            with contextlib.suppress(Exception):
                await self.ws.close()
        if self.session is not None:
            with contextlib.suppress(Exception):
                async with self.session.post(f"{self.base}/api/avatar-live/session/close",
                                             headers=auth_headers(self.args.bridge_token),
                                             json={"force": True}) as resp:
                    LOG.info("bridge session/close -> %s", resp.status)
            await self.session.close()
            self.session = None


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--bridge-url", default="http://127.0.0.1:8894")
    parser.add_argument("--bridge-token", default="")
    parser.add_argument("--language", default="zh")
    parser.add_argument("--livekit-url", default="ws://127.0.0.1:7880")
    parser.add_argument("--api-key", default="")
    parser.add_argument("--api-secret", default="")
    parser.add_argument("--room", default="momo")
    parser.add_argument("--identity", default="avatar-publisher")
    parser.add_argument("--token", default="", help="optional file holding a pre-signed LiveKit JWT")
    parser.add_argument("--width", type=int, default=0)
    parser.add_argument("--height", type=int, default=0)
    parser.add_argument("--llm-endpoint", default="")
    parser.add_argument("--llm-model", default="")
    parser.add_argument("--llm-api-key", default="")
    parser.add_argument("--system-prompt", default="", help="persona prompt overriding DIALOGUE_PROMPTS")
    parser.add_argument("--history-limit", type=int, default=6)
    parser.add_argument("--log-level", default="INFO")
    return parser.parse_args()


async def main() -> None:
    args = parse_args()
    logging.basicConfig(level=getattr(logging, args.log_level.upper(), logging.INFO),
                        format="%(asctime)s %(levelname)s %(name)s %(message)s")
    publisher = Publisher(args)
    try:
        await publisher.run()
    except (KeyboardInterrupt, asyncio.CancelledError):
        pass


if __name__ == "__main__":
    with contextlib.suppress(KeyboardInterrupt):
        asyncio.run(main())
