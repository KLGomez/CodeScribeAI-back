import { NestFactory, Reflector } from '@nestjs/core';
import { ValidationPipe, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { json, urlencoded } from 'express';
import helmet from 'helmet';
import * as crypto from 'crypto';
import { AppModule } from './app.module';
import { AllExceptionsFilter } from './common/filters/http-exception.filter';
import { JwtAuthGuard } from './common/guards/jwt-auth.guard';

async function bootstrap() {
  const logger = new Logger('Bootstrap');
  const app = await NestFactory.create(AppModule);
  app.enableShutdownHooks();

  const configService = app.get(ConfigService);
  const reflector = app.get(Reflector);

  // B-2: Configurar trust proxy para deteccion precisa de IP detras de proxies inversos
  const trustProxy = configService.get('trustProxy');
  if (trustProxy !== false && trustProxy !== undefined) {
    (app.getHttpAdapter().getInstance() as any).set('trust proxy', trustProxy);
  }

  // Middleware de trazabilidad X-Request-Id
  app.use((req: any, res: any, next: () => void) => {
    const incomingId = req.headers['x-request-id'];
    const requestId =
      typeof incomingId === 'string' &&
      incomingId.trim().length > 0 &&
      incomingId.length <= 128
        ? incomingId.trim()
        : crypto.randomUUID();
    req.requestId = requestId;
    res.setHeader('X-Request-Id', requestId);
    next();
  });

  // B-11: Limite global de payload para prevenir ataques DoS por cuerpos gigantes
  app.use(json({ limit: '1mb' }));
  app.use(urlencoded({ extended: true, limit: '1mb' }));

  app.use(helmet());

  const frontendUrl = configService.get<string>('frontendUrl');
  const isDev = configService.get<string>('nodeEnv') === 'development';
  const allowedOrigins: string | string[] = isDev
    ? Array.from(new Set([frontendUrl, 'http://localhost:8080', 'http://localhost:5173', 'http://127.0.0.1:8080', 'http://127.0.0.1:5173'].filter(Boolean)))
    : frontendUrl;

  app.enableCors({
    origin: allowedOrigins,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    exposedHeaders: ['X-Request-Id'],
  });

  app.setGlobalPrefix('api');

  app.useGlobalPipes(
    new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }),
  );

  app.useGlobalFilters(new AllExceptionsFilter());
  app.useGlobalGuards(new JwtAuthGuard(reflector));

  const port = configService.get<number>('port');
  await app.listen(port ?? 3001);
  logger.log(`🚀 Backend running at http://localhost:${port}/api`);
}

bootstrap();
