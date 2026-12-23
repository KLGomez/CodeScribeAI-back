import { describe, it, expect, beforeEach, vi } from 'vitest';
import { HttpException } from '@nestjs/common';
import { of, throwError } from 'rxjs';
import { AiGatewayService } from './ai-gateway.service';

describe('AiGatewayService (ACT-04)', () => {
  let service: AiGatewayService;
  const mockHttpService = { get: vi.fn(), post: vi.fn() };
  const mockConfigService = {
    get: vi.fn().mockImplementation((key: string) => {
      if (key === 'aiService.url') return 'http://ai-service:8000';
      if (key === 'aiService.secret') return 'internal_secret';
      return null;
    }),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    service = new AiGatewayService(mockHttpService as any, mockConfigService as any);
  });

  it('espera tras un fallo de red y una página de arranque sin enviar el repositorio', async () => {
    vi.useFakeTimers();
    try {
      mockHttpService.get
        .mockReturnValueOnce(throwError(() => new Error('reset')))
        .mockReturnValueOnce(of({ status: 200, data: '<html>loading</html>' }))
        .mockReturnValueOnce(
          of({ status: 200, data: { status: 'ready', service: 'documentador-ai-service' } }),
        );
      const pending = service.waitUntilReady(Date.now() + 360000);
      await vi.advanceTimersByTimeAsync(6000);
      await pending;
      expect(mockHttpService.get).toHaveBeenCalledTimes(3);
      expect(mockHttpService.get.mock.calls[0][0]).toBe('http://ai-service:8000/ready');
      expect(mockHttpService.post).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('distingue una pausa confirmada de un arranque lento', async () => {
    mockHttpService.get.mockReturnValueOnce(
      of({ status: 503, data: { detail: { reason: 'SERVICE_PAUSED' } } }),
    );
    await expect(service.waitUntilReady(Date.now() + 360000)).rejects.toMatchObject({
      response: { errorCode: 'SERVICE_PAUSED' },
    });
    expect(mockHttpService.get).toHaveBeenCalledOnce();
    expect(mockHttpService.post).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, 'AI_UNAVAILABLE'],
    [{ code: 'SERVICE_PAUSED' }, 'SERVICE_PAUSED'],
    [{ code: 'AI_UNAVAILABLE' }, 'AI_UNAVAILABLE'],
  ])('clasifica un 503 con detalle %j como %s', async (detail, errorCode) => {
    mockHttpService.post.mockReturnValueOnce(
      throwError(() => ({ response: { status: 503, data: { detail } } })),
    );
    await expect(service.analyze({
      repoUrl: 'https://github.com/org/demo', githubToken: '', userId: 'u1', jobId: 'j1',
    })).rejects.toMatchObject({ response: { errorCode } });
    expect(mockHttpService.post).toHaveBeenCalledOnce();
  });

  it('acota la espera al plazo restante', async () => {
    vi.useFakeTimers();
    try {
      mockHttpService.get.mockReturnValue(of({ status: 503 }));
      const pending = expect(service.waitUntilReady(Date.now() + 2000)).rejects.toThrow(
        HttpException,
      );
      await vi.advanceTimersByTimeAsync(1000);
      await pending;
      expect(mockHttpService.get).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('no debe reintentar respuestas 4xx y debe preservar status, errorCode y message', async () => {
    mockHttpService.post.mockReturnValue(
      throwError(() => ({
        response: {
          status: 404,
          data: {
            detail: {
              code: 'REPO_NOT_FOUND',
              message: 'Repositorio no encontrado en GitHub',
            },
          },
        },
      })),
    );

    let caught: any;
    try {
      await service.analyze({
        repoUrl: 'https://github.com/org/missing',
        githubToken: '',
        userId: 'u1',
        jobId: 'j1',
        requestId: 'req-123',
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(HttpException);
    expect(caught.getStatus()).toBe(404);
    expect(caught.getResponse()).toEqual({
      errorCode: 'REPO_NOT_FOUND',
      message: 'Repositorio no encontrado en GitHub',
    });
    expect(mockHttpService.post).toHaveBeenCalledTimes(1);
    expect(mockHttpService.post).toHaveBeenCalledWith(
      'http://ai-service:8000/analyze',
      {
        repoUrl: 'https://github.com/org/missing',
        githubToken: '',
        userId: 'u1',
        jobId: 'j1',
      },
      expect.objectContaining({
        headers: {
          'X-Internal-Secret': 'internal_secret',
          'X-Request-Id': 'req-123',
        },
      }),
    );
  });

  it('no repite solicitudes ambiguas tras un 502 y respeta el plazo restante', async () => {
    mockHttpService.post.mockReturnValueOnce(throwError(() => ({ response: { status: 502 } })));
    await expect(
      service.analyze({
        repoUrl: 'https://github.com/org/repo',
        githubToken: '',
        userId: 'u1',
        jobId: 'j2',
        remainingMs: 3500,
      }),
    ).rejects.toMatchObject({ status: 502 });
    expect(mockHttpService.post).toHaveBeenCalledTimes(1);
    expect(mockHttpService.post).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ remainingMs: 3500 }),
      expect.objectContaining({ timeout: 4500 }),
    );
  });

  it('debe propagar el mensaje explícito de repositorio privado/inexistente ante 404 REPO_NOT_FOUND sin mensaje personalizado (S-3)', async () => {
    mockHttpService.post.mockReturnValue(
      throwError(() => ({
        response: {
          status: 404,
          data: {
            detail: {
              code: 'REPO_NOT_FOUND',
              message:
                'El repositorio solicitado no existe o no tienes permisos para acceder a él.',
            },
          },
        },
      })),
    );

    let caught: any;
    try {
      await service.analyze({
        repoUrl: 'https://github.com/org/private-repo',
        githubToken: '',
        userId: 'u1',
        jobId: 'j3',
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(HttpException);
    expect(caught.getStatus()).toBe(404);
    expect(caught.getResponse()).toEqual({
      errorCode: 'REPO_NOT_FOUND',
      message:
        'Repositorio no encontrado o privado: CodeScribe AI analiza únicamente repositorios públicos de GitHub.',
    });
  });
});
