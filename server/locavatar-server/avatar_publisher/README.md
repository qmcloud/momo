# avatar_publisher — bridge media → LiveKit SFU (Stage 0 open item)

LiveKit is the recommended real-time transport for LocAvatar (`TRANSPORT=livekit`).
The gateway already:

- signs short-lived LiveKit JWTs (`apps/gateway/src/livekitToken.ts`, HS256,
  `role=publisher` for 1V1 browsers so they can publish their mic with browser AEC/NS/AGC,
  `role=subscriber` for `/stage` and `/admin`),
- keeps owning the control plane (`session.start/stop`, `locavatar.say`, `live.*`, danmaku queue),
- sends `livekit.token` right after a LocAvatar session starts when `LIVEKIT_URL/API_KEY/API_SECRET` are set.

What is missing is the hidden room participant that moves media between the bridge and LiveKit.
This folder documents that adapter; `publisher.py` is a candidate implementation that **must be
validated on the RTX 5090 host in Stage 0** (it cannot run on the Windows dev machine: LocAvatar is
Linux/CUDA only and the LiveKit Python SDK is not installed here).

## Room model

```
browser (1V1)  ──mic (Opus)──►  LiveKit room  ──►  avatar_publisher  ──PCM 640B/20ms──►  bridge WS
/stage /admin  ◄──H.264 + AAC── LiveKit room  ◄──  avatar_publisher  ◄──fMP4──          bridge WS
```

- `avatar_publisher` joins with `hidden=true`, publishes two tracks: `avatar` (H.264) and
  `avatar-audio` (48 kHz stereo), and subscribes to every remote microphone track.
- Uplink audio: LiveKit audio frames → mono 16 kHz s16le → 640-byte (20 ms) binary frames on the
  bridge `/api/avatar-live/stream?rate=16000&language=zh` socket. AEC/NS/AGC happen in the browser
  (`livekit-client` `setMicrophoneEnabled(true)`), so no PCM capture chain is needed.
- Downlink media: the publisher owns the single bridge WS session (the GPU allows one). Because
  the gateway also tracks session ownership for control, run **either**
  - `TRANSPORT=livekit` with the gateway in "control only" mode: publisher is the bridge WS owner,
    gateway receives `locavatar.status` from its own `/api/locavatar/status` polling (default path
    for Stage 0), **or**
  - the tee path (preferred long-term): patch `LiveMp4.encode`/`RtmpTee` to additionally expose an
    fMP4 pipe to the publisher so the gateway keeps its WS session and the publisher does not
    compete for the GPU slot.

  `publisher.py` implements the first (decode) path and requires that nothing else holds the bridge
  WS session. If the gateway already holds it, `/api/avatar-live/stream` answers 409 — make the
  publisher the only WS client or switch to the tee path.

## Two decode options

| Path | How | Cost | When |
| --- | --- | --- | --- |
| a) tee raw frames | worker frame + PCM tee → LiveKit `VideoSource`/`AudioSource` | saves one decode | after a small bridge patch, preferred if Stage 0 allows |
| b) PyAV/ffmpeg decode (this script) | fMP4 → ffmpeg rawvideo/s16le pipes → `VideoSource`/`AudioSource` | +1–2 CPU cores, +50–150 ms | works today with the four existing patches |

## Setup (GPU host)

```bash
# LiveKit single node (Go binary or Docker), config in livekit.yaml
livekit-server --config server/locavatar-server/avatar_publisher/livekit.yaml

# Publisher dependencies (separate venv is fine)
python3 -m venv /data/locavatar/pubvenv
/data/locavatar/pubvenv/bin/pip install "livekit>=0.18" aiohttp numpy
/data/locavatar/pubvenv/bin/python server/locavatar-server/avatar_publisher/publisher.py \
  --bridge-url http://127.0.0.1:8894 \
  --livekit-url ws://127.0.0.1:7880 \
  --api-key "$LIVEKIT_API_KEY" --api-secret "$LIVEKIT_API_SECRET" \
  --room momo --identity avatar-publisher \
  --bridge-token "$LOCAVATAR_BRIDGE_TOKEN" --language zh --token /data/locavatar/publisher.token
```

`--token` is an optional pre-signed LiveKit JWT (with `hidden=true`); otherwise the script signs one
with the API key/secret above.

## Stage 0 validation checklist

1. Start bridge → start LiveKit → start publisher → browser `/stage` subscribes and shows video.
2. 1V1 browser publishes mic (`role=publisher` token from gateway): confirm `mic_receiving` event on
   the bridge WS and that speech produces replies; listen for echo (AEC must suppress TTS playback).
3. Measure end-to-end glass-to-glass latency, A/V sync, publisher CPU (`top -H`), keyframe interval
   (≤2 s) and recovery after killing the publisher (bridge session must be released via
   `/api/avatar-live/session/close` before reconnecting).
4. If latency/CPU is unacceptable, switch to path (a) tee and re-measure, then keep `TRANSPORT=livekit`.
5. Fallback at any time: `TRANSPORT=ws` in the gateway uses MSE fMP4 in the browser (no LiveKit needed).

## Risks

- LocAvatar has no native LiveKit integration; keep the adapter thin and the control plane on the gateway.
- LiveKit needs reachable UDP/TCP ports (7880/7881/UDP range/TURN) and TLS for public browsers; behind
  Tailscale it works without opening anything.
- Video/audio timestamps must stay aligned (ffmpeg pipes share one fMP4 clock; expect ±100 ms drift that
  the browser jitter buffer absorbs — verify with the lip-sync test in Stage 0).
