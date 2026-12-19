"""SoulX-FlashHead real-time streaming engine adapter with GPU-vectorized paste-back and fast parallel encoding."""

from __future__ import annotations

import hashlib
import io
import os
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import numpy as np
from PIL import Image

try:
    import simplejpeg  # type: ignore

    _JPEG_ENCODER = "simplejpeg"

    def encode_jpeg_rgb(rgb: np.ndarray, quality: int = 84) -> bytes:
        return simplejpeg.encode_jpeg(np.ascontiguousarray(rgb), quality=quality, colorspace="RGB")

except Exception:
    try:
        import cv2  # type: ignore

        _JPEG_ENCODER = "cv2"

        def encode_jpeg_rgb(rgb: np.ndarray, quality: int = 84) -> bytes:
            ok, buf = cv2.imencode(".jpg", rgb[:, :, ::-1], [int(cv2.IMWRITE_JPEG_QUALITY), int(quality)])
            if not ok:
                raise RuntimeError("cv2.imencode failed")
            return buf.tobytes()

    except Exception:
        _JPEG_ENCODER = "pil"

        def encode_jpeg_rgb(rgb: np.ndarray, quality: int = 84) -> bytes:
            buf = io.BytesIO()
            Image.fromarray(rgb).save(buf, format="JPEG", quality=quality, optimize=False)
            return buf.getvalue()


def encode_frame_rgb(rgb: np.ndarray, quality: int = 84, image_format: str = "jpeg") -> bytes:
    if image_format == "webp":
        try:
            import cv2  # type: ignore

            ok, buf = cv2.imencode(".webp", rgb[:, :, ::-1], [int(cv2.IMWRITE_WEBP_QUALITY), int(quality)])
            if ok:
                return buf.tobytes()
        except Exception:
            pass
        buf_io = io.BytesIO()
        Image.fromarray(rgb).save(buf_io, format="WEBP", quality=quality, method=0)
        return buf_io.getvalue()
    return encode_jpeg_rgb(rgb, quality=quality)


def _detect_face_mediapipe(rgb: np.ndarray) -> Optional[Tuple[int, int, int, int, float]]:
    try:
        import mediapipe as mp  # type: ignore
    except Exception:
        return None
    h, w, _ = rgb.shape
    for model_sel in (1, 0):
        try:
            with mp.solutions.face_detection.FaceDetection(
                model_selection=model_sel, min_detection_confidence=0.45
            ) as detector:
                res = detector.process(rgb)
                if not res.detections:
                    continue
                best = max(res.detections, key=lambda d: float(d.score[0]) if d.score else 0.0)
                rb = best.location_data.relative_bounding_box
                fx = max(0, int(round(rb.xmin * w)))
                fy = max(0, int(round(rb.ymin * h)))
                fw = max(1, int(round(rb.width * w)))
                fh = max(1, int(round(rb.height * h)))
                return fx, fy, fw, fh, 2.45
        except Exception:
            continue
    return None


def _detect_face_haar(rgb: np.ndarray) -> Optional[Tuple[int, int, int, int, float]]:
    try:
        import cv2  # type: ignore
    except Exception:
        return None
    try:
        cascade_path = os.path.join(cv2.data.haarcascades, "haarcascade_frontalface_default.xml")
        if not os.path.exists(cascade_path):
            return None
        gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
        cascade = cv2.CascadeClassifier(cascade_path)
        faces = cascade.detectMultiScale(gray, scaleFactor=1.1, minNeighbors=5, minSize=(48, 48))
        if len(faces) == 0:
            return None
        fx, fy, fw, fh = max(faces, key=lambda b: int(b[2]) * int(b[3]))
        return int(fx), int(fy), int(fw), int(fh), 2.40
    except Exception:
        return None


