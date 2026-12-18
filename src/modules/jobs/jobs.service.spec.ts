import { describe, it, expect, beforeEach, vi } from 'vitest';
import { HttpException, ServiceUnavailableException } from '@nestjs/common';
import { Types } from 'mongoose';
import { JobsService } from './jobs.service';
import { JobStatus } from './schemas/job.schema';

describe('JobsService (ACT-03, ACT-04, ACT-10)', () => {
  let service: JobsService;
  let pauseAnalyses = false;

  const userId = new Types.ObjectId().toString();
  const repoUrl = 'https://github.com/facebook/react';

  const mockJobModel = {
    findOne: vi.fn(),
    create: vi.fn(),
    updateOne: vi.fn().mockResolvedValue({ modifiedCount: 1 }),
    findOneAndUpdate: vi
      .fn()
      .mockReturnValue({ exec: vi.fn().mockResolvedValue({ userId, status: JobStatus.QUEUED }) }),
    updateMany: vi.fn(),
  };

  const mockQueue = {
    add: vi.fn(),
  };

  const mockUsersService = {
    findById: vi.fn(),
    analysisLimit: vi.fn().mockReturnValue(5),
    prepareQuota: vi.fn(),
    reserveAnalysis: vi.fn().mockResolvedValue(true),
    releaseAnalysis: vi.fn(),
  };

  const mockConfigService = {
    get: vi.fn().mockImplementation((key: string, defaultVal?: any) => {
      if (key === 'ops.pauseAnalyses') return pauseAnalyses;
      if (key === 'ops.maxDailyGlobalAnalyses') return 40;
      if (key === 'ops.maxDailyGlobalRequests') return 40;
      if (key === 'ops.maxDailyGlobalTokens') return 1500000;
      if (key === 'ops.estimatedTokensPerAnalysis') return 25000;
      if (key === 'ops.maxDailyUsdCap') return 2.0;
      if (key === 'ops.maxMonthlyUsdCap') return 20.0;
      if (key === 'ops.estimatedCostPerAnalysisUsd') return 0.05;
      if (key === 'demo.analysisLimit') return 2;
      if (key === 'demo.dailyAnalysisLimit') return 50;
      return defaultVal;
    }),
  };

  const mockRedisService = {
    get: vi.fn().mockResolvedValue(null),
    reserveBudget: vi.fn(),
    refundBudget: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    pauseAnalyses = false;
    mockRedisService.get.mockResolvedValue(null);
    mockRedisService.reserveBudget.mockResolvedValue(null);
    mockUsersService.findById.mockResolvedValue({
      _id: userId,
      plan: 'free',
      analysisCount: 0,
      isDemo: false,
    });
    mockJobModel.findOne.mockReturnValue({
      sort: vi.fn().mockReturnValue({
        exec: vi.fn().mockResolvedValue(null),
      }),
    });
    mockJobModel.create.mockResolvedValue({
      _id: new Types.ObjectId(),
      userId,
      repoUrl,
      status: JobStatus.QUEUED,
    });
    mockQueue.add.mockResolvedValue({ id: 'bull-1' });

    service = new JobsService(
      mockJobModel as any,
      mockQueue as any,
      mockUsersService as any,
      mockConfigService as any,
      mockRedisService as any,
      {
        publicRevision: vi.fn(),
      } as unknown as import('../ai-gateway/ai-gateway.service').AiGatewayService,
    );
  });

  it('debe rechazar con SERVICE_PAUSED (503) cuando ops.pauseAnalyses está activo', async () => {
    pauseAnalyses = true;

    await expect(service.create(userId, repoUrl)).rejects.toThrow(ServiceUnavailableException);
    expect(mockJobModel.create).not.toHaveBeenCalled();
  });

  it('debe rechazar con SERVICE_PAUSED (503) cuando ops:pause_analyses === "1" en Redis', async () => {
    mockRedisService.get.mockResolvedValueOnce('1');

    await expect(service.create(userId, repoUrl)).rejects.toThrow(ServiceUnavailableException);
  });

  it('debe retornar el job existente si ya hay uno en QUEUED o PROCESSING para ese userId y repoUrl (idempotencia)', async () => {
    const existingJob = {
      _id: new Types.ObjectId(),
      userId,
      repoUrl,
      status: JobStatus.PROCESSING,
    };
    mockJobModel.findOne.mockReturnValue({
      sort: vi.fn().mockReturnValue({
        exec: vi.fn().mockResolvedValue(existingJob),
      }),
    });

    const result = await service.create(userId, repoUrl);

    expect(result).toBe(existingJob);
    expect(mockRedisService.reserveBudget).not.toHaveBeenCalled();
    expect(mockJobModel.create).not.toHaveBeenCalled();
    expect(mockQueue.add).not.toHaveBeenCalled();
  });

  it('debe rechazar con 429 DAILY_CAP_REACHED cuando se supera el tope diario global', async () => {
    mockRedisService.reserveBudget.mockResolvedValueOnce('ops:daily_requests');

    let caught: any;
    try {
      await service.create(userId, repoUrl);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(HttpException);
    expect(caught.getStatus()).toBe(429);
    expect(caught.getResponse()).toMatchObject({ errorCode: 'DAILY_CAP_REACHED' });
    expect(mockQueue.add).not.toHaveBeenCalled();
    expect(mockUsersService.releaseAnalysis).toHaveBeenCalledTimes(1);
  });

  it('debe marcar el Job como ERROR (QUEUE_UNAVAILABLE) si falla analysisQueue.add', async () => {
    const createdId = new Types.ObjectId();
    mockJobModel.create.mockResolvedValue({
      _id: createdId,
      userId,
      repoUrl,
      status: JobStatus.QUEUED,
    });
    mockQueue.add.mockRejectedValueOnce(new Error('Redis down'));

    await expect(service.create(userId, repoUrl)).rejects.toThrow(ServiceUnavailableException);

    expect(mockUsersService.releaseAnalysis).toHaveBeenCalledWith(userId, createdId.toString());
    expect(mockRedisService.refundBudget).toHaveBeenCalledWith(String(createdId));
    expect(mockJobModel.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: createdId.toString(), status: JobStatus.QUEUED },
      {
        $unset: { activeRepo: 1 },
        $set: expect.objectContaining({
          status: JobStatus.ERROR,
          errorCode: 'QUEUE_UNAVAILABLE',
        }),
      },
    );
  });

  it('debe encolar con retención de 24h (86400s)', async () => {
    await service.create(userId, repoUrl);

    expect(mockQueue.add).toHaveBeenCalledWith(
      'analyze-repo',
      expect.objectContaining({ userId, repoUrl }),
      expect.objectContaining({
        attempts: 2,
        removeOnComplete: { age: 86400, count: 1000 },
        removeOnFail: { age: 86400, count: 1000 },
      }),
    );
  });

  it('debe medir ops:daily_requests y ops:daily_tokens en Redis y rechazar con 429 DAILY_CAP_REACHED e invitación a /demo al superar tokens diarios (S-2.3)', async () => {
    mockRedisService.reserveBudget.mockResolvedValueOnce('ops:daily_tokens');

    let caught: any;
    try {
      await service.create(userId, repoUrl);
    } catch (err) {
      caught = err;
    }

    expect(mockRedisService.reserveBudget).toHaveBeenCalledWith(
      expect.any(String),
      expect.arrayContaining([
        expect.objectContaining({
          key: expect.stringMatching(/^ops:daily_requests:\d{4}-\d{2}-\d{2}$/),
          amount: 1,
          ttl: 172800,
        }),
        expect.objectContaining({
          key: expect.stringMatching(/^ops:daily_tokens:/),
          amount: 25000,
          ttl: 172800,
        }),
      ]),
    );
    expect(caught).toBeInstanceOf(HttpException);
    expect(caught.getStatus()).toBe(429);
    expect(caught.getResponse()).toMatchObject({
      errorCode: 'DAILY_CAP_REACHED',
      message: expect.stringContaining('/demo'),
    });
    expect(mockQueue.add).not.toHaveBeenCalled();
    expect(mockUsersService.releaseAnalysis).toHaveBeenCalledTimes(1);
  });
});
