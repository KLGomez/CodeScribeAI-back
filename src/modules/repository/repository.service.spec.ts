import { describe, it, expect, beforeEach, vi } from 'vitest';
import { validate } from 'class-validator';
import { Types } from 'mongoose';
import { RepositoryService } from './repository.service';
import { AnalyzeRepoDto } from './dto/analyze-repo.dto';
import { CreateJobDto } from '../jobs/dto/create-job.dto';

describe('RepositoryService & Repo URL DTO validation (CS-053, CS-055)', () => {
  let service: RepositoryService;
  const mockRepoModel = {
    findOneAndUpdate: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    service = new RepositoryService(mockRepoModel as any);
  });

  describe('parseGithubUrl', () => {
    it('debe extraer owner y name correctamente desde URL estándar y con .git', () => {
      expect(service.parseGithubUrl('https://github.com/facebook/react')).toEqual({
        owner: 'facebook',
        name: 'react',
      });
      expect(
        service.parseGithubUrl('https://github.com/nestjs/nest.git'),
      ).toEqual({
        owner: 'nestjs',
        name: 'nest',
      });
    });

    it('debe lanzar error si la URL no corresponde a GitHub', () => {
      expect(() => service.parseGithubUrl('https://gitlab.com/foo/bar')).toThrow(
        'Invalid GitHub URL',
      );
    });
  });

  describe('findOrCreate', () => {
    it('debe hacer upsert con owner, name y sin expiresAt cuando no se provee', async () => {
      const userId = new Types.ObjectId().toString();
      const expected = { _id: new Types.ObjectId(), owner: 'vercel', name: 'next.js' };
      mockRepoModel.findOneAndUpdate.mockResolvedValue(expected);

      const res = await service.findOrCreate(
        userId,
        'https://github.com/vercel/next.js',
      );

      expect(res).toBe(expected);
      expect(mockRepoModel.findOneAndUpdate).toHaveBeenCalledWith(
        {
          userId: new Types.ObjectId(userId),
          url: 'https://github.com/vercel/next.js',
        },
        {
          $setOnInsert: {
            userId: new Types.ObjectId(userId),
            url: 'https://github.com/vercel/next.js',
            owner: 'vercel',
            name: 'next.js',
          },
        },
        { upsert: true, new: true },
      );
    });

    it('debe incluir $set.expiresAt cuando el usuario es demo', async () => {
      const userId = new Types.ObjectId().toString();
      const expiresAt = new Date('2026-12-31T00:00:00Z');
      mockRepoModel.findOneAndUpdate.mockResolvedValue({});

      await service.findOrCreate(
        userId,
        'https://github.com/facebook/react',
        expiresAt,
      );

      expect(mockRepoModel.findOneAndUpdate).toHaveBeenCalledWith(
        expect.any(Object),
        expect.objectContaining({
          $set: { expiresAt },
        }),
        { upsert: true, new: true },
      );
    });
  });

  describe('CS-055: Endurecimiento anti-SSRF / path traversal en AnalyzeRepoDto y CreateJobDto', () => {
    it.each([
      'https://github.com/facebook/react',
      'https://github.com/facebook/react.git',
      'https://github.com/org/.github',
      'https://github.com/my.org/my.repo/',
    ])('debe aceptar URL válida de GitHub: %s', async (url) => {
      const analyzeDto = new AnalyzeRepoDto();
      analyzeDto.repoUrl = url;
      const jobDto = new CreateJobDto();
      jobDto.repoUrl = url;

      expect(await validate(analyzeDto)).toHaveLength(0);
      expect(await validate(jobDto)).toHaveLength(0);
    });

    it.each([
      'https://github.com/../etc',
      'https://github.com/owner/..',
      'https://github.com/owner/repo..name',
      'https://github.com/./react',
      'https://github.com/owner/.',
      'https://github.com/owner/./',
      'https://github.com/owner/.git',
      'https://github.com/owner/.git/',
      'http://github.com/owner/repo',
      'https://evil.com/owner/repo',
    ])('debe rechazar URL maliciosa o con segmentos ./..: %s', async (url) => {
      const analyzeDto = new AnalyzeRepoDto();
      analyzeDto.repoUrl = url;
      const jobDto = new CreateJobDto();
      jobDto.repoUrl = url;

      expect((await validate(analyzeDto)).length).toBeGreaterThan(0);
      expect((await validate(jobDto)).length).toBeGreaterThan(0);
    });
  });
});