def _detect_face_numpy_fallback(rgb: np.ndarray) -> Optional[Tuple[int, int, int, int, float]]:
    """Background-agnostic face detector fallback when mediapipe/cv2 are unavailable."""
    arr = rgb.astype(np.float32)
    h, w, _ = arr.shape
    if h < 128 or w < 128 or float(arr.std()) < 8.0:
        return None  # Uniform/synthetic test image (e.g. verify_protocol.py)

    r, g, b = arr[:, :, 0], arr[:, :, 1], arr[:, :, 2]
    cb = 128.0 - 0.168736 * r - 0.331264 * g + 0.5 * b
    cr = 128.0 + 0.5 * r - 0.418688 * g - 0.081312 * b
    yv = 0.299 * r + 0.587 * g + 0.114 * b
    # Exclude bright yellow/orange warm studio lamps (yv >= 238 or r-b >= 50) and dark shadows
    skin = (
        (cb >= 96.0)
        & (cb <= 130.0)
        & (cr >= 133.0)
        & (cr <= 169.0)
        & (yv > 122.0)
        & (yv < 238.0)
        & (r > b + 6.0)
        & ((r - b) < 50.0)
    )

    x_lo = int(w * 0.28)
    x_hi = int(w * 0.72)
    y_lo = int(h * 0.08)
    y_hi = int(h * 0.46)
    if y_hi <= y_lo or x_hi <= x_lo:
        return None
    sub = skin[y_lo:y_hi, x_lo:x_hi]
    sys_, sxs = np.where(sub)
    if len(sys_) < max(120, int(w * h * 0.003)):
        return None
    fy1 = y_lo + int(np.percentile(sys_, 2))
    # Cap downward search to stay above off-shoulder/chest skin
    y_cap = min(y_hi, fy1 + int(h * 0.26))
    sub2 = skin[fy1:y_cap, x_lo:x_hi]
    sys2, sxs2 = np.where(sub2)
    if len(sys2) < 80:
        return None
    fy2 = fy1 + int(np.percentile(sys2, 97))
    fx1 = x_lo + int(np.percentile(sxs2, 4))
    fx2 = x_lo + int(np.percentile(sxs2, 96))
    fw = max(1, fx2 - fx1)
    fh = max(1, fy2 - fy1)
    return fx1, fy1, fw, fh, 2.25


def compute_head_paste_plan(img: Image.Image) -> Optional[Tuple[Tuple[int, int, int, int], Dict[str, float]]]:
    """
    Detect face in a half-body/full-body portrait and compute:
      - pixel crop rectangle (x1, y1, x2, y2) covering head + hair + neck
      - normalized pasteBox dict for seamless feathered client-side compositing.
    Returns None if no face is detected or the portrait is already a tight headshot.
    """
    rgb = np.array(img.convert("RGB"), dtype=np.uint8)
    h, w, _ = rgb.shape
    detected = _detect_face_mediapipe(rgb) or _detect_face_haar(rgb) or _detect_face_numpy_fallback(rgb)
    if detected is None:
        return None

    fx, fy, fw, fh, scale = detected
    min_dim = min(w, h)
    side = int(round(max(fw, fh) * scale))
    side = max(int(round(min_dim * 0.38)), min(min_dim, side))

    if side >= int(round(min_dim * 0.86)):
        return None

    cx = fx + fw * 0.5
    cy = fy + fh * 0.52
    x1 = int(round(cx - side / 2.0))
    y1 = int(round(cy - side / 2.0))
    if y1 < int(round(h * 0.06)):
        y1 = 0
    x1 = max(0, min(w - side, x1))
    y1 = max(0, min(h - side, y1))
    x2 = x1 + side
    y2 = y1 + side

    paste_box: Dict[str, float] = {
        "x": round(x1 / w, 5),
        "y": round(y1 / h, 5),
        "w": round(side / w, 5),
        "h": round(side / h, 5),
        "featherLeft": 0.0 if x1 <= 2 else 0.18,
        "featherRight": 0.0 if x2 >= w - 2 else 0.18,
        "featherTop": 0.0 if y1 <= 2 else 0.16,
        "featherBottom": 0.0 if y2 >= h - 2 else 0.28,
    }
    return (x1, y1, x2, y2), paste_box


