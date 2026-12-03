import { describe, expect, test } from 'bun:test';
import { MetricsService } from './metrics.service';

describe('MetricsService', () => {
  test('renders counters, gauges, and cumulative histogram buckets', () => {
    const metrics = new MetricsService();
    metrics.increment('wager_duplicates_total', { source: 'http' });
    metrics.setGauge('outbox_lag_ms', 125);
    metrics.observe('wager_processing_duration_ms', 5, { status: 'PROCESSED' });
    metrics.observe('wager_processing_duration_ms', 25, { status: 'PROCESSED' });

    const rendered = metrics.renderPrometheus();
    expect(rendered).toContain('wager_duplicates_total{source="http"} 1');
    expect(rendered).toContain('outbox_lag_ms 125');
    expect(rendered).toContain('wager_processing_duration_ms_bucket{le="5",status="PROCESSED"} 1');
    expect(rendered).toContain('wager_processing_duration_ms_bucket{le="+Inf",status="PROCESSED"} 2');
    expect(rendered).toContain('wager_processing_duration_ms_count{status="PROCESSED"} 2');
  });
});
