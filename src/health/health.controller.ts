import { Controller, Get, Res } from '@nestjs/common';
import type { Response } from 'express';
import { ServiceStateService } from '../config/service-state.service';
import { ShutdownState } from './shutdown.state';

interface HealthBody {
  status: 'ok' | 'shutting_down';
  ledger?: 'restart_required';
}

@Controller('health')
export class HealthController {
  constructor(
    private readonly lifecycle: ShutdownState,
    private readonly state: ServiceStateService,
  ) {}

  /** Unauthenticated liveness with no tenant or session data: 503 once shutdown begins; a poisoned ledger is named but stays 200, as a restart revokes every durable key. */
  @Get()
  check(@Res({ passthrough: true }) res: Response): HealthBody {
    const ledger: Pick<HealthBody, 'ledger'> = this.state.isPoisoned() ? { ledger: 'restart_required' } : {};
    if (this.lifecycle.isShuttingDown()) {
      res.status(503);
      return { status: 'shutting_down', ...ledger };
    }
    return { status: 'ok', ...ledger };
  }
}
