import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { AuthController } from './auth.controller';
import {
  GithubLoginGuard,
  GithubCallbackGuard,
  OAUTH_STATE_COOKIE,
} from './guards/github-oauth.guard';
import { AuthService } from './auth.service';
import { JwtStrategy } from './strategies/jwt.strategy';

describe('AuthController & B-6 Auth Code Exchange', () => {
  let controller: AuthController;
  let demoEnabledFlag = false;

  const mockAuthService = {
    signToken: vi.fn().mockReturnValue('mock_jwt_token_12345'),
  };

  const mockUser: any = {
    _id: '66faef1234567890abcdef01',
    username: 'octocat',
    displayName: 'The Octocat',
    avatarUrl: 'https://avatars.githubusercontent.com/u/583231',
    email: 'octocat@github.com',
    plan: 'free',
    analysisCount: 0,
    isDemo: false,
  };

  const mockUsersService = {
    findById: vi.fn(),
    createDemoUser: vi.fn(),
  };

  const mockConfigService = {
    get: vi.fn().mockImplementation((key: string, defaultVal?: any) => {
      if (key === 'frontendUrl') return 'https://codescribe.app';
      if (key === 'ops.demoEnabled') return demoEnabledFlag;
      if (key === 'nodeEnv') return 'test';
      return defaultVal ?? null;
    }),
    getOrThrow: vi.fn().mockReturnValue('test_secret_key_for_jwt_validation'),
  };

  const redisStore = new Map<string, string>();
  const mockRedisService = {
    set: vi.fn().mockImplementation(async (key: string, val: string) => {
      redisStore.set(key, val);
    }),
    get: vi.fn().mockImplementation(async (key: string) => {
      return redisStore.get(key) || null;
    }),
    getDel: vi.fn().mockImplementation(async (key: string) => {
      const val = redisStore.get(key) || null;
      redisStore.delete(key);
      return val;
    }),
    del: vi.fn().mockImplementation(async (key: string) => {
      const existed = redisStore.has(key);
      redisStore.delete(key);
      return existed ? 1 : 0;
    }),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    redisStore.clear();
    demoEnabledFlag = false;

    controller = new AuthController(
      mockAuthService as any,
      mockUsersService as any,
      mockConfigService as any,
      mockRedisService as any,
    );
  });

  describe('githubCallback (B-6)', () => {
    it('debe generar un código de un solo uso, guardarlo en Redis y redirigir con ?code= sin JWT en la URL', async () => {
      const mockReq = { user: mockUser };
      const mockRes: any = { redirect: vi.fn() };

      await controller.githubCallback(mockReq, mockRes);

      expect(mockRedisService.set).toHaveBeenCalledTimes(1);
      const [key, userId, ttl] = mockRedisService.set.mock.calls[0];
      expect(key).toMatch(/^auth:code:[a-f0-9]{64}$/);
      expect(userId).toBe('66faef1234567890abcdef01');
      expect(ttl).toBe(60);

      expect(mockRes.redirect).toHaveBeenCalledTimes(1);
      const redirectUrl = mockRes.redirect.mock.calls[0][0];
      expect(redirectUrl).toMatch(/^https:\/\/codescribe\.app\/auth\/callback\?code=[a-f0-9]{64}$/);
      expect(redirectUrl).not.toContain('jwt=');
      expect(redirectUrl).not.toContain('token=');
    });
  });

  describe('exchangeCode (B-6)', () => {
    it('debe canjear un código válido por un JWT y consumir atómicamente el código con getDel', async () => {
      const code = 'valid_auth_code_123';
      redisStore.set(`auth:code:${code}`, '66faef1234567890abcdef01');
      mockUsersService.findById.mockResolvedValue(mockUser);

      const result = await controller.exchangeCode({ code });

      expect(result.token).toBe('mock_jwt_token_12345');
      expect(result.user.username).toBe('octocat');
      expect(mockRedisService.getDel).toHaveBeenCalledWith(`auth:code:${code}`);
      expect(redisStore.has(`auth:code:${code}`)).toBe(false);
    });

    it('debe fallar con UnauthorizedException si el código no existe o expiró', async () => {
      await expect(
        controller.exchangeCode({ code: 'non_existent_or_expired_code' }),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('debe fallar si se intenta reutilizar el mismo código una segunda vez', async () => {
      const code = 'reused_code_456';
      redisStore.set(`auth:code:${code}`, '66faef1234567890abcdef01');
      mockUsersService.findById.mockResolvedValue(mockUser);

      // Primer canje: exitoso
      await controller.exchangeCode({ code });

      // Segundo canje: debe fallar con 401
      await expect(controller.exchangeCode({ code })).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('debe fallar si el usuario asociado al código ya no existe en base de datos', async () => {
      const code = 'orphan_code_789';
      redisStore.set(`auth:code:${code}`, 'non_existent_user_id');
      mockUsersService.findById.mockResolvedValue(null);

      await expect(controller.exchangeCode({ code })).rejects.toThrow(
        UnauthorizedException,
      );
    });
  });

  describe('demoLogin (B-5 & ACT-09)', () => {
    it('debe rechazar con ForbiddenException DEMO_DISABLED cuando ops.demoEnabled es false', async () => {
      demoEnabledFlag = false;

      await expect(controller.demoLogin()).rejects.toThrow(ForbiddenException);
      expect(mockUsersService.createDemoUser).not.toHaveBeenCalled();
    });

    it('debe crear un usuario demo efímero cuando ops.demoEnabled es true', async () => {
      demoEnabledFlag = true;
      const demoUser = {
        _id: 'demo_user_123',
        username: 'demo_abc123',
        displayName: 'Usuario Demo (abc123)',
        avatarUrl: 'https://avatars.githubusercontent.com/u/9919?s=200&v=4',
        email: 'demo_abc123@codescribe.local',
        plan: 'free',
        analysisCount: 0,
        isDemo: true,
      };
      mockUsersService.createDemoUser.mockResolvedValue(demoUser);

      const result = await controller.demoLogin();

      expect(result.token).toBe('mock_jwt_token_12345');
      expect(result.user.isDemo).toBe(true);
      expect(mockUsersService.createDemoUser).toHaveBeenCalledTimes(1);
      const createArgs = mockUsersService.createDemoUser.mock.calls[0][0];
      expect(createArgs.expiresAt).toBeInstanceOf(Date);
      const diffHours = (createArgs.expiresAt.getTime() - Date.now()) / (1000 * 60 * 60);
      expect(diffHours).toBeGreaterThan(23.9);
      expect(diffHours).toBeLessThanOrEqual(24);
    });
  });

  describe('GitHub OAuth CSRF state guards (ACT-18)', () => {
    it('GithubLoginGuard debe guardar state en Redis (TTL 300s) y cookie HttpOnly SameSite=Lax', async () => {
      const guard = new GithubLoginGuard(
        mockRedisService as any,
        mockConfigService as any,
      );
      const mockReq: any = {};
      const mockRes: any = { cookie: vi.fn() };
      const mockContext: any = {
        switchToHttp: () => ({
          getRequest: () => mockReq,
          getResponse: () => mockRes,
        }),
      };

      const superProto = Object.getPrototypeOf(GithubLoginGuard.prototype);
      const superCanActivateSpy = vi
        .spyOn(superProto, 'canActivate')
        .mockResolvedValue(true);

      const ok = await guard.canActivate(mockContext);
      expect(ok).toBe(true);

      expect(mockRedisService.set).toHaveBeenCalledTimes(1);
      const [redisKey, val, ttl] = mockRedisService.set.mock.calls[0];
      expect(redisKey).toMatch(/^oauth:github:state:[a-f0-9]{64}$/);
      expect(val).toBe('1');
      expect(ttl).toBe(300);

      const state = redisKey.replace('oauth:github:state:', '');
      expect(mockRes.cookie).toHaveBeenCalledWith(
        OAUTH_STATE_COOKIE,
        state,
        expect.objectContaining({
          httpOnly: true,
          sameSite: 'lax',
          path: '/',
        }),
      );
      expect(guard.getAuthenticateOptions(mockContext)).toEqual({ state });

      superCanActivateSpy.mockRestore();
    });

    it('GithubCallbackGuard debe validar state contra cookie y consumirlo atómicamente con getDel', async () => {
      const guard = new GithubCallbackGuard(
        mockRedisService as any,
        mockConfigService as any,
      );
      const validState = 'a'.repeat(64);
      redisStore.set(`oauth:github:state:${validState}`, '1');

      const mockReq: any = {
        query: { state: validState, code: 'gh_code' },
        headers: { cookie: `${OAUTH_STATE_COOKIE}=${validState}` },
      };
      const mockRes: any = { clearCookie: vi.fn() };
      const mockContext: any = {
        switchToHttp: () => ({
          getRequest: () => mockReq,
          getResponse: () => mockRes,
        }),
      };

      const superProto = Object.getPrototypeOf(GithubCallbackGuard.prototype);
      const superCanActivateSpy = vi
        .spyOn(superProto, 'canActivate')
        .mockResolvedValue(true);

      const ok = await guard.canActivate(mockContext);
      expect(ok).toBe(true);
      expect(mockRedisService.getDel).toHaveBeenCalledWith(
        `oauth:github:state:${validState}`,
      );
      expect(redisStore.has(`oauth:github:state:${validState}`)).toBe(false);
      expect(mockRes.clearCookie).toHaveBeenCalled();

      superCanActivateSpy.mockRestore();
    });

    it('GithubCallbackGuard debe rechazar con UnauthorizedException si falta cookie o no coincide state', async () => {
      const guard = new GithubCallbackGuard(
        mockRedisService as any,
        mockConfigService as any,
      );
      const mockReq: any = {
        query: { state: 'state_query', code: 'gh_code' },
        headers: { cookie: `${OAUTH_STATE_COOKIE}=different_state` },
      };
      const mockRes: any = { clearCookie: vi.fn() };
      const mockContext: any = {
        switchToHttp: () => ({
          getRequest: () => mockReq,
          getResponse: () => mockRes,
        }),
      };

      await expect(guard.canActivate(mockContext)).rejects.toThrow(
        UnauthorizedException,
      );
    });
  });

  describe('AuthService & JwtStrategy (ACT-18)', () => {
    it('AuthService.signToken debe incluir typ: "access" en el payload', () => {
      const jwtServiceMock = { sign: vi.fn().mockReturnValue('signed_jwt') };
      const authService = new AuthService(jwtServiceMock as any);

      const token = authService.signToken(mockUser);
      expect(token).toBe('signed_jwt');
      expect(jwtServiceMock.sign).toHaveBeenCalledWith(
        expect.objectContaining({
          sub: '66faef1234567890abcdef01',
          username: 'octocat',
          typ: 'access',
        }),
      );
    });

    it('JwtStrategy.validate debe rechazar tokens con purpose: "notion-oauth" o typ distinto de "access"', async () => {
      const strategy = new JwtStrategy(
        mockConfigService as any,
        mockUsersService as any,
      );
      mockUsersService.findById.mockResolvedValue(mockUser);

      await expect(
        strategy.validate({
          sub: '66faef1234567890abcdef01',
          username: 'octocat',
          purpose: 'notion-oauth',
        }),
      ).rejects.toThrow(UnauthorizedException);

      await expect(
        strategy.validate({
          sub: '66faef1234567890abcdef01',
          username: 'octocat',
          typ: 'refresh',
        }),
      ).rejects.toThrow(UnauthorizedException);

      const validUser = await strategy.validate({
        sub: '66faef1234567890abcdef01',
        username: 'octocat',
        typ: 'access',
      });
      expect(validUser).toEqual(mockUser);
    });
  });
});
