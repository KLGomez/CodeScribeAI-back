import { Injectable, OnModuleDestroy, Logger, ServiceUnavailableException } from '@nestjs/common';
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
        username: this.configService.get<string>('redis.username'),
        tls: this.configService.get<boolean>('redis.tls') ? { servername: host } : undefined,
        password: password || undefined,
        lazyConnect: true,
        maxRetriesPerRequest: 1,
        enableOfflineQueue: false,
        retryStrategy: isProd ? (times) => Math.min(times * 500, 5000) : () => null, // No reintentar en bucle infinito si no hay Redis local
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

  async reserveBudget(
    jobId: string,
    entries: { key: string; amount: number; limit: number; ttl: number }[],
  ): Promise<string | null> {
    if (!(await this.ensureConnection()) || !this.client) {
      throw new ServiceUnavailableException('No se pudo verificar la cuota de análisis');
    }
    // Primero validar todos los contadores, después incrementar en la misma operación.
    const script = `
      local marker = KEYS[#KEYS]
      if redis.call('EXISTS', marker) == 1 then return false end
      for i=1,#KEYS-1 do
        local key = KEYS[i]
        local value = tonumber(redis.call('GET',key) or '0')
        if value + tonumber(ARGV[3*i-2]) > tonumber(ARGV[3*i-1]) then return key end
      end
      for i=1,#KEYS-1 do
        local key = KEYS[i]
        redis.call('HSET',marker,key,ARGV[3*i-2])
        redis.call('INCRBY',key,ARGV[3*i-2])
        redis.call('EXPIRE',key,ARGV[3*i])
      end
      redis.call('EXPIRE',marker,86400)
      return false
    `;
    try {
      const denied = await this.client.eval(
        script,
        entries.length + 1,
        ...entries.map((entry) => entry.key),
        `ops:reservation:${jobId}`,
        ...entries.flatMap((entry) => [entry.amount, entry.limit, entry.ttl]),
      );
      return typeof denied === 'string' ? denied : null;
    } catch {
      throw new ServiceUnavailableException('No se pudo reservar la cuota de análisis');
    }
  }

  // Reemplaza la reserva una sola vez y en las claves del día de admisión.
  async settleBudget(jobId: string, tokens: number, requests: number, partial: boolean) {
    if (!(await this.ensureConnection()) || !this.client) throw new ServiceUnavailableException();
    await this.client.eval(
      `
      local entries = redis.call('HGETALL', KEYS[1])
      for i=1,#entries,2 do
        local key = entries[i]
        local reserved = tonumber(entries[i+1])
        local actual = nil
        if string.match(key, '^ops:daily_tokens:') then
          actual = tonumber(ARGV[1])
          if ARGV[3] == '1' then actual = math.max(reserved, actual) end
        elseif string.match(key, '^ops:daily_requests:') then
          actual = tonumber(ARGV[2])
        end
        if actual and redis.call('EXISTS',key) == 1 then
          redis.call('INCRBY', key, actual - reserved)
        end
      end
      return redis.call('DEL', KEYS[1])
    `,
      1,
      `ops:reservation:${jobId}`,
      tokens,
      requests,
      partial ? 1 : 0,
    );
  }

  // Solo se devuelve el presupuesto si el análisis nunca llegó a ejecutarse.
  async refundBudget(jobId: string): Promise<boolean> {
    if (!(await this.ensureConnection()) || !this.client) {
      this.logger.warn(`Redis no disponible para devolver la reserva de ${jobId}`);
      return false;
    }
    await this.client.eval(
      `
      local entries = redis.call('HGETALL', KEYS[1])
      for i=1,#entries,2 do
        local current = tonumber(redis.call('GET',entries[i]) or '0')
        if current >= tonumber(entries[i+1]) then
          redis.call('DECRBY',entries[i],entries[i+1])
        end
      end
      return redis.call('DEL', KEYS[1])
    `,
      1,
      `ops:reservation:${jobId}`,
    );
    return true;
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

  async incrByWithExpire(key: string, amount: number, ttlSeconds: number): Promise<number> {
    if ((await this.ensureConnection()) && this.client) {
      try {
        const res = await this.client.multi().incrby(key, amount).expire(key, ttlSeconds).exec();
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
