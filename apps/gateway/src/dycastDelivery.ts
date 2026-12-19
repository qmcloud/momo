// Deduplicate the JSON that dycast forwards to the gateway. Its stock relay sends
// the whole batch, including repeats that its own list has already hidden.
type Entry = Record<string, any>;
type Counter = { value: number; expires: number };
type Counters = Map<string, Counter>;
const MAX_ENTRIES = 8192;
const TTL_MS = 5 * 60_000;

function id(value: unknown): string {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  return typeof value === "string" && value !== "0" && value.length <= 160 ? value : "";
}

export function createDycastDeliveryFilter(now = Date.now) {
  const packets: Counters = new Map();
  const groups: Counters = new Map();
  function read(map: Counters, key: string, time: number): number {
    const state = map.get(key);
    return state && state.expires > time ? state.value : 0;
  }
  function write(map: Counters, key: string, value: number, time: number) {
    map.delete(key);
    map.set(key, { value, expires: time + TTL_MS });
    if (map.size > MAX_ENTRIES) map.delete(map.keys().next().value!);
  }
  return (raw: Entry, gift: boolean, count?: number): { count?: number } | null => {
    const time = now();
    const method = id(raw.method);
    if (!method) return { count };
    const sender = id(raw.user?.id);
    const recipient = id(raw.toUser?.id);
    const giftId = id(raw.gift?.id);
    const room = id(raw.room?.id) || id(raw.roomId);
    const packetId = id(raw.id);
    const packetKey = packetId && JSON.stringify([method, room, sender, recipient, giftId, packetId]);
    if (packetKey && read(packets, packetKey, time)) return null;
    if (packetKey) write(packets, packetKey, 1, time);
    if (!gift) return { count };

    // Stock DyMessage omits groupId. Distinct packet IDs with no group cannot
    // be correlated reliably. In particular a lone repeatEnd may be the only
    // copy received. Keep it instead of guessing from nickname, gift or time.
    const groupId = id(raw.gift?.groupId) || id(raw.groupId);
    if (groupId && sender && giftId && count !== undefined && Number.isSafeInteger(count) && count > 0) {
      const key = JSON.stringify([room, sender, recipient, giftId, groupId]);
      const previous = read(groups, key, time);
      write(groups, key, Math.max(previous, count), time);
      return count > previous ? { count: count - previous } : null;
    }
    return { count };
  };
}
