import { Injectable } from '@nestjs/common';

interface MetricPoint {
  name: string;
  labels: Record<string, string>;
  value: number;
}

interface HistogramPoint {
  name: string;
  labels: Record<string, string>;
  count: number;
  sum: number;
  buckets: number[];
}

const HISTOGRAM_BUCKETS = [1, 5, 10, 25, 50, 100, 250, 500, 1_000, 5_000, 30_000];

@Injectable()
export class MetricsService {
  private readonly counters = new Map<string, MetricPoint>();
  private readonly gauges = new Map<string, MetricPoint>();
  private readonly histograms = new Map<string, HistogramPoint>();

  increment(name: string, labels: Record<string, string> = {}): void {
    const key = metricKey(name, labels);
    const point = this.counters.get(key) ?? { name, labels: normalizedLabels(labels), value: 0 };
    point.value += 1;
    this.counters.set(key, point);
  }

  setGauge(name: string, value: number, labels: Record<string, string> = {}): void {
    if (!Number.isFinite(value)) {
      throw new Error(`Gauge ${name} requires a finite value`);
    }
    const key = metricKey(name, labels);
    this.gauges.set(key, { name, labels: normalizedLabels(labels), value });
  }

  observe(name: string, value: number, labels: Record<string, string> = {}): void {
    if (!Number.isFinite(value) || value < 0) {
      throw new Error(`Histogram ${name} requires a finite nonnegative value`);
    }
    const key = metricKey(name, labels);
    const point = this.histograms.get(key) ?? {
      name,
      labels: normalizedLabels(labels),
      count: 0,
      sum: 0,
      buckets: HISTOGRAM_BUCKETS.map(() => 0),
    };
    point.count += 1;
    point.sum += value;
    HISTOGRAM_BUCKETS.forEach((upperBound, index) => {
      if (value <= upperBound) {
        point.buckets[index] = (point.buckets[index] ?? 0) + 1;
      }
    });
    this.histograms.set(key, point);
  }

  renderPrometheus(): string {
    const lines: string[] = [];
    for (const point of this.counters.values()) {
      lines.push(`${point.name}${formatLabels(point.labels)} ${point.value}`);
    }
    for (const point of this.gauges.values()) {
      lines.push(`${point.name}${formatLabels(point.labels)} ${point.value}`);
    }
    for (const point of this.histograms.values()) {
      HISTOGRAM_BUCKETS.forEach((bound, index) => {
        const labels = { ...point.labels, le: String(bound) };
        lines.push(`${point.name}_bucket${formatLabels(labels)} ${point.buckets[index] ?? 0}`);
      });
      lines.push(`${point.name}_bucket${formatLabels({ ...point.labels, le: '+Inf' })} ${point.count}`);
      lines.push(`${point.name}_sum${formatLabels(point.labels)} ${point.sum}`);
      lines.push(`${point.name}_count${formatLabels(point.labels)} ${point.count}`);
    }
    return `${lines.join('\n')}${lines.length > 0 ? '\n' : ''}`;
  }
}

function metricKey(name: string, labels: Record<string, string>): string {
  return `${name}:${JSON.stringify(normalizedLabels(labels))}`;
}

function normalizedLabels(labels: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(labels).sort(([left], [right]) => left.localeCompare(right)),
  );
}

function formatLabels(labels: Record<string, string>): string {
  const entries = Object.entries(normalizedLabels(labels));
  if (entries.length === 0) {
    return '';
  }
  const rendered = entries
    .map(([key, value]) => `${key}="${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n')}"`)
    .join(',');
  return `{${rendered}}`;
}
