import {
  Injectable,
  ConflictException,
  Logger,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
  HttpException,
  HttpStatus,
  OnApplicationBootstrap,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { ConfigService } from '@nestjs/config';
import { Job, JobDocument, JobStatus } from './schemas/job.schema';
import { UsersService } from '../users/users.service';
import { RedisService } from '../../common/redis/redis.service';

import { AiGatewayService, ModelCall } from '../ai-gateway/ai-gateway.service';

export const JOB_BUDGET_MS = 360_000;
export const BUSY_DELAY_MS = 30_000;

@Injectable()
export class JobsService implements OnApplicationBootstrap {
  constructor(
    @InjectModel(Job.name) private jobModel: Model<JobDocument>,
    @InjectQueue('analysis') private analysisQueue: Queue,
    private usersService: UsersService,
    private configService: ConfigService,
    private redisService: RedisService,
    private gateway: AiGatewayService,
  ) {}

  async onApplicationBootstrap() {
    // No admitir solicitudes sin el índice que protege contra duplicados.
    await this.jobModel.createIndexes();
    // Reparación puntual de staging solo tras verificar en los logs que no hubo POST.
    const verified = process.env.STAGING_VERIFIED_UNSENT_JOB;
    if (
      process.env.RENDER_EXTERNAL_URL?.startsWith('https://codescribe-stg-app-') &&
      verified &&
      /^[a-f0-9]{24}$/.test(verified)
    ) {
      await this.reconcileUnsent(verified);
    }
  }

  async reconcileUnsent(id: string) {
    const result = await this.jobModel.updateOne(
      {
        _id: id,
        status: JobStatus.ERROR,
        errorCode: 'AI_UNAVAILABLE',
        admitted: true,
        dispatched: true,
        documentationId: { $exists: false },
        calls: { $exists: false },
        tokensUsed: { $exists: false },
        usagePending: { $ne: true },
      },
      { $set: { dispatched: false, refundPending: true } },
    );
    if (result.modifiedCount) await this.finishRefund(id);
  }

  async finishRefund(id: string) {
    try {
      if (!(await this.redisService.refundBudget(id))) return;
      await this.jobModel.updateOne(
        { _id: id, refundPending: true },
        { $unset: { refundPending: 1 } },
      );
    } catch {
      Logger.warn('Devolución pendiente de conciliación', JobsService.name);
    }
  }

  async create(userId: string, repoUrl: string, requestId?: string): Promise<JobDocument> {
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

    const activeRepo = repoUrl
      .toLowerCase()
      .replace(/\/$/, '')
      .replace(/\.git$/, '');
    const findActive = () =>
      this.jobModel
        .findOne({
          userId: new Types.ObjectId(userId),
          $or: [{ activeRepo }, { repoUrl }],
          status: { $in: [JobStatus.QUEUED, JobStatus.PROCESSING] },
        })
        .sort({ createdAt: -1 })
        .exec();
    const existing = await findActive();
    if (existing) return existing;

    const previous = await this.jobModel
      .findOne({
        userId: new Types.ObjectId(userId),
        repoKey: activeRepo,
        status: JobStatus.DONE,
        commitSha: { $type: 'string' },
      })
      .sort({ createdAt: -1 })
      .exec();
    if (previous) {
      const sha = await this.gateway.publicRevision(repoUrl);
      if (sha) {
        const cached =
          sha === previous.commitSha
            ? previous
            : await this.jobModel
                .findOne({
                  userId: new Types.ObjectId(userId),
                  repoKey: activeRepo,
                  status: JobStatus.DONE,
                  commitSha: sha,
                })
                .sort({ createdAt: -1 })
                .exec();
        if (cached && (await this.usersService.hasDocument(userId, String(cached._id))))
          return cached;
      }
    }

    await this.usersService.prepareQuota(userId);
    let job: JobDocument;
    try {
      job = await this.jobModel.create({
        userId: new Types.ObjectId(userId),
        repoUrl,
        activeRepo,
        repoKey: activeRepo,
        deadlineAt: new Date(Date.now() + JOB_BUDGET_MS),
        admitted: false,
        status: JobStatus.QUEUED,
        stage: 'conectando',
        expiresAt: user.expiresAt,
      });
    } catch (error) {
      if ((error as { code?: number }).code === 11000) {
        const winner = await findActive();
        if (winner) return winner;
      }
      throw error;
    }

    const jobId = String(job._id);
    const limit = this.usersService.analysisLimit(user);
    try {
      if (!(await this.usersService.reserveAnalysis(userId, jobId, limit))) {
        throw new ForbiddenException({
          errorCode: user.isDemo ? 'DEMO_LIMIT_REACHED' : 'FREE_LIMIT_REACHED',
          message: `Has alcanzado el límite de ${limit} análisis. Elimina un documento o espera a que se libere un cupo.`,
        });
      }
      await this.reserveBudget(jobId, user.isDemo);
      const result = await this.jobModel.updateOne(
        { _id: jobId, status: JobStatus.QUEUED, admitted: false },
        { $set: { admitted: true } },
      );
      if (!result.modifiedCount) throw new ServiceUnavailableException('Admisión interrumpida');
      job.admitted = true;
    } catch (error) {
      await this.updateStatus(jobId, JobStatus.ERROR, {
        errorCode: 'ADMISSION_FAILED',
        errorMessage: 'No se pudo admitir el análisis.',
      });
      throw error;
    }
    try {
      await this.enqueue(job, requestId);
    } catch {
      const error = {
        errorCode: 'QUEUE_UNAVAILABLE',
        errorMessage: 'No se pudo encolar el análisis.',
      };
      await this.updateStatus(jobId, JobStatus.ERROR, error, true);
      throw new ServiceUnavailableException({
        errorCode: error.errorCode,
        message: error.errorMessage,
      });
    }
    return job;
  }

  async enqueue(job: JobDocument, requestId?: string) {
    const jobId = String(job._id);
    await this.analysisQueue.add(
      'analyze-repo',
      {
        jobId,
        userId: String(job.userId),
        repoUrl: job.repoUrl,
        requestId,
        deadline: job.deadlineAt?.getTime(),
      },
      {
        jobId,
        attempts: 2,
        backoff: { type: 'fixed', delay: BUSY_DELAY_MS },
        removeOnComplete: { age: 86400, count: 1000 },
        removeOnFail: { age: 86400, count: 1000 },
      },
    );
  }

  private async reserveBudget(jobId: string, isDemo: boolean) {
    // Tope global diario y mensual operativo (fail-closed en producción vía incrWithExpire / incrByWithExpire)
    const maxDailyGlobalAnalyses = this.configService.get<number>('ops.maxDailyGlobalAnalyses', 40);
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
    const maxMonthlyUsdCap = this.configService.get<number>('ops.maxMonthlyUsdCap', 20.0);
    const estimatedCostPerAnalysisUsd = this.configService.get<number>(
      'ops.estimatedCostPerAnalysisUsd',
      0.05,
    );

    const safeCost = estimatedCostPerAnalysisUsd > 0 ? estimatedCostPerAnalysisUsd : 0.05;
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

    const ttl = 86400 * 2;
    const entries = [
      { key: dailyRequestsKey, amount: 1, limit: maxDailyGlobalRequests, ttl },
      { key: dailyTokensKey, amount: estimatedTokensPerAnalysis, limit: maxDailyGlobalTokens, ttl },
      { key: dailyGlobalKey, amount: 1, limit: effectiveDailyCap, ttl },
      { key: monthlyGlobalKey, amount: 1, limit: effectiveMonthlyCap, ttl: 86400 * 35 },
    ];
    const demoKey = `demo:daily_count:${today}`;
    if (isDemo)
      entries.push({
        key: demoKey,
        amount: 1,
        limit: this.configService.get<number>('demo.dailyAnalysisLimit', 50),
        ttl,
      });
    const denied = await this.redisService.reserveBudget(jobId, entries);
    if (denied === demoKey)
      throw new ForbiddenException({
        errorCode: 'DEMO_LIMIT_REACHED',
        message: 'Se alcanzó el límite diario de demostraciones.',
      });
    if (denied)
      throw new HttpException(
        {
          errorCode: 'DAILY_CAP_REACHED',
          message:
            'Se alcanzó el límite operativo de análisis. Puedes explorar /demo o intentar más tarde.',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
  }

  async claimDispatch(id: string) {
    const result = await this.jobModel.updateOne(
      { _id: id, status: JobStatus.PROCESSING, dispatched: { $ne: true } },
      { $set: { dispatched: true } },
    );
    return result.modifiedCount === 1;
  }

  async recordUsage(id: string, calls: ModelCall[], commitSha?: string) {
    const tokensUsed = calls.reduce((total, call) => total + (call.totalTokens ?? 0), 0);
    const partialUsage = calls.some((call) => call.totalTokens == null);
    const updated = await this.jobModel.updateOne(
      { _id: id, calls: { $exists: false } },
      { $set: { calls, tokensUsed, partialUsage, usagePending: true, commitSha } },
    );
    if (updated.modifiedCount) await this.settleUsage(id, tokensUsed, calls.length, partialUsage);
    return tokensUsed;
  }

  async settleUsage(id: string, tokens: number, requests: number, partial: boolean) {
    try {
      await this.redisService.settleBudget(id, tokens, requests, partial);
      await this.jobModel.updateOne(
        { _id: id },
        { $unset: { usagePending: 1 } },
        { timestamps: false },
      );
    } catch {
      // El recuperador vuelve a intentar la conciliación sin invocar al motor.
      return false;
    }
    return true;
  }

  async active(userId: string) {
    return this.jobModel
      .find({
        userId: new Types.ObjectId(userId),
        status: { $in: [JobStatus.QUEUED, JobStatus.PROCESSING] },
        admitted: { $ne: false },
      })
      .select('repoUrl status stage progress createdAt updatedAt')
      .sort({ createdAt: -1 })
      .exec();
  }

  async cancel(id: string, userId: string) {
    const owner = new Types.ObjectId(userId);
    // El worker compite por el mismo estado. Solo una transición puede ganar.
    const job =
      (await this.jobModel
        .findOneAndUpdate(
          {
            _id: id,
            userId: owner,
            status: JobStatus.QUEUED,
            admitted: true,
            dispatched: { $ne: true },
          },
          {
            $set: { status: JobStatus.CANCELLED, stage: 'cancelado', cancellationPending: true },
            $unset: { activeRepo: 1 },
          },
          { returnDocument: 'after' },
        )
        .exec()) ?? (await this.jobModel.findOne({ _id: id, userId: owner }).exec());
    if (!job) throw new NotFoundException('Trabajo no encontrado');
    if (job.status !== JobStatus.CANCELLED) {
      throw new ConflictException('El análisis ya salió de la cola.');
    }
    if (job.cancellationPending) await this.finishCancellation(job);
    return { status: JobStatus.CANCELLED, stage: 'cancelado', progress: 0 };
  }

  async finishCancellation(job: JobDocument) {
    const id = String(job._id);
    try {
      await this.usersService.releaseAnalysis(String(job.userId), id);
      if (!(await this.redisService.refundBudget(id))) return;
      const queued = await this.analysisQueue.getJob(id);
      if (queued && !(await queued.isActive())) await queued.remove();
      await this.jobModel.updateOne({ _id: id }, { $unset: { cancellationPending: 1 } });
    } catch {
      Logger.warn(`Cancelación pendiente de conciliación para ${id}`, JobsService.name);
    }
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

  async complete(jobId: string, doc: { _id: unknown; tokensUsed: number }, durationMs?: number) {
    return this.updateStatus(jobId, JobStatus.DONE, {
      documentationId: String(doc._id),
      tokensUsed: doc.tokensUsed,
      durationMs,
      progress: 100,
      stage: 'completado',
    });
  }

  async updateStatus(
    id: string,
    status: JobStatus,
    extra: Partial<Job> = {},
    onlyQueued = false,
    onlyUndispatched = false,
  ): Promise<boolean> {
    const terminal = status === JobStatus.ERROR || status === JobStatus.DONE;
    const refundOnFailure =
      status === JobStatus.ERROR && (onlyUndispatched || onlyQueued || extra.dispatched === false);
    const previous = await this.jobModel
      .findOneAndUpdate(
        {
          _id: id,
          ...(onlyUndispatched ? { dispatched: { $ne: true } } : {}),
          status: onlyQueued ? JobStatus.QUEUED : { $in: [JobStatus.QUEUED, JobStatus.PROCESSING] },
        },
        {
          $set: { ...extra, status, ...(refundOnFailure ? { refundPending: true } : {}) },
          ...(terminal ? { $unset: { activeRepo: 1 } } : {}),
        },
      )
      .exec();
    if (previous && status === JobStatus.ERROR) {
      await this.usersService.releaseAnalysis(String(previous.userId), id);
      if (
        previous.status === JobStatus.QUEUED ||
        (previous.admitted && (!previous.dispatched || extra.dispatched === false))
      ) {
        if (!refundOnFailure)
          await this.jobModel.updateOne({ _id: id }, { $set: { refundPending: true } });
        await this.finishRefund(id);
      }
    }
    return !!previous;
  }
}
