import {
  Injectable,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
  HttpException,
  HttpStatus,
  OnApplicationBootstrap,
  Logger,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { ConfigService } from '@nestjs/config';
import { Job, JobDocument, JobStatus } from './schemas/job.schema';
import { UsersService } from '../users/users.service';
import { RedisService } from '../../common/redis/redis.service';

@Injectable()
export class JobsService implements OnApplicationBootstrap {
  private readonly logger = new Logger(JobsService.name);

  constructor(
    @InjectModel(Job.name) private jobModel: Model<JobDocument>,
    @InjectQueue('analysis') private analysisQueue: Queue,
    private usersService: UsersService,
    private configService: ConfigService,
    private redisService: RedisService,
  ) {}

  /**
   * B-8: Al arrancar la aplicación, marca como 'error' los jobs que quedaron
   * en estado 'processing' por más de 10 minutos (interrupción de servidor o reinicio).
   */
  async onApplicationBootstrap() {
    const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000);
    try {
      const result = await this.jobModel.updateMany(
        {
          status: JobStatus.PROCESSING,
          updatedAt: { $lt: tenMinutesAgo },
        },
        {
          $set: {
            status: JobStatus.ERROR,
            errorCode: 'AI_UNAVAILABLE',
            errorMessage: 'El análisis fue interrumpido por reinicio o indisponibilidad del servicio',
          },
        },
      );
      if (result.modifiedCount > 0) {
        this.logger.warn(
          `B-8: Se marcaron ${result.modifiedCount} trabajos colgados en estado ERROR`,
        );
      }
    } catch (err: any) {
      this.logger.error(`Error al limpiar trabajos colgados en bootstrap: ${err.message}`);
    }
  }

  async create(
    userId: string,
    repoUrl: string,
    requestId?: string,
  ): Promise<JobDocument> {
    // Kill-switch operativo
    const pauseFlag = this.configService.get<boolean>('ops.pauseAnalyses', false);
    const redisPause = await this.redisService.get('ops:pause_analyses');
    if (pauseFlag || redisPause === '1') {
      throw new ServiceUnavailableException({
        errorCode: 'SERVICE_PAUSED',
        message: 'El servicio de análisis está pausado temporalmente por mantenimiento.',
      });
    }

    const user = await this.usersService.findById(userId);
    if (!user) {
      throw new NotFoundException('Usuario no encontrado');
    }

    // Idempotencia: retornar job activo existente (QUEUED o PROCESSING) para evitar cobro duplicado
    const existingJob = await this.jobModel
      .findOne({
        userId: new Types.ObjectId(userId),
        repoUrl,
        status: { $in: [JobStatus.QUEUED, JobStatus.PROCESSING] },
      })
      .sort({ createdAt: -1 })
      .exec();

    if (existingJob) {
      return existingJob;
    }

    // B-5: Verificaciones de cuotas para usuarios en Modo Demo
    if (user.isDemo) {
      const demoLimit = this.configService.get<number>('demo.analysisLimit', 2);
      if ((user.analysisCount ?? 0) >= demoLimit) {
        throw new ForbiddenException({
          errorCode: 'DEMO_LIMIT_REACHED',
          message: `Has alcanzado el límite de ${demoLimit} análisis para esta sesión de demostración. Por favor, inicia sesión con GitHub para continuar.`,
        });
      }

      // Verificación de tope diario global de análisis demo en Redis
      const dailyLimit = this.configService.get<number>('demo.dailyAnalysisLimit', 50);
      const today = new Date().toISOString().slice(0, 10);
      const dailyKey = `demo:daily_count:${today}`;

      const currentDailyStr = await this.redisService.get(dailyKey);
      const currentDaily = parseInt(currentDailyStr || '0', 10);

      if (currentDaily >= dailyLimit) {
        throw new ForbiddenException({
          errorCode: 'DEMO_LIMIT_REACHED',
          message:
            'Se ha alcanzado el límite diario global de análisis en modo demo. Por favor, inicia sesión con GitHub para continuar.',
        });
      }

      await this.redisService.incrWithExpire(dailyKey, 86400 * 2);
    } else {
      // Verificación de cuota de plan gratuito
      const FREE_LIMIT = 5;
      if (user.plan === 'free' && (user.analysisCount ?? 0) >= FREE_LIMIT) {
        throw new ForbiddenException({
          errorCode: 'FREE_LIMIT_REACHED',
          message: `Has alcanzado el límite de ${FREE_LIMIT} análisis para el plan gratuito. Elimina análisis anteriores para liberar espacio o actualiza a Pro.`,
        });
      }
    }

    // Tope global diario y mensual operativo (fail-closed en producción vía incrWithExpire / incrByWithExpire)
    const maxDailyGlobalAnalyses = this.configService.get<number>(
      'ops.maxDailyGlobalAnalyses',
      40,
    );
    const maxDailyGlobalRequests = this.configService.get<number>(
      'ops.maxDailyGlobalRequests',
      maxDailyGlobalAnalyses,
    );
    const maxDailyGlobalTokens = this.configService.get<number>(
      'ops.maxDailyGlobalTokens',
      1500000,
    );
    const estimatedTokensPerAnalysis = this.configService.get<number>(
      'ops.estimatedTokensPerAnalysis',
      25000,
    );
    const maxDailyUsdCap = this.configService.get<number>('ops.maxDailyUsdCap', 2.0);
    const maxMonthlyUsdCap = this.configService.get<number>(
      'ops.maxMonthlyUsdCap',
      20.0,
    );
    const estimatedCostPerAnalysisUsd = this.configService.get<number>(
      'ops.estimatedCostPerAnalysisUsd',
      0.05,
    );

    const safeCost =
      estimatedCostPerAnalysisUsd > 0 ? estimatedCostPerAnalysisUsd : 0.05;
    const effectiveDailyCap = Math.min(
      maxDailyGlobalAnalyses,
      maxDailyGlobalRequests,
      Math.floor(maxDailyUsdCap / safeCost),
    );
    const effectiveMonthlyCap = Math.floor(maxMonthlyUsdCap / safeCost);

    const now = new Date();
    const today = now.toISOString().slice(0, 10);
    const month = now.toISOString().slice(0, 7);
    const dailyRequestsKey = `ops:daily_requests:${today}`;
    const dailyTokensKey = `ops:daily_tokens:${today}`;
    const dailyGlobalKey = `ops:daily_analyses:${today}`;
    const monthlyGlobalKey = `ops:monthly_analyses:${month}`;

    const dailyRequests = await this.redisService.incrWithExpire(
      dailyRequestsKey,
      86400 * 2,
    );
    if (dailyRequests > effectiveDailyCap) {
      throw new HttpException(
        {
          errorCode: 'DAILY_CAP_REACHED',
          message:
            'Se ha alcanzado el límite diario de solicitudes (Free Tier). Puedes explorar el demo interactivo en /demo o intentar nuevamente mañana.',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const dailyTokens = await this.redisService.incrByWithExpire(
      dailyTokensKey,
      estimatedTokensPerAnalysis,
      86400 * 2,
    );
    if (dailyTokens > maxDailyGlobalTokens) {
      throw new HttpException(
        {
          errorCode: 'DAILY_CAP_REACHED',
          message:
            'Se ha alcanzado el límite diario de tokens de IA (Free Tier). Puedes explorar el demo interactivo en /demo o intentar nuevamente mañana.',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const dailyCount = await this.redisService.incrWithExpire(
      dailyGlobalKey,
      86400 * 2,
    );
    if (dailyCount > effectiveDailyCap) {
      throw new HttpException(
        {
          errorCode: 'DAILY_CAP_REACHED',
          message:
            'Se ha alcanzado el límite operativo diario global de análisis. Puedes probar la demostración en /demo o intentar nuevamente mañana.',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const monthlyCount = await this.redisService.incrWithExpire(
      monthlyGlobalKey,
      86400 * 35,
    );
    if (monthlyCount > effectiveMonthlyCap) {
      throw new HttpException(
        {
          errorCode: 'DAILY_CAP_REACHED',
          message:
            'Se ha alcanzado el límite operativo mensual de análisis. Puedes probar la demostración en /demo o intentar nuevamente más tarde.',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const job = await this.jobModel.create({
      userId: new Types.ObjectId(userId),
      repoUrl,
      status: JobStatus.QUEUED,
      stage: 'conectando',
      expiresAt: user.expiresAt, // Limpieza automática TTL si es usuario demo
    });

    // B-8: Opciones de cola con reintentos controlados, backoff, retención 24h y compensación
    try {
      await this.analysisQueue.add(
        'analyze-repo',
        {
          jobId: (job as any)._id.toString(),
          userId,
          repoUrl,
          requestId,
        },
        {
          attempts: 2,
          backoff: {
            type: 'exponential',
            delay: 3000,
          },
          removeOnComplete: { age: 86400, count: 1000 },
          removeOnFail: { age: 86400, count: 1000 },
        },
      );
    } catch (queueError: any) {
      this.logger.error(
        `Error al encolar job ${(job as any)._id}: ${queueError?.message ?? queueError}`,
      );
      await this.updateStatus((job as any)._id.toString(), JobStatus.ERROR, {
        errorCode: 'QUEUE_UNAVAILABLE',
        errorMessage:
          'No se pudo encolar el análisis temporalmente. Por favor, intenta nuevamente.',
      });
      throw new ServiceUnavailableException({
        errorCode: 'QUEUE_UNAVAILABLE',
        message:
          'No se pudo encolar el análisis temporalmente. Por favor, intenta nuevamente.',
      });
    }

    return job;
  }

  async findById(id: string): Promise<JobDocument | null> {
    return this.jobModel.findById(id).exec();
  }

  async findByUser(userId: string): Promise<JobDocument[]> {
    return this.jobModel
      .find({ userId: new Types.ObjectId(userId) })
      .sort({ createdAt: -1 })
      .exec();
  }

  async updateStatus(
    id: string,
    status: JobStatus,
    extra: Partial<Job> = {},
  ): Promise<void> {
    await this.jobModel.updateOne({ _id: id }, { $set: { status, ...extra } });
  }
}
