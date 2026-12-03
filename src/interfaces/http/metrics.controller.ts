import { Controller, Get, Header } from '@nestjs/common';
import { MetricsService } from '../../infrastructure/observability/metrics.service';

@Controller()
export class MetricsController {
  constructor(private readonly metrics: MetricsService) { }

  @Get('metrics')
  @Header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
  getMetrics(): string {
    return this.metrics.renderPrometheus();
  }
}
