export type SayPriority = "enter" | "chat" | "gift" | "superchat" | "idle" | "manual";

export const SAY_PRIORITY_RANK: Record<SayPriority, number> = {
  enter: 0,
  idle: 0,
  chat: 1,
  gift: 2,
  superchat: 3,
  manual: 4,
};

export const MIN_SAY_INTERVAL_MS = 2500;
export const MAX_SAY_QUEUE = 6;

export interface SayQueueItem {
  id: number;
  text: string;
  priority: SayPriority;
  interrupt: boolean;
  enqueuedAt: number;
}

export interface EnqueueSayOptions {
  priority: SayPriority;
  interrupt?: boolean;
}

export interface LocAvatarSayQueueOptions {
  maxSize?: number;
  minIntervalMs?: number;
  send: (text: string, interrupt: boolean) => boolean;
  onDrop?: (item: SayQueueItem, reason: "overflow" | "send_failed") => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => NodeJS.Timeout;
  clearTimer?: (timer: NodeJS.Timeout) => void;
}

export interface EnqueueSayResult {
  accepted: boolean;
  dropped?: SayQueueItem;
  queueDepth: number;
  sentImmediately?: boolean;
}

/**
 * Paced, bounded queue for LocAvatar live speech.
 * - `interrupt` clears pending items and speaks immediately.
 * - Otherwise keeps at most `maxSize` (default 6) items and drops the lowest-priority oldest item
 *   (enter/idle < chat < gift < superchat < manual) when overflowing.
 * - Sends at most one line per `minIntervalMs` (default 2500ms).
 */
export class LocAvatarSayQueue {
  private readonly items: SayQueueItem[] = [];
  private readonly maxSize: number;
  private readonly minIntervalMs: number;
  private readonly sendFn: LocAvatarSayQueueOptions["send"];
  private readonly onDrop?: LocAvatarSayQueueOptions["onDrop"];
  private readonly now: () => number;
  private readonly setTimerFn: (fn: () => void, ms: number) => NodeJS.Timeout;
  private readonly clearTimerFn: (timer: NodeJS.Timeout) => void;
  private timer: NodeJS.Timeout | null = null;
  private lastSentAt = 0;
  private nextId = 1;
  private dropped = 0;
  private interrupted = 0;

  constructor(opts: LocAvatarSayQueueOptions) {
    this.maxSize = Math.max(1, opts.maxSize ?? MAX_SAY_QUEUE);
    this.minIntervalMs = Math.max(0, opts.minIntervalMs ?? MIN_SAY_INTERVAL_MS);
    this.sendFn = opts.send;
    this.onDrop = opts.onDrop;
    this.now = opts.now ?? (() => Date.now());
    this.setTimerFn = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimerFn = opts.clearTimer ?? ((timer) => clearTimeout(timer));
  }

  get depth(): number {
    return this.items.length;
  }

  get droppedCount(): number {
    return this.dropped;
  }

  get interruptedCount(): number {
    return this.interrupted;
  }

  enqueue(text: string, opts: EnqueueSayOptions): EnqueueSayResult {
    const trimmed = text.trim();
    if (!trimmed) return { accepted: false, queueDepth: this.items.length };
    const item: SayQueueItem = {
      id: this.nextId++,
      text: trimmed,
      priority: opts.priority,
      interrupt: Boolean(opts.interrupt),
      enqueuedAt: this.now(),
    };

    if (item.interrupt) {
      if (this.items.length > 0) {
        this.interrupted += this.items.length;
        this.items.length = 0;
      }
      this.clearTimer();
      const ok = this.sendFn(item.text, true);
      if (ok) {
        this.lastSentAt = this.now();
        return { accepted: true, queueDepth: 0, sentImmediately: true };
      }
      this.dropped += 1;
      this.onDrop?.(item, "send_failed");
      return { accepted: false, queueDepth: 0 };
    }

    // Insert ordered by priority (higher rank first), then FIFO by enqueue order.
    const rank = SAY_PRIORITY_RANK[item.priority];
    let insertAt = this.items.length;
    for (let i = 0; i < this.items.length; i++) {
      if (SAY_PRIORITY_RANK[this.items[i].priority] < rank) {
        insertAt = i;
        break;
      }
    }
    this.items.splice(insertAt, 0, item);

    let droppedItem: SayQueueItem | undefined;
    if (this.items.length > this.maxSize) {
      // Drop the lowest priority item; among ties drop the oldest queued.
      let dropIdx = 0;
      for (let i = 1; i < this.items.length; i++) {
        const cur = SAY_PRIORITY_RANK[this.items[i].priority];
        const best = SAY_PRIORITY_RANK[this.items[dropIdx].priority];
        if (cur < best || (cur === best && this.items[i].enqueuedAt < this.items[dropIdx].enqueuedAt)) {
          dropIdx = i;
        }
      }
      const [removed] = this.items.splice(dropIdx, 1);
      droppedItem = removed;
      this.dropped += 1;
      this.onDrop?.(removed, "overflow");
      if (removed.id === item.id) {
        return { accepted: false, dropped: removed, queueDepth: this.items.length };
      }
    }

    this.pump();
    return { accepted: true, dropped: droppedItem, queueDepth: this.items.length };
  }

  private clearTimer(): void {
    if (this.timer) {
      this.clearTimerFn(this.timer);
      this.timer = null;
    }
  }

  private schedulePump(delayMs: number): void {
    this.clearTimer();
    const timer = this.setTimerFn(() => {
      this.timer = null;
      this.pump();
    }, Math.max(0, delayMs));
    timer.unref?.();
    this.timer = timer;
  }

  pump(): void {
    if (this.items.length === 0) return;
    const waitMs = this.minIntervalMs - (this.now() - this.lastSentAt);
    if (waitMs > 0) {
      if (!this.timer) this.schedulePump(waitMs);
      return;
    }
    const next = this.items.shift();
    if (!next) return;
    const ok = this.sendFn(next.text, false);
    this.lastSentAt = this.now();
    if (!ok) {
      this.dropped += 1;
      this.onDrop?.(next, "send_failed");
    }
    if (this.items.length > 0) {
      this.schedulePump(this.minIntervalMs);
    }
  }

  reset(): void {
    this.clearTimer();
    this.items.length = 0;
  }
}
