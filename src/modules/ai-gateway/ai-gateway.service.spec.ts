import { describe, it, expect, beforeEach, vi } from 'vitest';
import { HttpException } from '@nestjs/common';
import { of, throwError } from 'rxjs';
import { AiGatewayService } from './ai-gateway.service';

describe('AiGatewayService (ACT-04)', () => {
  let service: AiGatewayService;
  const mockHttpService = {
    post: vi.fn(),
  };
  const mockConfigService = {
    get: vi.fn().mockImplementation((key: string) => {
      if (key === 'aiService.url') return 'http://ai-service:8000';
      if (key === 'aiService.secret') return 'internal_secret';
      return null;
    }),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    service = new AiGatewayService(
      mockHttpService as any,
      mockConfigService as any,
    );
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

  it('debe reintentar errores 5xx transitorios hasta un máximo de 2 intentos', async () => {
    vi.useFakeTimers();
    mockHttpService.post
      .mockReturnValueOnce(
        throwError(() => ({
          response: { status: 502, data: {} },
          message: 'Bad Gateway',
        })),
      )
      .mockReturnValueOnce(
        of({
          data: {
            markdown: '# Docs',
            tokensUsed: 100,
            durationMs: 500,
            sections: ['Resumen'],
          },
        }),
      );

    const promise = service.analyze({
      repoUrl: 'https://github.com/org/repo',
      githubToken: '',
      userId: 'u1',
      jobId: 'j2',
    });

    await vi.advanceTimersByTimeAsync(2500);
    const res = await promise;

    expect(res.markdown).toBe('# Docs');
    expect(mockHttpService.post).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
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
