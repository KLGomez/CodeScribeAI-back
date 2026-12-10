import {
  Controller,
  Get,
  Headers,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { InjectQueue } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { Connection } from 'mongoose';
import { Queue } from 'bullmq';
import * as crypto from 'crypto';
import { Public } from './common/decorators/public.decorator';
import { RedisService } from './common/redis/redis.service';

@Controller()
export class AppController {
  constructor(
    @InjectConnection() private readonly mongoConnection: Connection,
    private readonly redisService: RedisService,
    private readonly configService: ConfigService,
    @InjectQueue('analysis') private readonly analysisQueue: Queue,
  ) {}

  @Public()
  @Get()
  getHello(): { message: string; service: string; version: string } {
    return {
      message: 'CodeScribe AI Backend API',
      service: 'documentador-backend',
      version: '1.0.0',
    };
  }

  @Public()
  @Get('health')
  getHealth(): {
    status: string;
    timestamp: string;
    services: {
      mongodb: string;
    };
  } {
    const isMongoOk = this.mongoConnection.readyState === 1;
    return {
      status: isMongoOk ? 'ok' : 'degraded',
      timestamp: new Date().toISOString(),
      services: {
        mongodb: isMongoOk ? 'connected' : 'disconnected',
      },
    };
  }

  @Public()
  @Get('ready')
  async getReady(): Promise<{
    status: string;
    timestamp: string;
    services: {
      mongodb: string;
      redis: string;
    };
  }> {
    const isMongoOk = this.mongoConnection.readyState === 1;
    const isRedisOk = await this.redisService.ping();
    const payload = {
      status: isMongoOk && isRedisOk ? 'ready' : 'not_ready',
      timestamp: new Date().toISOString(),
      services: {
        mongodb: isMongoOk ? 'connected' : 'disconnected',
        redis: isRedisOk ? 'connected' : 'disconnected',
      },
    };

    if (!isMongoOk || !isRedisOk) {
      throw new ServiceUnavailableException(payload);
    }

    return payload;
  }

  @Public()
  @Get('ops/summary')
  async getOpsSummary(@Headers('x-internal-secret') internalSecret?: string) {
    const expectedSecret = this.configService.get<string>('aiService.secret') || '';
    const provided = internalSecret || '';

    const expectedBuf = Buffer.from(expectedSecret, 'utf8');
    const providedBuf = Buffer.from(provided, 'utf8');
    const isValid =
      expectedBuf.length > 0 &&
      expectedBuf.length === providedBuf.length &&
      crypto.timingSafeEqual(expectedBuf, providedBuf);

    if (!isValid) {
      throw new UnauthorizedException('Unauthorized internal access');
    }

    const isMongoOk = this.mongoConnection.readyState === 1;
    const isRedisOk = await this.redisService.ping();

    const now = new Date();
    const today = now.toISOString().slice(0, 10);
    const month = now.toISOString().slice(0, 7);

    const [
      dailyRaw,
      monthlyRaw,
      dailyRequestsRaw,
      dailyTokensRaw,
      redisPaused,
    ] = await Promise.all([
      this.redisService.get(`ops:daily_analyses:${today}`),
      this.redisService.get(`ops:monthly_analyses:${month}`),
      this.redisService.get(`ops:daily_requests:${today}`),
      this.redisService.get(`ops:daily_tokens:${today}`),
      this.redisService.get('ops:pause_analyses'),
    ]);

    let queueCounts: Record<string, number> | null = null;
    try {
      queueCounts = await this.analysisQueue.getJobCounts(
        'waiting',
        'active',
        'completed',
        'failed',
        'delayed',
      );
    } catch {
      queueCounts = null;
    }

    return {
      status: isMongoOk && isRedisOk ? 'ok' : 'degraded',
      timestamp: now.toISOString(),
      services: {
        mongodb: isMongoOk ? 'connected' : 'disconnected',
        redis: isRedisOk ? 'connected' : 'disconnected',
        redisFallback: this.redisService.isUsingFallback(),
      },
      analyses: {
        date: today,
        dailyCount: parseInt(dailyRaw || '0', 10) || 0,
        monthlyCount: parseInt(monthlyRaw || '0', 10) || 0,
        dailyRequests: parseInt(dailyRequestsRaw || '0', 10) || 0,
        dailyTokens: parseInt(dailyTokensRaw || '0', 10) || 0,
        maxDailyRequests: this.configService.get<number>(
          'ops.maxDailyGlobalRequests',
          40,
        ),
        maxDailyTokens: this.configService.get<number>(
          'ops.maxDailyGlobalTokens',
          1500000,
        ),
        pauseAnalyses:
          this.configService.get<boolean>('ops.pauseAnalyses', false) ||
          redisPaused === '1',
        demoEnabled: this.configService.get<boolean>('ops.demoEnabled', false),
      },
      queue: queueCounts,
    };
  }
}
