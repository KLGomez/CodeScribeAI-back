import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { getConnectionToken } from '@nestjs/mongoose';
import { getQueueToken } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import request from 'supertest';
import { App } from 'supertest/types.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { AppController } from '../src/app.controller';
import { AuthController } from '../src/modules/auth/auth.controller';
import { AuthService } from '../src/modules/auth/auth.service';
import { UsersService } from '../src/modules/users/users.service';
import {
  GithubLoginGuard,
  GithubCallbackGuard,
} from '../src/modules/auth/guards/github-oauth.guard';
import { RedisService } from '../src/common/redis/redis.service';
import { AllExceptionsFilter } from '../src/common/filters/http-exception.filter';
import { JwtAuthGuard } from '../src/common/guards/jwt-auth.guard';

describe('Backend HTTP Integration (e2e)', () => {
  let app: INestApplication<App>;
  const redisStore = new Map<string, string>();
  let redisHealthy = true;
  let mongoReadyState = 1;

  const mockUser = {
    _id: '66faef1234567890abcdef01',
    username: 'octocat',
    displayName: 'The Octocat',
    avatarUrl: 'https://avatars.githubusercontent.com/u/583231',
    email: 'octocat@github.com',
    plan: 'free',
    analysisCount: 0,
    isDemo: false,
  };

  const mockRedisService = {
    ping: vi.fn(async () => redisHealthy),
    isUsingFallback: vi.fn(() => !redisHealthy),
    get: vi.fn(async (key: string) => redisStore.get(key) ?? null),
    set: vi.fn(async (key: string, val: string) => {
      redisStore.set(key, val);
    }),
    getDel: vi.fn(async (key: string) => {
      const val = redisStore.get(key) ?? null;
      redisStore.delete(key);
      return val;
    }),
    del: vi.fn(async (key: string) => (redisStore.delete(key) ? 1 : 0)),
  };

  const mockConfigService = {
    get: vi.fn((key: string, defaultVal?: any) => {
      if (key === 'aiService.secret') return 'e2e_internal_secret_123';
      if (key === 'frontendUrl') return 'https://codescribe.app';
      if (key === 'ops.demoEnabled') return false;
      if (key === 'ops.pauseAnalyses') return false;
      if (key === 'nodeEnv') return 'test';
      return defaultVal;
    }),
  };

  const mockConnection = {
    get readyState() {
      return mongoReadyState;
    },
  };

  const mockQueue = {
    getJobCounts: vi.fn(async () => ({
      waiting: 0,
      active: 0,
      completed: 3,
      failed: 0,
      delayed: 0,
    })),
  };

  const mockAuthService = {
    signToken: vi.fn(() => 'signed_e2e_jwt_token'),
  };

  const mockUsersService = {
    findById: vi.fn(async (id: string) =>
      id === mockUser._id ? mockUser : null,
    ),
    createDemoUser: vi.fn(),
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    redisStore.clear();
    redisHealthy = true;
    mongoReadyState = 1;

    const moduleFixture: TestingModule = await Test.createTestingModule({
      controllers: [AppController, AuthController],
      providers: [
        GithubLoginGuard,
        GithubCallbackGuard,
        { provide: getConnectionToken(), useValue: mockConnection },
        { provide: getQueueToken('analysis'), useValue: mockQueue },
        { provide: RedisService, useValue: mockRedisService },
        { provide: ConfigService, useValue: mockConfigService },
        { provide: AuthService, useValue: mockAuthService },
        { provide: UsersService, useValue: mockUsersService },
      ],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        transform: true,
        forbidNonWhitelisted: true,
      }),
    );
    app.useGlobalFilters(new AllExceptionsFilter());
    app.useGlobalGuards(new JwtAuthGuard(app.get(Reflector)));
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it('GET /api/health retorna 200 con estado ok', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/health')
      .expect(200);

    expect(res.body.status).toBe('ok');
    expect(res.body.services.mongodb).toBe('connected');
  });

  it('GET /api/ready retorna 200 cuando Mongo y Redis están ok, y 503 si Redis falla', async () => {
    const okRes = await request(app.getHttpServer())
      .get('/api/ready')
      .expect(200);
    expect(okRes.body.status).toBe('ready');

    redisHealthy = false;
    const errRes = await request(app.getHttpServer())
      .get('/api/ready')
      .expect(503);
    expect(errRes.body.statusCode).toBe(503);
  });

  it('GET /api/ops/summary exige X-Internal-Secret válido', async () => {
    await request(app.getHttpServer()).get('/api/ops/summary').expect(401);

    const res = await request(app.getHttpServer())
      .get('/api/ops/summary')
      .set('X-Internal-Secret', 'e2e_internal_secret_123')
      .expect(200);

    expect(res.body.status).toBe('ok');
    expect(res.body.queue).toEqual({
      waiting: 0,
      active: 0,
      completed: 3,
      failed: 0,
      delayed: 0,
    });
  });

  it('POST /api/auth/demo retorna 403 DEMO_DISABLED con payload plano cuando demoEnabled=false', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/auth/demo')
      .expect(403);

    expect(res.body.statusCode).toBe(403);
    expect(res.body.errorCode).toBe('DEMO_DISABLED');
    expect(typeof res.body.message).toBe('string');
  });

  it('POST /api/auth/exchange valida DTO, rechaza códigos inválidos (401) y canjea un código válido una sola vez', async () => {
    await request(app.getHttpServer())
      .post('/api/auth/exchange')
      .send({})
      .expect(400);

    await request(app.getHttpServer())
      .post('/api/auth/exchange')
      .send({ code: 'invalid_code' })
      .expect(401);

    redisStore.set('auth:code:one_time_code', mockUser._id);

    const okRes = await request(app.getHttpServer())
      .post('/api/auth/exchange')
      .send({ code: 'one_time_code' })
      .expect(201);

    expect(okRes.body.token).toBe('signed_e2e_jwt_token');
    expect(okRes.body.user.username).toBe('octocat');

    // Reutilización rechazada con 401
    await request(app.getHttpServer())
      .post('/api/auth/exchange')
      .send({ code: 'one_time_code' })
      .expect(401);
  });

  it('GET /api/auth/github/callback rechaza con 401 si falta state/cookie CSRF y sanitiza URL en respuesta', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/auth/github/callback?code=secret_gh_code&state=bad_state')
      .expect(401);

    expect(res.body.path).toContain('code=[REDACTED]');
    expect(res.body.path).toContain('state=[REDACTED]');
    expect(res.body.path).not.toContain('secret_gh_code');
  });
});
