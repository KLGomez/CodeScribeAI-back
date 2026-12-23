import { describe, it, expect, beforeEach, vi } from 'vitest';
import { HttpException } from '@nestjs/common';
import { UnrecoverableError } from 'bullmq';
import { JobsProcessor } from './jobs.processor';
import { JobStatus } from './schemas/job.schema';

describe('JobsProcessor (ACT-04)', () => {
  let processor: JobsProcessor;

  const mockJobsService = {
    updateStatus: vi.fn().mockResolvedValue(true),
    complete: vi.fn(),
    claimDispatch: vi.fn().mockResolvedValue(true),
    recordUsage: vi.fn(),
  };
  const mockAiGatewayService = { waitUntilReady: vi.fn(), analyze: vi.fn() };
  const mockDocumentationService = { create: vi.fn(), findByJob: vi.fn().mockResolvedValue(null) };
  const mockUsersService = { findByIdWithToken: vi.fn() };
  const mockConfigService = { get: vi.fn().mockReturnValue('dev_encryption_key_32_bytes_ok!!') };

  beforeEach(() => {
    vi.clearAllMocks();
    mockUsersService.findByIdWithToken.mockResolvedValue({
      _id: 'user-1',
      githubToken: '',
    });
    processor = new JobsProcessor(
      mockJobsService as any,
      mockAiGatewayService as any,
      mockDocumentationService as any,
      mockUsersService as any,
      mockConfigService as any,
    );
  });

  it('anuncia el análisis antes de llamar al motor y luego pasa al guardado', async () => {
    const id = '507f1f77bcf86cd799439011';
    mockAiGatewayService.analyze.mockImplementationOnce(async () => {
      expect(mockJobsService.updateStatus).toHaveBeenLastCalledWith(
        id, JobStatus.PROCESSING, expect.objectContaining({ stage: 'analizando_y_generando' }),
      );
      return { markdown: '## Resultado', sections: ['Resultado'], tokensUsed: 12 };
    });
    mockDocumentationService.create.mockResolvedValueOnce({ _id: id });
    await processor.process({
      data: { jobId: id, userId: id, repoUrl: 'https://github.com/a/b' },
    } as Parameters<JobsProcessor['process']>[0]);
    expect(mockJobsService.updateStatus.mock.calls.map((call) => call[2].stage)).toEqual([
      'conectando', 'analizando_y_generando', 'guardando',
    ]);
    expect(mockJobsService.complete).toHaveBeenCalledOnce();
  });

  it('libera la reserva si el motor confirma una pausa sin llamadas tras el envío', async () => {
    mockAiGatewayService.analyze.mockRejectedValueOnce(
      new HttpException({ errorCode: 'SERVICE_PAUSED', message: 'Pausa', calls: [] }, 503),
    );
    await expect(processor.process({
      data: { jobId: 'paused', userId: 'u', repoUrl: 'https://github.com/a/b' },
      attemptsMade: 0,
      opts: { attempts: 2 },
    } as Parameters<JobsProcessor['process']>[0])).rejects.toThrow(UnrecoverableError);
    expect(mockJobsService.updateStatus).toHaveBeenLastCalledWith(
      'paused', JobStatus.ERROR,
      { errorCode: 'SERVICE_PAUSED', errorMessage: 'Pausa', dispatched: false },
      false, false,
    );
  });

  it('no despacha si falla el arranque ni cierra el envío de otro worker', async () => {
    mockAiGatewayService.waitUntilReady.mockRejectedValueOnce(new Error('cold'));
    await expect(
      processor.process({
        data: { jobId: 'cold', userId: 'u', repoUrl: 'https://github.com/a/b' },
        attemptsMade: 0,
        opts: { attempts: 2 },
      } as any),
    ).rejects.toThrow(UnrecoverableError);
    expect(mockJobsService.claimDispatch).not.toHaveBeenCalled();
    expect(mockAiGatewayService.analyze).not.toHaveBeenCalled();
    expect(mockJobsService.updateStatus).toHaveBeenCalledWith(
      'cold',
      JobStatus.ERROR,
      expect.anything(),
      false,
      true,
    );
  });

  it('debe marcar JobStatus.ERROR inmediatamente y lanzar UnrecoverableError ante errores 4xx', async () => {
    mockAiGatewayService.analyze.mockRejectedValueOnce(
      new HttpException({ errorCode: 'REPO_NOT_FOUND', message: 'No encontrado' }, 404),
    );

    await expect(
      processor.process({
        data: { jobId: 'job-1', userId: 'user-1', repoUrl: 'https://github.com/a/b' },
        attemptsMade: 0,
        opts: { attempts: 2 },
      } as any),
    ).rejects.toThrow(UnrecoverableError);

    expect(mockJobsService.updateStatus).toHaveBeenCalledWith(
      'job-1',
      JobStatus.ERROR,
      { errorCode: 'REPO_NOT_FOUND', errorMessage: 'No encontrado' },
      false,
      false,
    );
  });

  it('no debe marcar JobStatus.ERROR en intento intermedio de error 5xx reintentable', async () => {
    mockAiGatewayService.analyze.mockRejectedValueOnce(
      new HttpException({ errorCode: 'AI_BUSY', message: 'Temporalmente no disponible' }, 503),
    );

    await expect(
      processor.process({
        data: { jobId: 'job-2', userId: 'user-1', repoUrl: 'https://github.com/a/b' },
        attemptsMade: 0,
        opts: { attempts: 2 },
      } as any),
    ).rejects.toThrow(HttpException);

    const errorCalls = mockJobsService.updateStatus.mock.calls.filter(
      (call) => call[1] === JobStatus.ERROR,
    );
    expect(errorCalls).toHaveLength(0);
  });

  it('debe marcar JobStatus.ERROR en el último intento de error 5xx', async () => {
    mockAiGatewayService.analyze.mockRejectedValueOnce(
      new HttpException({ errorCode: 'AI_TIMEOUT', message: 'Timeout' }, 504),
    );

    await expect(
      processor.process({
        data: { jobId: 'job-3', userId: 'user-1', repoUrl: 'https://github.com/a/b' },
        attemptsMade: 1,
        opts: { attempts: 2 },
      } as any),
    ).rejects.toThrow(HttpException);

    expect(mockJobsService.updateStatus).toHaveBeenCalledWith(
      'job-3',
      JobStatus.ERROR,
      { errorCode: 'AI_TIMEOUT', errorMessage: 'Timeout' },
      false,
      false,
    );
  });

  it('debe propagar el mensaje explícito de repositorio privado/inexistente ante 404 sin detalle específico (S-3)', async () => {
    mockAiGatewayService.analyze.mockRejectedValueOnce({
      response: { status: 404 },
      message: 'Request failed with status code 404',
    });

    await expect(
      processor.process({
        data: { jobId: 'job-4', userId: 'user-1', repoUrl: 'https://github.com/a/private' },
        attemptsMade: 0,
        opts: { attempts: 2 },
      } as any),
    ).rejects.toThrow(UnrecoverableError);

    expect(mockJobsService.updateStatus).toHaveBeenCalledWith(
      'job-4',
      JobStatus.ERROR,
      {
        errorCode: 'REPO_NOT_FOUND',
        errorMessage:
          'Repositorio no encontrado o privado: CodeScribe AI analiza únicamente repositorios públicos de GitHub.',
      },
      false,
      false,
    );
  });

  it('onApplicationBootstrap debe inspeccionar jobs activos en cola BullMQ tras reinicio (S-2)', async () => {
    const mockQueue = {
      getActive: vi.fn().mockResolvedValue([{ id: 'bull-active-1' }]),
    };
    const procWithQueue = new JobsProcessor(
      mockJobsService as any,
      mockAiGatewayService as any,
      mockDocumentationService as any,
      mockUsersService as any,
      mockConfigService as any,
      mockQueue as any,
    );

    await expect(procWithQueue.onApplicationBootstrap()).resolves.toBeUndefined();
    expect(mockQueue.getActive).toHaveBeenCalledTimes(1);
  });
});
