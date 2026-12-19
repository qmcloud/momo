import type { WebSocket } from "ws";

export interface LocAvatarBindingInput {
  wsId: string;
  ws: WebSocket;
  subId: number;
  appMode: "1v1" | "live";
  /** Clears the per-WS local subscription state and unsubscribes from the hub. */
  release: (reason: string) => void;
}

export interface LocAvatarBinding extends LocAvatarBindingInput {
  mediaMode: "ws" | "livekit";
}

/**
 * Registry mapping LocAvatar hub subscription ids <-> browser WS ids.
 * Used for:
 * - ownership-aware cleanup when the hub closes (`detachAll`)
 * - per-subscriber media mode switches (ws fMP4 vs LiveKit)
 * - counting live subscribers
 */
export class LocAvatarBindingRegistry {
  private readonly bySubId = new Map<number, LocAvatarBinding>();
  private readonly byWsId = new Map<string, LocAvatarBinding>();

  register(input: LocAvatarBindingInput): LocAvatarBinding {
    const binding: LocAvatarBinding = { ...input, mediaMode: "ws" };
    // A WS only has one active LocAvatar subscription; release any stale one first.
    const previous = this.byWsId.get(input.wsId);
    if (previous && previous.subId !== input.subId) {
      this.bySubId.delete(previous.subId);
    }
    this.bySubId.set(input.subId, binding);
    this.byWsId.set(input.wsId, binding);
    return binding;
  }

  getBySubId(subId: number | null | undefined): LocAvatarBinding | null {
    if (subId === null || subId === undefined) return null;
    return this.bySubId.get(subId) ?? null;
  }

  getByWsId(wsId: string): LocAvatarBinding | null {
    return this.byWsId.get(wsId) ?? null;
  }

  detachSub(subId: number, reason: string): LocAvatarBinding | null {
    const binding = this.bySubId.get(subId);
    if (!binding) return null;
    this.bySubId.delete(subId);
    if (this.byWsId.get(binding.wsId)?.subId === subId) this.byWsId.delete(binding.wsId);
    binding.release(reason);
    return binding;
  }

  detachWs(wsId: string, reason: string): LocAvatarBinding | null {
    const binding = this.byWsId.get(wsId);
    if (!binding) return null;
    return this.detachSub(binding.subId, reason);
  }

  detachAll(reason: string): LocAvatarBinding[] {
    const all = Array.from(this.bySubId.values());
    this.bySubId.clear();
    this.byWsId.clear();
    for (const binding of all) {
      try {
        binding.release(reason);
      } catch {
        // release callbacks must never break cleanup
      }
    }
    return all;
  }

  setMediaMode(subId: number, mode: "ws" | "livekit"): LocAvatarBinding | null {
    const binding = this.bySubId.get(subId);
    if (!binding) return null;
    binding.mediaMode = mode;
    return binding;
  }

  countByMode(mode: "1v1" | "live"): number {
    let count = 0;
    for (const binding of this.bySubId.values()) {
      if (binding.appMode === mode) count += 1;
    }
    return count;
  }

  hasLiveSubscriber(): boolean {
    return this.countByMode("live") > 0;
  }

  get size(): number {
    return this.bySubId.size;
  }

  all(): LocAvatarBinding[] {
    return Array.from(this.bySubId.values());
  }
}
