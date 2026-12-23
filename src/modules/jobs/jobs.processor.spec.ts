import { Job, UnrecoverableError } from 'bullmq';
import { of, throwError } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import { AiGatewayService } from '../ai-gateway/ai-gateway.service';
import { JobsProcessor } from './jobs.processor';

function setup() {
  const post = vi.fn();
  const updateStatus = vi.fn();
  const config = { get: () => 'test' };
  const create = vi.fn().mockResolvedValue({ _id: 'doc' });
  const worker = new JobsProcessor(
    { updateStatus } as any,
    new AiGatewayService({ post } as any, config as any),
    { create } as any,
    {
      findByIdWithToken: async () => ({}),
      incrementAnalysisCount: vi.fn(),
    } as any,
    config as any,
  );
  const run = (attemptsMade = 0) =>
    worker.process({
      data: {
        jobId: 'a'.repeat(24),
        userId: 'b'.repeat(24),
        repoUrl: 'https://github.com/test/repo',
      },
      opts: { attempts: 2 },
      attemptsMade,
    } as Job);
  return { post, updateStatus, create, run };
}

describe('analysis retries', () => {
  it.each([
    [404, 'REPO_NOT_FOUND'],
    [422, 'REPO_EMPTY'],
    [429, 'GITHUB_RATE_LIMIT'],
    [400, 'INVALID_REQUEST'],
  ] as const)(
    'terminates HTTP %i with the original code after one request',
    async (status, code) => {
      const { post, updateStatus, run } = setup();
      post.mockReturnValue(
        throwError(() => ({
          isAxiosError: true,
          response: {
            status,
            data: { detail: { code, message: 'private upstream data' } },
          },
        })),
      );
      await expect(run()).rejects.toBeInstanceOf(UnrecoverableError);
      expect(post).toHaveBeenCalledTimes(1);
      expect(updateStatus).toHaveBeenLastCalledWith(
        expect.any(String),
        'error',
        expect.objectContaining({ errorCode: code }),
      );
      expect(JSON.stringify(updateStatus.mock.calls)).not.toContain(
        'private upstream data',
      );
    },
    10000,
  );

  it('keeps the progress stream open until the next attempt succeeds', async () => {
    const { post, run, updateStatus, create } = setup();
    post
      .mockReturnValueOnce(
        throwError(() => ({ isAxiosError: true, response: { status: 503 } })),
      )
      .mockReturnValueOnce(
        of({ data: { markdown: '# Test', sections: [], tokensUsed: 10 } }),
      );
    await expect(run()).rejects.toThrow();
    expect(updateStatus.mock.calls.map((call) => call[1])).not.toContain(
      'error',
    );
    await run(1);
    expect(post).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenCalledTimes(1);
    expect(updateStatus).toHaveBeenLastCalledWith(
      expect.any(String),
      'done',
      expect.objectContaining({ documentationId: 'doc' }),
    );
  });

  it('publishes AI_BUSY only once after exhausting the queue budget', async () => {
    const { post, run, updateStatus, create } = setup();
    post.mockReturnValue(
      throwError(() => ({
        isAxiosError: true,
        response: { status: 503, data: { detail: { code: 'AI_BUSY' } } },
      })),
    );
    await expect(run()).rejects.toThrow();
    expect(updateStatus).toHaveBeenLastCalledWith(
      expect.any(String),
      'queued',
      expect.any(Object),
    );
    await expect(run(1)).rejects.toThrow();
    expect(post).toHaveBeenCalledTimes(2);
    expect(create).not.toHaveBeenCalled();
    expect(
      updateStatus.mock.calls.filter((call) => call[1] === 'error'),
    ).toEqual([
      [
        expect.any(String),
        'error',
        expect.objectContaining({ errorCode: 'AI_BUSY' }),
      ],
    ]);
  });

  it('reports timeout on the final attempt', async () => {
    const { post, run, updateStatus } = setup();
    post.mockReturnValue(
      throwError(() => ({ isAxiosError: true, code: 'ECONNABORTED' })),
    );
    await expect(run(1)).rejects.toThrow();
    expect(updateStatus).toHaveBeenLastCalledWith(
      expect.any(String),
      'error',
      expect.objectContaining({ errorCode: 'AI_TIMEOUT' }),
    );
  }, 10000);
});