def build_border_ring_mask(h: int, w: int, paste_box: Dict[str, float]) -> np.ndarray:
    """Boolean mask selecting the feathered outer ring for fast color/luminance alignment."""
    ys = np.linspace(0.0, 1.0, h, dtype=np.float32)[:, None]
    xs = np.linspace(0.0, 1.0, w, dtype=np.float32)[None, :]
    ring = np.zeros((h, w), dtype=bool)
    if paste_box.get("featherLeft", 0.0) > 0:
        ring |= xs < 0.12
    if paste_box.get("featherRight", 0.0) > 0:
        ring |= xs > 0.88
    if paste_box.get("featherTop", 0.0) > 0:
        ring |= ys < 0.10
    if paste_box.get("featherBottom", 0.0) > 0:
        ring |= ys > 0.84
    if not ring.any():
        ring[:16, :] = True
    return ring


def build_feather_alpha(h: int, w: int, paste_box: Dict[str, float]) -> np.ndarray:
    """Smooth superellipse/feathered alpha mask (float32 HxWx1 in [0, 1]) for server paste-back."""
    u = np.linspace(0.0, 1.0, w, dtype=np.float32)[None, :]
    v = np.linspace(0.0, 1.0, h, dtype=np.float32)[:, None]

    def smooth(edge: float, dist: np.ndarray) -> np.ndarray:
        if edge <= 1e-4:
            return np.ones_like(dist, dtype=np.float32)
        t = np.clip(dist / edge, 0.0, 1.0)
        return t * t * (3.0 - 2.0 * t)

    a_l = smooth(float(paste_box.get("featherLeft", 0.16)), u)
    a_r = smooth(float(paste_box.get("featherRight", 0.16)), 1.0 - u)
    a_t = smooth(float(paste_box.get("featherTop", 0.0)), v)
    a_b = smooth(float(paste_box.get("featherBottom", 0.24)), 1.0 - v)
    lower = np.clip((v - 0.62) / 0.38, 0.0, 1.0)
    dx = np.abs(u - 0.5) * 2.0
    corner_taper = np.clip(1.0 - np.maximum(0.0, (dx - (0.78 - 0.26 * lower)) / 0.28), 0.0, 1.0)
    corner_taper = corner_taper * corner_taper * (3.0 - 2.0 * corner_taper)
    alpha = a_l * a_r * a_t * a_b * corner_taper
    return alpha[:, :, None].astype(np.float32)


@dataclass
class EngineMeta:
    backend: str
    model_type: str
    gpu: str
    fps: int
    slice_frames: int
    slice_ms: int
    sample_rate: int
    width: int
    height: int
    mime: str
    framing: str
    jpeg_encoder: str
    benchmark_fps: Optional[float]
    benchmark_rtf: Optional[float]


