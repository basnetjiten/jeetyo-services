import { Controller, Get, HttpCode, HttpStatus, Res } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { Response } from 'express';
import { Public } from '@app/common';
import { SupabaseService } from '@app/supabase';

type CheckStatus = 'ok' | 'error';
interface Check {
  status: CheckStatus;
  latency_ms: number;
  error?: string;
}

const CHECK_TIMEOUT_MS = 2500;
const DEEP_CACHE_MS = 10_000; // uptime monitors poll often; never amplify load on dependencies

async function timed(fn: () => PromiseLike<{ error: unknown } | unknown>): Promise<Check> {
  const started = Date.now();
  try {
    const result: any = await Promise.race([
      fn(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), CHECK_TIMEOUT_MS)),
    ]);
    if (result?.error) throw result.error;
    return { status: 'ok', latency_ms: Date.now() - started };
  } catch (err: any) {
    return {
      status: 'error',
      latency_ms: Date.now() - started,
      error: String(err?.message || err).slice(0, 200),
    };
  }
}

@ApiTags('health')
@Controller('health')
export class HealthController {
  private cached: { at: number; body: Record<string, unknown>; healthy: boolean } | null = null;

  constructor(private readonly supabase: SupabaseService) {}

  /** Liveness: process is up. No dependency calls — point the load balancer here. */
  @Public()
  @SkipThrottle()
  @Get('live')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Liveness probe (no dependencies)' })
  live() {
    return {
      status: 'ok',
      uptime: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    };
  }

  /** Readiness: Postgres, Auth and Storage reachable. 503 when any is down (for UptimeRobot/BetterStack). */
  @Public()
  @SkipThrottle()
  @Get()
  @ApiOperation({ summary: 'Deep health: database, auth, storage (cached 10 s; 503 if degraded)' })
  async check(@Res({ passthrough: true }) res: Response) {
    if (!this.cached || Date.now() - this.cached.at > DEEP_CACHE_MS) {
      const [db, auth, storage] = await Promise.all([
        timed(() => this.supabase.admin.from('app_config').select('key').limit(1)),
        timed(() => this.supabase.admin.auth.admin.listUsers({ page: 1, perPage: 1 })),
        timed(() => this.supabase.admin.storage.getBucket(this.supabase.kycBucket)),
      ]);
      const healthy = [db, auth, storage].every((c) => c.status === 'ok');
      this.cached = {
        at: Date.now(),
        healthy,
        body: {
          status: healthy ? 'ok' : 'degraded',
          checks: { db, auth, storage },
          timestamp: new Date().toISOString(),
          uptime: Math.round(process.uptime()),
          memory_mb: Math.round(process.memoryUsage().rss / 1024 / 1024),
          version: process.env.APP_VERSION || process.env.npm_package_version || 'dev',
        },
      };
    }
    res.status(this.cached.healthy ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE);
    return this.cached.body;
  }
}
