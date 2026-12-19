"""Byte-for-byte compatible binary codec for Momo Avatar Protocol (momo-avatar-v1)."""

from __future__ import annotations

import json
import struct
from typing import Any, Dict, List, Tuple

MOMO_AVATAR_PROTOCOL = "momo-avatar-v1"

TAG_AVATAR_VIDEO_CHUNK = 0x20
TAG_AVATAR_IDLE_LOOP = 0x21
TAG_AVATAR_AUDIO_INPUT = 0x30


def decode_audio_input(data: bytes) -> Tuple[Dict[str, Any], bytes]:
    """Decode [0x30 (1B)] [metaLen (uint32 LE)] [metaJSON] [pcm16 bytes]."""
    if len(data) < 5 or data[0] != TAG_AVATAR_AUDIO_INPUT:
        raise ValueError(f"Invalid audio input packet tag: {data[0] if data else None}")
    meta_len = struct.unpack_from("<I", data, 1)[0]
    meta_end = 5 + meta_len
    meta = json.loads(data[5:meta_end].decode("utf-8"))
    pcm = data[meta_end:]
    return meta, pcm


def encode_video_chunk(meta: Dict[str, Any], pcm: bytes, frames: List[bytes]) -> bytes:
    """Encode [0x20] [metaLen u32] [metaJSON] [audioLen u32] [pcm] [frameCount u16] ([flen u32][bytes])*."""
    meta_bytes = json.dumps(meta, separators=(",", ":")).encode("utf-8")
    parts = [
        struct.pack("<BI", TAG_AVATAR_VIDEO_CHUNK, len(meta_bytes)),
        meta_bytes,
        struct.pack("<I", len(pcm)),
        pcm,
        struct.pack("<H", len(frames)),
    ]
    for f in frames:
        parts.append(struct.pack("<I", len(f)))
        parts.append(f)
    return b"".join(parts)


def encode_idle_loop(meta: Dict[str, Any], frames: List[bytes]) -> bytes:
    """Encode [0x21] [metaLen u32] [metaJSON] [frameCount u16] ([flen u32][bytes])*."""
    meta_bytes = json.dumps(meta, separators=(",", ":")).encode("utf-8")
    parts = [
        struct.pack("<BI", TAG_AVATAR_IDLE_LOOP, len(meta_bytes)),
        meta_bytes,
        struct.pack("<H", len(frames)),
    ]
    for f in frames:
        parts.append(struct.pack("<I", len(f)))
        parts.append(f)
    return b"".join(parts)