class FlashHeadEngine:
    """
    Wraps Soul-AILab/SoulX-FlashHead streaming pipeline with:
      - Automatic head+neck crop & normalized pasteBox metadata for seamless full-portrait compositing
      - GPU-vectorized border color alignment (<0.4ms for 24 frames)
      - Multi-threaded libjpeg-turbo/cv2/simplejpeg frame encoding (~25ms vs ~290ms single-thread PIL)
      - Content-hash caching of bound portrait + baked idle frames (0ms on repeated set_avatar)
    """

    def __init__(
        self,
        repo_dir: Optional[str] = None,
        ckpt_dir: Optional[str] = None,
        wav2vec_dir: Optional[str] = None,
        model_type: str = "pro",
        jpeg_quality: int = 84,
        image_format: str = "jpeg",
        use_face_crop: bool = False,
        framing: str = "auto-paste",
        output_size: int = 0,
        paste_back_on_server: bool = False,
        mock: bool = False,
    ) -> None:
        self.repo_dir = repo_dir or os.environ.get("FLASHHEAD_REPO_DIR", "")
        self.ckpt_dir = ckpt_dir or os.environ.get("FLASHHEAD_CKPT_DIR", "")
        self.wav2vec_dir = wav2vec_dir or os.environ.get("FLASHHEAD_WAV2VEC_DIR", "")
        self.model_type = model_type.lower()
        self.jpeg_quality = jpeg_quality
        self.image_format = image_format.lower() if image_format.lower() in ("jpeg", "webp") else "jpeg"
        self.mime = "image/webp" if self.image_format == "webp" else "image/jpeg"
        self.framing = framing if framing in ("auto-paste", "full", "crop-only") else "auto-paste"
        if use_face_crop and self.framing == "full":
            self.framing = "auto-paste"
        self.use_face_crop = self.framing == "crop-only"
        self.requested_output_size = max(0, int(output_size))
        self.paste_back_on_server = paste_back_on_server
        self.mock = mock
        self.last_encode_ms = 0.0

        self.fps = 25
        self.sample_rate = 16000
        self.slice_frames = 24
        self.cached_audio_duration = 8.0
        self.width = 512
        self.height = 512
        self.output_width = 512
        self.output_height = 512
        self.gpu_name = "CPU Mock"
        self.benchmark_fps = None
        self.benchmark_rtf = None

        self._audio_context = np.zeros(int(self.sample_rate * self.cached_audio_duration), dtype=np.float32)
        self._pipeline = None
        self._infer_mod = None
        self._has_portrait = False
        self._fallback_jpeg: Optional[bytes] = None
        self._encode_pool = ThreadPoolExecutor(max_workers=4, thread_name_prefix="fh-enc")

        # Portrait cache (avoid redundant 1.6s+ re-bake when same portrait is sent again)
        self._avatar_cache_hash: Optional[str] = None
        self._cached_idle_frames: Optional[List[bytes]] = None

        # Seamless paste-back state for the active portrait
        self.current_paste_box: Optional[Dict[str, float]] = None
        self._ref_ring_mask_ds: Optional[np.ndarray] = None  # 4x subsampled mask for fast CPU/GPU stats
        self._ref_ring_mean: Optional[np.ndarray] = None
        self._ref_ring_std: Optional[np.ndarray] = None
        self._torch_ring_mask_ds = None
        self._torch_ring_mean = None
        self._torch_ring_std = None
        # Temporal EMA state for flicker-free border luminance/color calibration across 25fps frames & slices
        self._ema_gain_np: Optional[np.ndarray] = None
        self._ema_shift_np: Optional[np.ndarray] = None
        self._ema_gain_torch = None
        self._ema_shift_torch = None
        self._server_base_rgb: Optional[np.ndarray] = None
        self._server_crop_rect: Optional[Tuple[int, int, int, int]] = None
        self._server_alpha: Optional[np.ndarray] = None

        if not self.mock:
            self._init_real_pipeline()

    def _init_real_pipeline(self) -> None:
        import torch

        if torch.cuda.is_available():
            self.gpu_name = torch.cuda.get_device_name(0)
        else:
            raise RuntimeError("CUDA GPU not available; pass --mock to test protocol without GPU")

        repo = Path(self.repo_dir or ".").resolve()
        if self.ckpt_dir:
            self.ckpt_dir = str(Path(self.ckpt_dir).resolve())
        if self.wav2vec_dir:
            self.wav2vec_dir = str(Path(self.wav2vec_dir).resolve())
        sys.path.insert(0, str(repo))
        previous_dir = Path.cwd()
        try:
            os.chdir(repo)
            from flash_head import inference as fh_infer  # type: ignore
        except ImportError as exc:
            raise ImportError(
                f"Cannot import flash_head.inference. Set FLASHHEAD_REPO_DIR to SoulX-FlashHead clone path. ({exc})"
            ) from exc
        finally:
            os.chdir(previous_dir)

        self._infer_mod = fh_infer
        self._pipeline = fh_infer.get_pipeline(
            world_size=1, ckpt_dir=self.ckpt_dir, model_type=self.model_type, wav2vec_dir=self.wav2vec_dir
        )
        params = fh_infer.get_infer_params()
        self.sample_rate = int(params["sample_rate"])
        self.fps = int(params["tgt_fps"])
        self.width, self.height = int(params["width"]), int(params["height"])
        self.output_width, self.output_height = self.width, self.height
        self.motion_frames = int(params["motion_frames_num"])
        frame_num = int(params["frame_num"])
        self.slice_frames = frame_num - self.motion_frames
        self.cached_audio_duration = float(params["cached_audio_duration"])
        self.audio_end = int(self.cached_audio_duration * self.fps)
        self.audio_start = self.audio_end - frame_num
        self._audio_context = np.zeros(int(self.sample_rate * self.cached_audio_duration), dtype=np.float32)

    @property
    def slice_samples(self) -> int:
        return int(round((self.slice_frames / self.fps) * self.sample_rate))

    @property
    def slice_bytes(self) -> int:
        return self.slice_samples * 2

    def get_meta(self) -> EngineMeta:
        return EngineMeta(
            backend="mock-flashhead" if self.mock else "soulx-flashhead",
            model_type=self.model_type,
            gpu=self.gpu_name,
            fps=self.fps,
            slice_frames=self.slice_frames,
            slice_ms=int(round((self.slice_frames / self.fps) * 1000)),
            sample_rate=self.sample_rate,
            width=self.output_width,
            height=self.output_height,
            mime=self.mime,
            framing=self.framing,
            jpeg_encoder=_JPEG_ENCODER,
            benchmark_fps=self.benchmark_fps,
            benchmark_rtf=self.benchmark_rtf,
        )

    def reset_context(self) -> None:
        """Reset TACC audio context and motion state on barge-in interrupt."""
        self._audio_context.fill(0.0)
        self._ema_gain_np = None
        self._ema_shift_np = None
        self._ema_gain_torch = None
        self._ema_shift_torch = None
        if not self.mock and self._has_portrait:
            self._pipeline.reset_person_name()

    def _calibrate_frame(self, frame_rgb: np.ndarray) -> np.ndarray:
        """Temporally smoothed CPU border ring color calibration (eliminates 25Hz brightness flicker)."""
        if self._ref_ring_mask_ds is None or self._ref_ring_mean is None or self._ref_ring_std is None:
            return frame_rgb
        ring_px = frame_rgb[::4, ::4][self._ref_ring_mask_ds].astype(np.float32)
        if ring_px.size == 0:
            return frame_rgb
        cur_mean = ring_px.mean(axis=0)
        cur_std = np.maximum(ring_px.std(axis=0), 6.0)
        raw_gain = 1.0 + (np.clip(self._ref_ring_std / cur_std, 0.94, 1.06) - 1.0) * 0.45
        raw_shift = np.clip((self._ref_ring_mean - cur_mean * raw_gain) * 0.45, -8.0, 8.0)
        if self._ema_gain_np is None or self._ema_shift_np is None:
            self._ema_gain_np = raw_gain
            self._ema_shift_np = raw_shift
        else:
            self._ema_gain_np = self._ema_gain_np * 0.85 + raw_gain * 0.15
            self._ema_shift_np = self._ema_shift_np * 0.85 + raw_shift * 0.15
        out = frame_rgb.astype(np.float32) * self._ema_gain_np[None, None, :] + self._ema_shift_np[None, None, :]
        return np.clip(out, 0.0, 255.0).astype(np.uint8)

    def _calibrate_batch_torch(self, video_tensor):
        """Temporally smoothed vectorized GPU border-ring color calibration (eliminates per-frame flicker)."""
        if self._ref_ring_mask_ds is None or self._ref_ring_mean is None or self._ref_ring_std is None:
            return video_tensor
        import torch

        device = video_tensor.device
        if self._torch_ring_mask_ds is None or self._torch_ring_mask_ds.device != device:
            self._torch_ring_mask_ds = torch.from_numpy(self._ref_ring_mask_ds).to(device=device)
            self._torch_ring_mean = torch.from_numpy(self._ref_ring_mean).to(device=device, dtype=torch.float32)
            self._torch_ring_std = torch.from_numpy(self._ref_ring_std).to(device=device, dtype=torch.float32)

        vf = video_tensor.to(torch.float32)
        sub = vf[:, ::4, ::4, :][:, self._torch_ring_mask_ds, :]
        # Use slice-wide mean/std + smooth EMA across consecutive slices so all 24 frames share a rock-steady tone!
        slice_mean = sub.mean(dim=(0, 1))
        slice_std = sub.std(dim=(0, 1)).clamp(min=6.0)
        raw_gain = 1.0 + ((self._torch_ring_std / slice_std).clamp(0.94, 1.06) - 1.0) * 0.45
        raw_shift = ((self._torch_ring_mean - slice_mean * raw_gain) * 0.45).clamp(-8.0, 8.0)
        if self._ema_gain_torch is None or self._ema_gain_torch.device != device:
            self._ema_gain_torch = raw_gain
            self._ema_shift_torch = raw_shift
        else:
            self._ema_gain_torch = self._ema_gain_torch * 0.7 + raw_gain * 0.3
            self._ema_shift_torch = self._ema_shift_torch * 0.7 + raw_shift * 0.3
        return (vf * self._ema_gain_torch[None, None, None, :] + self._ema_shift_torch[None, None, None, :]).clamp(0.0, 255.0)

    def _postprocess_frame(self, frame_rgb: np.ndarray, already_calibrated: bool = False) -> np.ndarray:
        frame = frame_rgb if already_calibrated else self._calibrate_frame(frame_rgb)
        if (
            self.paste_back_on_server
            and self._server_base_rgb is not None
            and self._server_crop_rect is not None
            and self._server_alpha is not None
        ):
            x1, y1, x2, y2 = self._server_crop_rect
            tw, th = x2 - x1, y2 - y1
            patch = np.array(
                Image.fromarray(frame).resize((tw, th), Image.Resampling.BILINEAR), dtype=np.float32
            )
            composed = self._server_base_rgb.copy()
            roi = composed[y1:y2, x1:x2].astype(np.float32)
            a = self._server_alpha
            composed[y1:y2, x1:x2] = np.clip(patch * a + roi * (1.0 - a), 0.0, 255.0).astype(np.uint8)
            return composed
        if frame.shape[1] != self.output_width or frame.shape[0] != self.output_height:
            try:
                import cv2  # type: ignore

                return cv2.resize(frame, (self.output_width, self.output_height), interpolation=cv2.INTER_AREA)
            except Exception:
                return np.array(
                    Image.fromarray(frame).resize((self.output_width, self.output_height), Image.Resampling.BILINEAR),
                    dtype=np.uint8,
                )
        return frame

    def _encode_frames_parallel(self, frames_rgb: np.ndarray, already_calibrated: bool = False) -> List[bytes]:
        def _enc_one(frame: np.ndarray) -> bytes:
            out = self._postprocess_frame(frame, already_calibrated=already_calibrated)
            return encode_frame_rgb(out, quality=self.jpeg_quality, image_format=self.image_format)

        if len(frames_rgb) <= 2:
            return [_enc_one(f) for f in frames_rgb]
        return list(self._encode_pool.map(_enc_one, frames_rgb))

    def bind_avatar_image(self, image_bytes: bytes, avatar_id: str) -> Tuple[Optional[List[bytes]], float, bool]:
        """
        Bind portrait image and compute pasteBox.
        Returns (cached_idle_frames_or_None, bind_ms, cache_hit).
        """
        t0 = time.perf_counter()
        img_hash = hashlib.sha256(image_bytes).hexdigest()
        if (
            self._avatar_cache_hash == img_hash
            and self._cached_idle_frames is not None
            and (self.mock or self._has_portrait)
        ):
            self.reset_context()
            return list(self._cached_idle_frames), (time.perf_counter() - t0) * 1000.0, True

        orig_img = Image.open(io.BytesIO(image_bytes)).convert("RGB")
        self.current_paste_box = None
        self._ref_ring_mask_ds = None
        self._ref_ring_mean = None
        self._ref_ring_std = None
        self._torch_ring_mask_ds = None
        self._torch_ring_mean = None
        self._torch_ring_std = None
        # Temporal EMA state for flicker-free border luminance/color calibration across 25fps frames & slices
        self._ema_gain_np: Optional[np.ndarray] = None
        self._ema_shift_np: Optional[np.ndarray] = None
        self._ema_gain_torch = None
        self._ema_shift_torch = None
        self._server_base_rgb = None
        self._server_crop_rect = None
        self._server_alpha = None
        self.output_width, self.output_height = self.width, self.height

        cond_img = orig_img
        internal_face_crop = self.framing == "crop-only"

        if self.framing == "auto-paste":
            plan = compute_head_paste_plan(orig_img)
            if plan is not None:
                crop_rect, paste_box = plan
                cond_img = orig_img.crop(crop_rect)
                internal_face_crop = False
                ref_512 = np.array(
                    cond_img.resize((self.width, self.height), Image.Resampling.LANCZOS), dtype=np.uint8
                )
                ring_mask = build_border_ring_mask(self.height, self.width, paste_box)
                ring_mask_ds = ring_mask[::4, ::4]
                ref_ds = ref_512[::4, ::4].astype(np.float32)
                # Exclude blown-out specular bokeh/rim pixels (>242) from border calibration ring
                valid_ring = ring_mask_ds & (ref_ds.max(axis=2) < 242.0)
                if not valid_ring.any():
                    valid_ring = ring_mask_ds
                ring_px = ref_ds[valid_ring]
                self._ref_ring_mask_ds = valid_ring
                self._ref_ring_mean = ring_px.mean(axis=0).astype(np.float32)
                self._ref_ring_std = np.maximum(ring_px.std(axis=0), 6.0).astype(np.float32)

                if self.paste_back_on_server:
                    ow, oh = orig_img.size
                    scale = min(1.0, 768.0 / max(ow, oh))
                    sw = max(64, int(round(ow * scale)) // 2 * 2)
                    sh = max(64, int(round(oh * scale)) // 2 * 2)
                    self.output_width, self.output_height = sw, sh
                    self._server_base_rgb = np.array(
                        orig_img.resize((sw, sh), Image.Resampling.LANCZOS), dtype=np.uint8
                    )
                    sx1 = int(round(paste_box["x"] * sw))
                    sy1 = int(round(paste_box["y"] * sh))
                    sx2 = min(sw, sx1 + max(16, int(round(paste_box["w"] * sw))))
                    sy2 = min(sh, sy1 + max(16, int(round(paste_box["h"] * sh))))
                    self._server_crop_rect = (sx1, sy1, sx2, sy2)
                    self._server_alpha = build_feather_alpha(sy2 - sy1, sx2 - sx1, paste_box)
                    self.current_paste_box = None
                else:
                    self.current_paste_box = paste_box
                    # Auto-size paste-back patch to 448x448 (cuts SSH payload ~24% while keeping ~1:1 Retina sharpness)
                    target_sz = self.requested_output_size if self.requested_output_size > 0 else 448
                    target_sz = max(256, min(self.width, target_sz)) // 2 * 2
                    self.output_width, self.output_height = target_sz, target_sz
        elif self.requested_output_size > 0:
            target_sz = max(256, min(self.width, self.requested_output_size)) // 2 * 2
            self.output_width, self.output_height = target_sz, target_sz

        img_resized = cond_img.resize((self.width, self.height), Image.Resampling.LANCZOS)
        rgb = np.array(img_resized, dtype=np.uint8)
        self._fallback_jpeg = encode_frame_rgb(
            self._postprocess_frame(rgb), quality=self.jpeg_quality, image_format=self.image_format
        )

        if self.mock:
            self._avatar_cache_hash = img_hash
            self._cached_idle_frames = [self._fallback_jpeg]
            return list(self._cached_idle_frames), (time.perf_counter() - t0) * 1000.0, False

        self._audio_context.fill(0.0)
        with tempfile.NamedTemporaryFile(suffix=".png") as portrait:
            img_resized.save(portrait, format="PNG")
            portrait.flush()
            self._infer_mod.get_base_data(self._pipeline, portrait.name, 42, internal_face_crop)
        self._has_portrait = True
        self._avatar_cache_hash = img_hash
        self._cached_idle_frames = None
        return None, (time.perf_counter() - t0) * 1000.0, False

    def bake_idle_slice(self) -> Tuple[List[bytes], float, float]:
        """Bake one silent slice for the natural blinking/breathing idle loop."""
        silence_pcm = np.zeros(self.slice_samples, dtype=np.int16).tobytes()
        frames, infer_ms, rtf = self.infer_slice(silence_pcm)
        self.benchmark_rtf = round(rtf, 3)
        self.benchmark_fps = round(len(frames) / max(0.001, infer_ms / 1000.0), 1)
        return frames, infer_ms, rtf

    def cache_idle_frames(self, frames: List[bytes]) -> None:
        self._cached_idle_frames = list(frames)

    def set_avatar_image(self, image_bytes: bytes, avatar_id: str) -> Tuple[List[bytes], float]:
        """Bind portrait and pre-bake 2 silent slices (with content-hash caching)."""
        t0 = time.perf_counter()
        cached, _, hit = self.bind_avatar_image(image_bytes, avatar_id)
        if cached is not None:
            return cached, (time.perf_counter() - t0) * 1000.0
        idle_jpegs: List[bytes] = []
        for _ in range(2):
            frames, _, _ = self.bake_idle_slice()
            idle_jpegs.extend(frames)
        self.reset_context()
        self.cache_idle_frames(idle_jpegs)
        return idle_jpegs, (time.perf_counter() - t0) * 1000.0

    def infer_slice(self, pcm16_bytes: bytes) -> Tuple[List[bytes], float, float]:
        """Run one streaming slice: 16kHz PCM16 -> list of encoded frames, infer_ms, rtf."""
        t0 = time.perf_counter()
        samples = np.frombuffer(pcm16_bytes, dtype="<i2").astype(np.float32) / 32768.0
        if not 0 < len(samples) <= self.slice_samples:
            raise ValueError("Expected a nonempty PCM slice up to the model slice length")
        duration_s = len(samples) / self.sample_rate
        frame_count = max(1, round(duration_s * self.fps))

        if self.mock:
            t_enc = time.perf_counter()
            jpeg = self._fallback_jpeg or encode_frame_rgb(
                np.zeros((self.output_height, self.output_width, 3), dtype=np.uint8),
                quality=self.jpeg_quality,
                image_format=self.image_format,
            )
            self.last_encode_ms = round((time.perf_counter() - t_enc) * 1000.0, 1)
            infer_ms = (time.perf_counter() - t0) * 1000.0
            rtf = infer_ms / (duration_s * 1000.0)
            return [jpeg] * frame_count, round(infer_ms, 1), round(rtf, 3)

        n = self.slice_samples
        if len(samples) < n:
            samples = np.pad(samples, (0, n - len(samples)))
        if n >= len(self._audio_context):
            self._audio_context[:] = samples[-len(self._audio_context) :]
        else:
            self._audio_context[:-n] = self._audio_context[n:]
            self._audio_context[-n:] = samples

        audio_emb = self._infer_mod.get_audio_embedding(
            self._pipeline, self._audio_context, self.audio_start, self.audio_end
        )
        import torch

        video = self._infer_mod.run_pipeline(self._pipeline, audio_emb)
        if len(video) == self.motion_frames + self.slice_frames:
            video = video[self.motion_frames :]
        if len(video) != self.slice_frames:
            raise ValueError(f"Expected {self.slice_frames} new video frames, got {len(video)}")

        t_enc = time.perf_counter()
        vid_slice = self._calibrate_batch_torch(video[:frame_count])
        if (
            not self.paste_back_on_server
            and (self.output_width != self.width or self.output_height != self.height)
        ):
            import torch.nn.functional as F

            # Antialiased GPU downscale (<0.2ms on RTX 4090) preserves eyelash/hairline crispness
            nchw = vid_slice.permute(0, 3, 1, 2)
            try:
                nchw = F.interpolate(
                    nchw,
                    size=(self.output_height, self.output_width),
                    mode="bilinear",
                    align_corners=False,
                    antialias=True,
                )
            except TypeError:
                nchw = F.interpolate(
                    nchw, size=(self.output_height, self.output_width), mode="bilinear", align_corners=False
                )
            vid_slice = nchw.permute(0, 2, 3, 1)
        vid = vid_slice.to(torch.uint8).cpu().numpy()
        jpegs = self._encode_frames_parallel(vid, already_calibrated=True)
        self.last_encode_ms = round((time.perf_counter() - t_enc) * 1000.0, 1)

        infer_ms = (time.perf_counter() - t0) * 1000.0
        rtf = infer_ms / (duration_s * 1000.0)
        return jpegs, round(infer_ms, 1), round(rtf, 3)
