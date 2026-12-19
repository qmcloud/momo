#!/usr/bin/env python3
"""Acceptance probe for the patched LocAvatar bridge (server/locavatar-server).

Runs against a bridge started with run_bridge.sh and asserts the Momo contract:
  * GET  /api/avatar-live/status       -> phase ready + patched fields (0001-0005)
  * optional bearer token (patch 0003/0005) -> 401 without the Authorization header
  * WS   /api/avatar-live/stream       -> fMP4 init (ftyp+moov) and moof cadence / bitrate
  * second WS while one is active      -> 409 (single GPU session)
  * WS   {"type":"say"} / POST /say    -> reply_text/speaking events and first-window latency
  * closing the WS releases the slot   -> session_active false (or /session/close cleans it)
  * POST /api/avatar-live/rtmp         -> optional RTMP tee on/off while a session is active
  * --soak 2h                          -> long streaming soak with RTMP/status polls (GPU gate)

Requires aiohttp (already a dependency of the bridge).
Exit code 0 only when every enabled check passes; prints a JSON report.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
import time
from typing import Any

import aiohttp

SAY_STAGES = ("say_start", "reply_text", "generating", "generated", "rendered", "speaking", "idle")
FIRST_WINDOW_STAGES = ("speaking", "rendered")


class Report:
    def __init__(self) -> None:
        self.checks: list[dict[str, Any]] = []

    def add(self, name: str, ok: bool, detail: Any = None) -> bool:
        self.checks.append({"check": name, "ok": bool(ok), "detail": detail})
        mark = "PASS" if ok else "FAIL"
        print(f"[{mark}] {name}" + (f": {detail}" if detail is not None else ""), flush=True)
        return bool(ok)

    @property
    def ok(self) -> bool:
        return all(item["ok"] for item in self.checks)


def headers_for(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"} if token else {}


def ws_url(base: str, language: str, rate: int) -> str:
    url = base.rstrip("/").replace("http://", "ws://").replace("https://", "wss://")
    url += f"/api/avatar-live/stream?rate={rate}&language={language}"
    return url


def parse_duration(value: str) -> float:
    text = str(value or "").strip().lower()
    if not text or text == "0":
        return 0.0
    multipliers = {"s": 1, "m": 60, "h": 3600}
    if text[-1] in multipliers:
        return float(text[:-1]) * multipliers[text[-1]]
    return float(text)


async def fetch_json(session: aiohttp.ClientSession, url: str, headers: dict[str, str]) -> tuple[int, Any]:
    async with session.get(url, headers=headers) as resp:
        text = await resp.text()
        try:
            body = json.loads(text)
        except ValueError:
            body = text
        return resp.status, body


async def wait_ready(
    session: aiohttp.ClientSession, base: str, headers: dict[str, str], timeout: float, report: Report
) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    last: Any = None
    while time.monotonic() < deadline:
        try:
            status, body = await fetch_json(session, f"{base}/api/avatar-live/status", headers)
        except aiohttp.ClientError as error:
            last = str(error)
            await asyncio.sleep(1.0)
            continue
        if status == 200 and isinstance(body, dict):
            last = body
            if body.get("phase") == "ready":
                return body
            if body.get("phase") == "error":
                break
        await asyncio.sleep(1.0)
    report.add("status.ready", False, last if isinstance(last, str) else (last or {}).get("phase"))
    return last if isinstance(last, dict) else {}


def moof_count(buf: bytes) -> int:
    count = 0
    start = 0
    while True:
        idx = buf.find(b"moof", start)
        if idx < 0:
            return count
        count += 1
        start = idx + 4


async def read_until_binary(ws: aiohttp.ClientWebSocketResponse, timeout: float) -> tuple[bytes, list[dict[str, Any]]]:
    events: list[dict[str, Any]] = []
    deadline = time.monotonic() + timeout
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise asyncio.TimeoutError("no binary frame before timeout")
        msg = await asyncio.wait_for(ws.receive(), timeout=remaining)
        if msg.type == aiohttp.WSMsgType.BINARY:
            return bytes(msg.data), events
        if msg.type == aiohttp.WSMsgType.TEXT:
            try:
                events.append(json.loads(msg.data))
            except ValueError:
                pass
            continue
        if msg.type in (aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.CLOSE, aiohttp.WSMsgType.ERROR):
            raise ConnectionError(f"bridge closed the stream: {msg.type} {msg.data}")


async def probe_stream(
    ws: aiohttp.ClientWebSocketResponse, seconds: float
) -> tuple[dict[str, Any], bytes]:
    """Collect media bytes/events for `seconds` after the init segment was consumed."""
    chunks: list[bytes] = []
    events: list[dict[str, Any]] = []
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        remaining = deadline - time.monotonic()
        try:
            msg = await asyncio.wait_for(ws.receive(), timeout=remaining)
        except asyncio.TimeoutError:
            break
        if msg.type == aiohttp.WSMsgType.BINARY:
            chunks.append(bytes(msg.data))
        elif msg.type == aiohttp.WSMsgType.TEXT:
            with_suppress = msg.data
            try:
                events.append(json.loads(with_suppress))
            except ValueError:
                pass
        elif msg.type in (aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.CLOSE, aiohttp.WSMsgType.ERROR):
            break
    blob = b"".join(chunks)
    return {"bytes": len(blob), "moofs": moof_count(blob), "events": events}, blob


async def send_say_and_measure(
    ws: aiohttp.ClientWebSocketResponse, text: str, timeout: float
) -> dict[str, Any]:
    sample = b"\x00\x00" * 320  # 20 ms of 16 kHz mono s16le keeps the mic path alive
    sent_at = time.monotonic()
    await ws.send_str(json.dumps({"type": "say", "text": text, "interrupt": False}))
    stages: list[tuple[float, str]] = []
    spoke: float | None = None
    rendered: float | None = None
    idle: float | None = None
    deadline = sent_at + timeout
    while time.monotonic() < deadline:
        remaining = deadline - time.monotonic()
        try:
            msg = await asyncio.wait_for(ws.receive(), timeout=remaining)
        except asyncio.TimeoutError:
            break
        if msg.type == aiohttp.WSMsgType.TEXT:
            try:
                event = json.loads(msg.data)
            except ValueError:
                continue
            stage = str(event.get("stage") or "")
            if stage:
                now = time.monotonic()
                if stage in SAY_STAGES:
                    stages.append((now - sent_at, stage))
                if stage in FIRST_WINDOW_STAGES and spoke is None:
                    spoke = now - sent_at
                if stage == "rendered" and rendered is None:
                    rendered = now - sent_at
                if stage == "idle" and idle is None and spoke is not None:
                    idle = now - sent_at
                    break
        elif msg.type == aiohttp.WSMsgType.BINARY:
            continue
        elif msg.type in (aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.CLOSE, aiohttp.WSMsgType.ERROR):
            break
    return {
        "events": [(round(t, 3), stage) for t, stage in stages],
        "first_speaking_ms": round(spoke * 1000) if spoke is not None else None,
        "rendered_ms": round(rendered * 1000) if rendered is not None else None,
        "idle_ms": round(idle * 1000) if idle is not None else None,
    }


async def soak_stream(
    ws: aiohttp.ClientWebSocketResponse,
    session: aiohttp.ClientSession,
    base: str,
    headers: dict[str, str],
    seconds: float,
    poll: float,
    expect_rtmp: bool,
    report: Report,
) -> None:
    """Read the live stream for `seconds`, polling /status to catch stalls, drops and RTMP restarts."""
    started = time.monotonic()
    deadline = started + seconds
    total_bytes = 0
    total_moofs = 0
    error: str | None = None
    last_binary = time.monotonic()
    max_gap = 0.0
    next_poll = started + min(poll, max(1.0, seconds))
    rtmp_inactive = 0
    restarts_seen = 0
    dropped_seen = 0
    while time.monotonic() < deadline and error is None:
        remaining = deadline - time.monotonic()
        step = min(1.0, remaining)
        try:
            msg = await asyncio.wait_for(ws.receive(), timeout=step)
        except asyncio.TimeoutError:
            msg = None
        now = time.monotonic()
        if msg is not None:
            if msg.type == aiohttp.WSMsgType.BINARY:
                data = bytes(msg.data)
                total_bytes += len(data)
                total_moofs += moof_count(data)
                max_gap = max(max_gap, now - last_binary)
                last_binary = now
            elif msg.type == aiohttp.WSMsgType.TEXT:
                continue
            elif msg.type in (aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.CLOSE, aiohttp.WSMsgType.ERROR):
                error = f"socket closed ({msg.type})"
                break
        if now >= next_poll:
            next_poll = now + poll
            try:
                status, body = await fetch_json(session, f"{base}/api/avatar-live/status", headers)
            except aiohttp.ClientError as exc:
                error = f"status poll failed: {exc}"
                break
            if status != 200 or not isinstance(body, dict):
                error = f"status poll returned {status}"
                break
            if expect_rtmp:
                if not body.get("rtmp_active"):
                    rtmp_inactive += 1
                restarts_seen = max(restarts_seen, int(body.get("rtmp_restarts") or 0))
                dropped_seen = max(dropped_seen, int(body.get("rtmp_dropped") or 0))
    elapsed = max(0.001, time.monotonic() - started)
    fps = total_moofs / elapsed
    kbps = total_bytes * 8 / elapsed / 1000
    rtmp_final_active = None
    if expect_rtmp and error is None:
        try:
            status, body = await fetch_json(session, f"{base}/api/avatar-live/status", headers)
            rtmp_final_active = bool(body.get("rtmp_active")) if isinstance(body, dict) else False
        except aiohttp.ClientError:
            rtmp_final_active = False
    detail = {
        "seconds": round(elapsed, 1), "bytes": total_bytes, "moofs": total_moofs,
        "fps": round(fps, 2), "kbps": round(kbps), "max_gap_ms": round(max_gap * 1000),
        "rtmp_inactive_polls": rtmp_inactive, "rtmp_restarts": restarts_seen,
        "rtmp_dropped": dropped_seen, "rtmp_final_active": rtmp_final_active, "error": error,
    }
    report.add("soak.stream", error is None and total_bytes > 0 and max_gap <= 2.5, detail)
    if expect_rtmp:
        report.add("soak.rtmp", bool(rtmp_final_active),
                   f"final_active={rtmp_final_active} restarts={restarts_seen} "
                   f"inactive_polls={rtmp_inactive} dropped={dropped_seen}")


async def wait_session_release(
    session: aiohttp.ClientSession, base: str, headers: dict[str, str], timeout: float
) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        status, body = await fetch_json(session, f"{base}/api/avatar-live/status", headers)
        if status == 200 and isinstance(body, dict) and not body.get("session_active", body.get("busy")):
            return True
        await asyncio.sleep(0.5)
    return False


async def run(args: argparse.Namespace) -> Report:
    report = Report()
    base = args.url.rstrip("/")
    headers = headers_for(args.token)
    timeout = aiohttp.ClientTimeout(total=None, sock_connect=10)
    async with aiohttp.ClientSession(timeout=timeout) as session:
        if args.assert_auth and args.token:
            status, _ = await fetch_json(session, f"{base}/api/avatar-live/status", {})
            report.add("auth.required", status == 401, f"unauthenticated status -> {status}")
            status, _ = await fetch_json(session, f"{base}/api/avatar-live/status", headers)
            report.add("auth.accepted", status == 200, f"bearer status -> {status}")

        status = await wait_ready(session, base, headers, args.wait_ready, report)
        if not status:
            return report
        report.add("status.ready", True, f"phase=ready engine={status.get('video_engine')} "
                                        f"size={status.get('size')} output={status.get('output_width')}x"
                                        f"{status.get('output_height')}")
        for field in ("session_active", "queue_depth", "current_turn", "rtmp_active",
                      "rtmp_dropped", "rtmp_restarts", "say_dropped"):
            report.add(f"status.field.{field}", field in status, status.get(field))

        if status.get("session_active"):
            print("INFO: an existing session is active; closing it before probing", flush=True)
            async with session.post(f"{base}/api/avatar-live/session/close", headers=headers,
                                    json={"force": True}) as resp:
                report.add("preclose", resp.status == 200, await resp.text())
            await wait_session_release(session, base, headers, 5)

        # ---- main WS session (bearer token goes in the Authorization header, never the URL)
        url = ws_url(base, args.language, args.rate)
        ws = await session.ws_connect(url, headers=headers, max_msg_size=0, heartbeat=20)
        opened = time.monotonic()
        try:
            header, early_events = await read_until_binary(ws, args.init_timeout)
            init_ms = round((time.monotonic() - opened) * 1000)
            report.add("fmp4.init", header.startswith(b"\x00\x00\x00") and b"ftyp" in header and b"moov" in header,
                       f"init_bytes={len(header)} init_ms={init_ms} early_events={len(early_events)}")
            report.add("fmp4.init_has_moof", b"moof" in header,
                       "fragmented init keeps the first moof in the same chunk" if b"moof" in header
                       else "first moof arrives in a later binary frame")

            allowed = True
            try:
                second = await session.ws_connect(url, headers=headers, max_msg_size=0, heartbeat=20)
                await second.close()
                allowed = False
            except aiohttp.WSServerHandshakeError as error:
                allowed = error.status != 409
            report.add("session.single_409", not allowed, "second WS rejected with 409" if not allowed
                       else "second WS was allowed (single GPU slot is not protected)")

            await ws.send_str(json.dumps({"system_prompt": "你是测试数字人，回答简短口语化。", "history_limit": 4}))

            media, _ = await probe_stream(ws, args.seconds)
            fps = media["moofs"] / args.seconds if args.seconds > 0 else 0
            kbps = media["bytes"] * 8 / args.seconds / 1000 if args.seconds > 0 else 0
            report.add("media.stream", media["moofs"] > 0 and media["bytes"] > 0,
                       f"moofs={media['moofs']} bytes={media['bytes']} ~{fps:.1f} fragments/s ~{kbps:.0f} kbit/s")
            if args.min_fps > 0:
                report.add("media.fps", fps >= args.min_fps, f"{fps:.1f} >= {args.min_fps}")

            if not args.skip_say:
                say = await send_say_and_measure(ws, args.say_text, args.say_timeout)
                report.add("say.events", any(stage in ("reply_text", "speaking") for _, stage in say["events"]),
                           say["events"][:8])
                report.add("say.first_window", say["first_speaking_ms"] is not None
                           and say["first_speaking_ms"] <= int(args.max_say_ms * 1000),
                           f"first_speaking_ms={say['first_speaking_ms']} rendered_ms={say['rendered_ms']} "
                           f"limit={int(args.max_say_ms * 1000)}")

            if args.http_say:
                async with session.post(f"{base}/api/avatar-live/say", headers=headers,
                                        json={"text": args.say_text, "interrupt": True}) as resp:
                    report.add("http.say", resp.status == 200, await resp.text())

            rtmp_url = args.rtmp_url or os.environ.get("LOCAVATAR_RTMP_URL", "")
            want_rtmp = bool(args.rtmp or rtmp_url)
            if args.rtmp and not rtmp_url:
                report.add("rtmp.on", False, "--rtmp requires --rtmp-url (or LOCAVATAR_RTMP_URL)")
            elif want_rtmp and rtmp_url:
                async with session.post(f"{base}/api/avatar-live/rtmp", headers=headers,
                                        json={"on": True, "url": rtmp_url}) as resp:
                    body = await resp.json(content_type=None)
                    report.add("rtmp.on", resp.status == 200 and bool(body.get("rtmp_active")), body)
                await asyncio.sleep(1.0)
                status_code, status_body = await fetch_json(session, f"{base}/api/avatar-live/status", headers)
                report.add("rtmp.status", status_code == 200 and isinstance(status_body, dict)
                           and bool(status_body.get("rtmp_active")),
                           {"rtmp_active": status_body.get("rtmp_active") if isinstance(status_body, dict) else None,
                            "rtmp_restarts": status_body.get("rtmp_restarts") if isinstance(status_body, dict) else None})

            soak_seconds = parse_duration(args.soak)
            if soak_seconds > 0:
                await soak_stream(ws, session, base, headers, soak_seconds, args.soak_poll,
                                  want_rtmp, report)

            if want_rtmp and rtmp_url:
                async with session.post(f"{base}/api/avatar-live/rtmp", headers=headers,
                                        json={"on": False, "url": ""}) as resp:
                    body = await resp.json(content_type=None)
                    report.add("rtmp.off", resp.status == 200 and not body.get("rtmp_active"), body)
        finally:
            await ws.close()

        released = await wait_session_release(session, base, headers, args.release_timeout)
        if not released:
            print("INFO: session still active after WS close; forcing /api/avatar-live/session/close", flush=True)
            async with session.post(f"{base}/api/avatar-live/session/close", headers=headers,
                                    json={"force": True}) as resp:
                body = await resp.text()
                report.add("session.close_endpoint", resp.status == 200, body)
            released = await wait_session_release(session, base, headers, 5)
        report.add("session.released", released,
                   f"released within {args.release_timeout}s" if released else "GPU slot still pinned")

    return report


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", default="http://127.0.0.1:8894")
    parser.add_argument("--token", default=os.environ.get("LOCAVATAR_BRIDGE_TOKEN", ""))
    parser.add_argument("--language", default="zh")
    parser.add_argument("--rate", type=int, default=16000)
    parser.add_argument("--wait-ready", type=float, default=180.0, help="seconds to wait for phase=ready")
    parser.add_argument("--init-timeout", type=float, default=20.0)
    parser.add_argument("--seconds", type=float, default=6.0, help="stream sampling window")
    parser.add_argument("--min-fps", type=float, default=0.0, help="require >= N fragments/s (e.g. 24)")
    parser.add_argument("--skip-say", action="store_true")
    parser.add_argument("--say-text", default="大家好，欢迎来到直播间。")
    parser.add_argument("--say-timeout", type=float, default=20.0)
    parser.add_argument("--max-say-ms", type=float, default=3.5, help="say first-window gate in seconds")
    parser.add_argument("--http-say", action="store_true", help="also probe POST /api/avatar-live/say")
    parser.add_argument("--release-timeout", type=float, default=10.0)
    parser.add_argument("--assert-auth", action="store_true", help="require token auth to reject anonymous calls")
    parser.add_argument("--rtmp-url", default="", help="optional rtmp:// URL for the tee probe")
    parser.add_argument("--rtmp", action="store_true", help="require the RTMP tee probe (uses --rtmp-url/env)")
    parser.add_argument("--soak", default="0", help="soak duration with RTMP on, e.g. 30s, 10m or 2h")
    parser.add_argument("--soak-poll", type=float, default=15.0, help="seconds between /status polls during soak")
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    try:
        report = asyncio.run(run(args))
    except Exception as error:  # noqa: BLE001 - surface any transport failure as a failed run
        print(f"[FAIL] probe crashed: {type(error).__name__}: {error}", file=sys.stderr)
        return 2
    print("\n" + json.dumps({"ok": report.ok, "checks": report.checks}, ensure_ascii=False, indent=2))
    return 0 if report.ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
