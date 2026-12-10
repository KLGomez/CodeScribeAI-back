import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ServiceUnavailableException } from '@nestjs/common';
import { RedisService } from './redis.service';

describe('RedisService (ACT-03, ACT-15)', () => {
  let nodeEnv = 'development';
  const mockConfigService = {
    get: vi.fn().mockImplementation((key: string, defaultVal?: any) => {
      if (key === 'nodeEnv') return nodeEnv;
      if (key === 'redis.host') return 'localhost';
      if (key === 'redis.port') return 6379;
      return defaultVal;
    }),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    nodeEnv = 'development';
  });

  it('getDel en dev debe obtener y eliminar atómicamente del fallback', async () => {
    const service = new RedisService(mockConfigService as any);
    (service as any).useFallback = true;

    await service.set('auth:code:abc', 'user-1', 60);
    const first = await service.getDel('auth:code:abc');
    const second = await service.getDel('auth:code:abc');

    expect(first).toBe('user-1');
    expect(second).toBeNull();
  });

  it('getDel en production debe fallar closed con ServiceUnavailableException si Redis no está conectado', async () => {
    nodeEnv = 'production';
    const service = new RedisService(mockConfigService as any);
    (service as any).useFallback = true;

    await expect(service.getDel('auth:code:abc')).rejects.toThrow(
      ServiceUnavailableException,
    );
  });

  it('incrWithExpire en dev debe incrementar y mantener contador en fallback', async () => {
    const service = new RedisService(mockConfigService as any);
    (service as any).useFallback = true;

    const c1 = await service.incrWithExpire('ops:daily_analyses:2026-12-01', 3600);
    const c2 = await service.incrWithExpire('ops:daily_analyses:2026-12-01', 3600);

    expect(c1).toBe(1);
    expect(c2).toBe(2);
  });

  it('incrWithExpire en production debe fallar closed con ServiceUnavailableException si Redis no está conectado', async () => {
    nodeEnv = 'production';
    const service = new RedisService(mockConfigService as any);
    (service as any).useFallback = true;

    await expect(
      service.incrWithExpire('ops:daily_analyses:2026-12-01', 3600),
    ).rejects.toThrow(ServiceUnavailableException);
  });

  it('incrByWithExpire en dev debe acumular tokens en fallback y en production fallar closed (S-2.3)', async () => {
    const devService = new RedisService(mockConfigService as any);
    (devService as any).useFallback = true;

    const t1 = await devService.incrByWithExpire('ops:daily_tokens:2026-12-01', 25000, 3600);
    const t2 = await devService.incrByWithExpire('ops:daily_tokens:2026-12-01', 25000, 3600);
    expect(t1).toBe(25000);
    expect(t2).toBe(50000);

    nodeEnv = 'production';
    const prodService = new RedisService(mockConfigService as any);
    (prodService as any).useFallback = true;

    await expect(
      prodService.incrByWithExpire('ops:daily_tokens:2026-12-01', 25000, 3600),
    ).rejects.toThrow(ServiceUnavailableException);
  });

  it('evento ready de ioredis debe restaurar useFallback = false y ping debe devolver true cuando responde PONG', async () => {
    const service = new RedisService(mockConfigService as any);
    const client = (service as any).client;
    (service as any).useFallback = true;
    expect(service.isUsingFallback()).toBe(true);

    client.emit('ready');
    expect(service.isUsingFallback()).toBe(false);

    Object.defineProperty(client, 'status', { value: 'ready', configurable: true });
    vi.spyOn(client, 'ping').mockResolvedValue('PONG');
    const ok = await service.ping();
    expect(ok).toBe(true);
    expect(service.isUsingFallback()).toBe(false);
  });
});
