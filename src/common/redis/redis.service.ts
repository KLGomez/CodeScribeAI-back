import {
  Injectable,
  OnModuleDestroy,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';

@Injectable()
export class RedisService implements OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private client: Redis | null = null;
  private memoryFallback = new Map<string, { value: string; expiresAt?: number }>();
  private useFallback = false;

  constructor(private configService: ConfigService) {
    const host = this.configService.get<string>('redis.host', 'localhost');
    const port = this.configService.get<number>('redis.port', 6379);
    const password = this.configService.get<string>('redis.password');
    const isProd = this.configService.get<string>('nodeEnv') === 'production';

    try {
      this.client = new Redis({
        host,
        port,
        password: password || undefined,
        lazyConnect: true,
        maxRetriesPerRequest: 1,
        enableOfflineQueue: false,
        retryStrategy: isProd
          ? (times) => Math.min(times * 500, 5000)
          : () => null, // No reintentar en bucle infinito si no hay Redis local
      });

      this.client.on('ready', () => {
        this.useFallback = false;
      });

      this.client.on('error', () => {
        this.useFallback = true;
      });
    } catch {
      this.useFallback = true;
    }
  }

  private isProduction(): boolean {
    return this.configService.get<string>('nodeEnv') === 'production';
  }

  isUsingFallback(): boolean {
    return this.useFallback;
  }

  private async ensureConnection(): Promise<boolean> {
    if (!this.client) return false;
    if (this.client.status === 'ready') {
      this.useFallback = false;
      return true;
    }
    if (this.useFallback) return false;
    try {
      await this.client.connect();
      this.useFallback = false;
      return true;
    } catch {
      this.useFallback = true;
      return false;
    }
  }

  async ping(): Promise<boolean> {
    if (!this.client) return false;
    try {
      if (this.client.status !== 'ready') {
        if (this.client.status === 'wait') {
          await this.client.connect();
        } else {
          return false;
        }
      }
      const pong = await this.client.ping();
      if (pong === 'PONG') {
        this.useFallback = false;
        return true;
      }
      return false;
    } catch {
      this.useFallback = true;
      return false;
    }
  }

  async get(key: string): Promise<string | null> {
    if ((await this.ensureConnection()) && this.client) {
      try {
        return await this.client.get(key);
      } catch {
        this.useFallback = true;
      }
    }

    const item = this.memoryFallback.get(key);
    if (!item) return null;
    if (item.expiresAt && Date.now() > item.expiresAt) {
      this.memoryFallback.delete(key);
      return null;
    }
    return item.value;
  }

  async getDel(key: string): Promise<string | null> {
    if ((await this.ensureConnection()) && this.client) {
      try {
        return await this.client.getdel(key);
      } catch {
        this.useFallback = true;
      }
    }

    if (this.isProduction()) {
      throw new ServiceUnavailableException({
        errorCode: 'REDIS_UNAVAILABLE',
        message: 'Servicio de estado temporalmente no disponible. Intenta nuevamente.',
      });
    }

    const item = this.memoryFallback.get(key);
    if (!item) return null;
    this.memoryFallback.delete(key);
    if (item.expiresAt && Date.now() > item.expiresAt) {
      return null;
    }
    return item.value;
  }

  async incrWithExpire(key: string, ttlSeconds: number): Promise<number> {
    return this.incrByWithExpire(key, 1, ttlSeconds);
  }

  async incrByWithExpire(
    key: string,
    amount: number,
    ttlSeconds: number,
  ): Promise<number> {
    if ((await this.ensureConnection()) && this.client) {
      try {
        const res = await this.client
          .multi()
          .incrby(key, amount)
          .expire(key, ttlSeconds)
          .exec();
        const firstErr = res?.[0]?.[0];
        if (firstErr) {
          throw firstErr;
        }
        return Number(res?.[0]?.[1] ?? 0);
      } catch {
        this.useFallback = true;
      }
    }

    if (this.isProduction()) {
      throw new ServiceUnavailableException({
        errorCode: 'REDIS_UNAVAILABLE',
        message: 'Servicio de cuotas temporalmente no disponible. Intenta nuevamente.',
      });
    }

    const now = Date.now();
    const existing = this.memoryFallback.get(key);
    const isValid = existing && (!existing.expiresAt || now <= existing.expiresAt);
    const current = isValid ? parseInt(existing.value || '0', 10) || 0 : 0;
    const nextVal = current + amount;
    this.memoryFallback.set(key, {
      value: nextVal.toString(),
      expiresAt: now + ttlSeconds * 1000,
    });
    return nextVal;
  }

  async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
    if ((await this.ensureConnection()) && this.client) {
      try {
        if (ttlSeconds) {
          await this.client.set(key, value, 'EX', ttlSeconds);
        } else {
          await this.client.set(key, value);
        }
        return;
      } catch {
        this.useFallback = true;
      }
    }

    this.memoryFallback.set(key, {
      value,
      expiresAt: ttlSeconds ? Date.now() + ttlSeconds * 1000 : undefined,
    });
  }

  async del(key: string): Promise<number> {
    let result = 0;
    if ((await this.ensureConnection()) && this.client) {
      try {
        result = await this.client.del(key);
      } catch {
        this.useFallback = true;
      }
    }
    if (this.memoryFallback.has(key)) {
      this.memoryFallback.delete(key);
      result = 1;
    }
    return result;
  }

  async incr(key: string): Promise<number> {
    if ((await this.ensureConnection()) && this.client) {
      try {
        return await this.client.incr(key);
      } catch {
        this.useFallback = true;
      }
    }

    const currentStr = await this.get(key);
    const nextVal = (parseInt(currentStr || '0', 10) || 0) + 1;
    await this.set(key, nextVal.toString());
    return nextVal;
  }

  async expire(key: string, ttlSeconds: number): Promise<number> {
    if ((await this.ensureConnection()) && this.client) {
      try {
        return await this.client.expire(key, ttlSeconds);
      } catch {
        this.useFallback = true;
      }
    }

    const item = this.memoryFallback.get(key);
    if (item) {
      item.expiresAt = Date.now() + ttlSeconds * 1000;
      return 1;
    }
    return 0;
  }

  async onModuleDestroy() {
    if (this.client && this.client.status === 'ready') {
      try {
        await this.client.quit();
      } catch {
        // ignore
      }
    }
  }
}
