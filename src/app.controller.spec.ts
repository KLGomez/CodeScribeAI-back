import { Test, TestingModule } from '@nestjs/testing';
import { getConnectionToken } from '@nestjs/mongoose';
import { getQueueToken } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { AppController } from './app.controller.js';
import { RedisService } from './common/redis/redis.service';

describe('AppController', () => {
  let appController: AppController;

  const mockConnection = {
    readyState: 1,
  };

  const mockRedisService = {
    ping: vi.fn().mockResolvedValue(true),
    get: vi.fn().mockResolvedValue(null),
    isUsingFallback: vi.fn().mockReturnValue(false),
  };

  const mockConfigService = {
    get: vi.fn().mockImplementation((key: string, defaultVal?: any) => {
      if (key === 'aiService.secret') return 'internal_secret_test_123';
      if (key === 'ops.pauseAnalyses') return false;
      if (key === 'ops.demoEnabled') return false;
      if (key === 'ops.maxDailyGlobalRequests') return 40;
      if (key === 'ops.maxDailyGlobalTokens') return 1500000;
      return defaultVal;
    }),
  };

  const mockQueue = {
    getJobCounts: vi.fn().mockResolvedValue({
      waiting: 0,
      active: 1,
      completed: 5,
      failed: 0,
      delayed: 0,
    }),
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    mockConnection.readyState = 1;
    mockRedisService.ping.mockResolvedValue(true);

    const app: TestingModule = await Test.createTestingModule({
      controllers: [AppController],
      providers: [
        {
          provide: getConnectionToken(),
          useValue: mockConnection,
        },
        {
          provide: RedisService,
          useValue: mockRedisService,
        },
        {
          provide: ConfigService,
          useValue: mockConfigService,
        },
        {
          provide: getQueueToken('analysis'),
          useValue: mockQueue,
        },
      ],
    }).compile();

    appController = app.get<AppController>(AppController);
  });

  describe('root', () => {
    it('should return service info', () => {
      const res = appController.getHello();
      expect(res.message).toBe('CodeScribe AI Backend API');
      expect(res.service).toBe('documentador-backend');
    });
  });

  describe('health', () => {
    it('should report ok status when mongo is connected', () => {
      const health = appController.getHealth();
      expect(health.status).toBe('ok');
      expect(health.services.mongodb).toBe('connected');
    });

    it('should report degraded status when mongo is disconnected', () => {
      mockConnection.readyState = 0;
      const health = appController.getHealth();
      expect(health.status).toBe('degraded');
      expect(health.services.mongodb).toBe('disconnected');
      mockConnection.readyState = 1;
    });
  });

  describe('ready', () => {
    it('should return ready when mongo and redis are connected', async () => {
      const res = await appController.getReady();
      expect(res.status).toBe('ready');
      expect(res.services).toEqual({
        mongodb: 'connected',
        redis: 'connected',
      });
    });

    it('should throw ServiceUnavailableException (503) when redis ping fails', async () => {
      mockRedisService.ping.mockResolvedValue(false);
      await expect(appController.getReady()).rejects.toThrow(
        ServiceUnavailableException,
      );
    });

    it('should throw ServiceUnavailableException (503) when mongo is disconnected', async () => {
      mockConnection.readyState = 0;
      await expect(appController.getReady()).rejects.toThrow(
        ServiceUnavailableException,
      );
    });
  });

  describe('ops/summary', () => {
    it('should reject missing or invalid X-Internal-Secret with UnauthorizedException', async () => {
      await expect(appController.getOpsSummary(undefined)).rejects.toThrow(
        UnauthorizedException,
      );
      await expect(appController.getOpsSummary('wrong_secret')).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('should return ops summary with daily counts and queue status when secret matches', async () => {
      mockRedisService.get.mockImplementation(async (key: string) => {
        if (key.startsWith('ops:daily_analyses:')) return '7';
        if (key.startsWith('ops:monthly_analyses:')) return '25';
        if (key.startsWith('ops:daily_requests:')) return '9';
        if (key.startsWith('ops:daily_tokens:')) return '225000';
        return null;
      });

      const summary = await appController.getOpsSummary('internal_secret_test_123');
      expect(summary.status).toBe('ok');
      expect(summary.analyses.dailyCount).toBe(7);
      expect(summary.analyses.monthlyCount).toBe(25);
      expect(summary.analyses.dailyRequests).toBe(9);
      expect(summary.analyses.dailyTokens).toBe(225000);
      expect(summary.analyses.maxDailyRequests).toBe(40);
      expect(summary.analyses.maxDailyTokens).toBe(1500000);
      expect(summary.queue).toEqual({
        waiting: 0,
        active: 1,
        completed: 5,
        failed: 0,
        delayed: 0,
      });
    });
  });
});
