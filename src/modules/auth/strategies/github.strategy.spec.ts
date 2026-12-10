import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ConfigService } from '@nestjs/config';
import { GithubStrategy } from './github.strategy';

describe('GithubStrategy (CS-053)', () => {
  const mockConfigService = {
    get: vi.fn((key: string) => {
      if (key === 'github.clientId') return 'gh_client_id';
      if (key === 'github.clientSecret') return 'gh_client_secret';
      if (key === 'github.callbackUrl') {
        return 'https://api.example.com/api/auth/github/callback';
      }
      return undefined;
    }),
  } as unknown as ConfigService;

  const mockUsersService = {
    findOrCreate: vi.fn(),
  };

  let strategy: GithubStrategy;

  beforeEach(() => {
    vi.clearAllMocks();
    strategy = new GithubStrategy(mockConfigService, mockUsersService as any);
  });

  it('debe solicitar únicamente los scopes de solo lectura read:user y user:email (sin scope repo)', () => {
    const oauth2 = (strategy as any)._oauth2;
    const strategyScope = (strategy as any)._scope;

    expect(strategyScope).toEqual(['read:user', 'user:email']);
    expect(strategyScope).not.toContain('repo');
    expect(oauth2).toBeDefined();
  });

  it('validate debe delegar a usersService.findOrCreate con el perfil de GitHub y token', async () => {
    const expectedUser = { _id: 'u1', username: 'octocat' };
    mockUsersService.findOrCreate.mockResolvedValue(expectedUser);

    const res = await strategy.validate('gho_token_123', '', {
      id: 12345,
      username: 'octocat',
      displayName: 'The Octocat',
      photos: [{ value: 'https://avatars.githubusercontent.com/u/1' }],
      emails: [{ value: 'octocat@github.com' }],
    });

    expect(res).toBe(expectedUser);
    expect(mockUsersService.findOrCreate).toHaveBeenCalledWith({
      githubId: '12345',
      username: 'octocat',
      displayName: 'The Octocat',
      avatarUrl: 'https://avatars.githubusercontent.com/u/1',
      email: 'octocat@github.com',
      accessToken: 'gho_token_123',
    });
  });
});
