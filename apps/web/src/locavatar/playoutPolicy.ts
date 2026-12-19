import type { AppMode } from "@momo/protocol";

/**
 * Pure playout / overflow policies for LocAvatarPlayer.
 *
 * The GPU encoder emits 1s GOPs inside 0.5s windows, so chasing a 0.35s target
 * causes continuous hard seeks and black frames. We instead park further behind
 * the live edge and only seek when latency drifts past target + margin, rate
 * limited to one seek every 2s.
 */
export interface PlayoutConfig {
  targetLatencySec: number;
  maxBufferSec: number;
  seekMarginSec: number;
  minSeekIntervalMs: number;
  maxQueueChunks: number;
  maxConsecutiveResets: number;
}

export const DEFAULT_PLAYOUT_CONFIG: PlayoutConfig = {
  targetLatencySec: 1.0,
  maxBufferSec: 6,
  seekMarginSec: 0.5,
  minSeekIntervalMs: 2000,
  maxQueueChunks: 480,
  maxConsecutiveResets: 3,
};

export function getPlayoutConfig(mode: AppMode): PlayoutConfig {
  if (mode === "live") {
    return {
      ...DEFAULT_PLAYOUT_CONFIG,
      targetLatencySec: 2.0,
      maxBufferSec: 10,
    };
  }
  return { ...DEFAULT_PLAYOUT_CONFIG, targetLatencySec: 1.0, maxBufferSec: 6 };
}

export interface SeekDecisionInput {
  latencySec: number;
  bufferedStart: number;
  bufferedEnd: number;
  targetLatencySec: number;
  seekMarginSec: number;
  minSeekIntervalMs: number;
  lastSeekAt: number;
  now: number;
}

/**
 * Returns the seek target when playback has drifted too far behind the live
 * edge, or null when no seek should be performed this tick.
 */
export function decideSeekTarget(input: SeekDecisionInput): number | null {
  const {
    latencySec,
    bufferedStart,
    bufferedEnd,
    targetLatencySec,
    seekMarginSec,
    minSeekIntervalMs,
    lastSeekAt,
    now,
  } = input;
  if (!Number.isFinite(latencySec) || !Number.isFinite(bufferedStart) || !Number.isFinite(bufferedEnd)) {
    return null;
  }
  if (bufferedEnd <= bufferedStart) return null;
  if (latencySec <= targetLatencySec + seekMarginSec) return null;
  if (lastSeekAt > 0 && now - lastSeekAt < minSeekIntervalMs) return null;
  const rawTarget = bufferedEnd - targetLatencySec;
  const target = Math.min(bufferedEnd - 0.05, Math.max(bufferedStart, rawTarget));
  if (!Number.isFinite(target)) return null;
  const currentTime = bufferedEnd - latencySec;
  if (Math.abs(target - currentTime) < 0.05) return null;
  if (target <= currentTime) return null;
  return target;
}

/** MSE append backlog above this threshold triggers a pipeline reset. */
export function shouldResetOnOverflow(queueLength: number, maxQueueChunks: number): boolean {
  return queueLength > maxQueueChunks;
}

/** After this many consecutive resets inside the window we stop retrying. */
export function exceededResetBudget(consecutiveResets: number, maxConsecutiveResets: number): boolean {
  return consecutiveResets > maxConsecutiveResets;
}
