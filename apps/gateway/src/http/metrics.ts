export interface MetricsSnapshot {
  ts: number;
  counters: Record<string, number>;
  gauges: Record<string, number>;
  labels: Record<string, string>;
}

export interface MetricsStore {
  inc(name: string, delta?: number): void;
  setGauge(name: string, value: number): void;
  addGauge(name: string, delta: number): void;
  setLabel(name: string, value: string): void;
  get(name: string): number;
  snapshot(): MetricsSnapshot;
  toPrometheus(): string;
}

function sanitizeMetricName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_]/g, "_");
}

function prometheusValue(value: number): string {
  if (!Number.isFinite(value)) return "0";
  return Number.isInteger(value) ? String(value) : value.toFixed(3);
}

/**
 * Tiny in-process metrics store exposed on `/api/metrics`.
 * Counters are monotonic; gauges are point-in-time values. Labels are string states
 * (e.g. `locavatar_phase`) rendered as `name{value="..."} 1` for Prometheus.
 */
export function createMetricsStore(): MetricsStore {
  const counters = new Map<string, number>();
  const gauges = new Map<string, number>();
  const labels = new Map<string, string>();

  return {
    inc(name, delta = 1) {
      const key = sanitizeMetricName(name);
      counters.set(key, (counters.get(key) ?? 0) + delta);
    },
    setGauge(name, value) {
      const key = sanitizeMetricName(name);
      gauges.set(key, Number.isFinite(value) ? value : 0);
    },
    addGauge(name, delta) {
      const key = sanitizeMetricName(name);
      gauges.set(key, (gauges.get(key) ?? 0) + delta);
    },
    setLabel(name, value) {
      labels.set(sanitizeMetricName(name), String(value));
    },
    get(name) {
      const key = sanitizeMetricName(name);
      return gauges.get(key) ?? counters.get(key) ?? 0;
    },
    snapshot() {
      return {
        ts: Date.now(),
        counters: Object.fromEntries(counters),
        gauges: Object.fromEntries(gauges),
        labels: Object.fromEntries(labels),
      };
    },
    toPrometheus() {
      const lines: string[] = [];
      for (const [key, value] of gauges) lines.push(`momo_${key} ${prometheusValue(value)}`);
      for (const [key, value] of counters) lines.push(`momo_${key}_total ${prometheusValue(value)}`);
      for (const [key, value] of labels) {
        const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
        lines.push(`momo_${key}_info{value="${escaped}"} 1`);
      }
      return `${lines.join("\n")}\n`;
    },
  };
}
