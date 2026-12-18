import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { ThrottlerModule, ThrottlerGuard } from '@nestjs/throttler';
import { APP_GUARD } from '@nestjs/core';
import { BullModule } from '@nestjs/bullmq';
import { AppController } from './app.controller';
import configuration from './config/configuration';
import { DatabaseModule } from './database/database.module';
import { AuthModule } from './modules/auth/auth.module';
import { UsersModule } from './modules/users/users.module';
import { RepositoryModule } from './modules/repository/repository.module';
import { JobsModule } from './modules/jobs/jobs.module';
import { DocumentationModule } from './modules/documentation/documentation.module';
import { AiGatewayModule } from './modules/ai-gateway/ai-gateway.module';
import { NotionExportModule } from './modules/notion-export/notion-export.module';

import { RedisModule } from './common/redis/redis.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, load: [configuration] }),
    RedisModule,
    ThrottlerModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (cfg: ConfigService) => [
        {
          ttl: cfg.get<number>('throttle.ttl') * 1000,
          limit: cfg.get<number>('throttle.limit'),
        },
      ],
    }),
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (cfg: ConfigService) => ({
        connection: {
          username: cfg.get<string>('redis.username'),
          tls: cfg.get<boolean>('redis.tls') ? { servername: cfg.get<string>('redis.host') } : undefined,
          host: cfg.get<string>('redis.host'),
          port: cfg.get<number>('redis.port'),
          password: cfg.get<string>('redis.password') || undefined,
        },
      }),
    }),
    BullModule.registerQueue({ name: 'analysis' }),
    DatabaseModule,
    AuthModule,
    UsersModule,
    RepositoryModule,
    JobsModule,
    DocumentationModule,
    AiGatewayModule,
    NotionExportModule,
  ],
  controllers: [AppController],
  providers: [
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
  ],
})
export class AppModule {}
