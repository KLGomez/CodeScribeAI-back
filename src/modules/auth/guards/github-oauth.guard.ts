import {
  Injectable,
  ExecutionContext,
  UnauthorizedException,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ConfigService } from '@nestjs/config';
import { Response } from 'express';
import * as crypto from 'crypto';
import { RedisService } from '../../../common/redis/redis.service';

export const OAUTH_STATE_COOKIE = 'oauth_state';
const OAUTH_STATE_TTL_SECONDS = 300;

export function parseCookie(
  cookieHeader: string | undefined,
  name: string,
): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return part.slice(idx + 1).trim();
      }
    }
  }
  return null;
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

@Injectable()
export class GithubLoginGuard extends AuthGuard('github') {
  constructor(
    private readonly redisService: RedisService,
    private readonly configService: ConfigService,
  ) {
    super();
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const res = context.switchToHttp().getResponse<Response>();
    const state = crypto.randomBytes(32).toString('hex');
    const isProd = this.configService.get<string>('nodeEnv') === 'production';

    await this.redisService.set(
      `oauth:github:state:${state}`,
      '1',
      OAUTH_STATE_TTL_SECONDS,
    );

    res.cookie(OAUTH_STATE_COOKIE, state, {
      httpOnly: true,
      sameSite: 'lax',
      secure: isProd,
      maxAge: OAUTH_STATE_TTL_SECONDS * 1000,
      path: '/',
    });

    req._githubOAuthState = state;
    return (await super.canActivate(context)) as boolean;
  }

  getAuthenticateOptions(context: ExecutionContext) {
    const req = context.switchToHttp().getRequest();
    return { state: req._githubOAuthState };
  }
}

@Injectable()
export class GithubCallbackGuard extends AuthGuard('github') {
  constructor(
    private readonly redisService: RedisService,
    private readonly configService: ConfigService,
  ) {
    super();
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const res = context.switchToHttp().getResponse<Response>();
    const queryState =
      typeof req.query?.state === 'string' ? req.query.state : '';
    const cookieState = parseCookie(req.headers?.cookie, OAUTH_STATE_COOKIE);
    const isProd = this.configService.get<string>('nodeEnv') === 'production';

    res.clearCookie(OAUTH_STATE_COOKIE, {
      httpOnly: true,
      sameSite: 'lax',
      secure: isProd,
      path: '/',
    });

    if (!queryState || !cookieState || !safeEqual(queryState, cookieState)) {
      throw new UnauthorizedException('Estado OAuth inválido o ausente');
    }

    const stored = await this.redisService.getDel(
      `oauth:github:state:${queryState}`,
    );
    if (!stored) {
      throw new UnauthorizedException('Estado OAuth inválido o expirado');
    }

    return (await super.canActivate(context)) as boolean;
  }
}
