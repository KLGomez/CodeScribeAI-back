import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Job as BullJob, Queue, UnrecoverableError } from 'bullmq';
import { HttpException, Logger, OnApplicationBootstrap, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JobsService, JOB_BUDGET_MS, BUSY_DELAY_MS } from './jobs.service';
import { JobStatus } from './schemas/job.schema';
import { AiGatewayService } from '../ai-gateway/ai-gateway.service';
import { DocumentationService } from '../documentation/documentation.service';
import { UsersService } from '../users/users.service';
import { decryptToken } from '../../common/utils/crypto.util';
import { Types } from 'mongoose';

const REPO_NOT_FOUND_MESSAGE =
  'Repositorio no encontrado o privado: CodeScribe AI analiza únicamente repositorios públicos de GitHub.';
const LEGACY_REPO_NOT_FOUND_MESSAGE =
  'El repositorio solicitado no existe o no tienes permisos para acceder a él.';

interface AnalysisJobData {
  jobId: string;
  userId: string;
  repoUrl: string;
  requestId?: string;
  deadline?: number;
}

@Processor('analysis', {
  concurrency: 3,
  lockDuration: 180000,
  stalledInterval: 30000,
  maxStalledCount: 2,
})
export class JobsProcessor extends WorkerHost implements OnApplicationBootstrap {
  private readonly logger = new Logger(JobsProcessor.name);

  constructor(
    private jobsService: JobsService,
    private aiGatewayService: AiGatewayService,
    private documentationService: DocumentationService,
    private usersService: UsersService,
    private configService: ConfigService,
    @Optional() @InjectQueue('analysis') private readonly analysisQueue?: Queue,
  ) {
    super();
  }

  async onApplicationBootstrap(): Promise<void> {
    if (!this.analysisQueue) return;
    try {
      const activeJobs = await this.analysisQueue.getActive();
      if (activeJobs.length > 0) {
        this.logger.warn(
          `Worker iniciado con ${activeJobs.length} job(s) activos pendientes de recuperación de lock/stalled en BullMQ`,
        );
      }
    } catch (err: any) {
      this.logger.warn(`No se pudo inspeccionar cola BullMQ en bootstrap: ${err?.message ?? err}`);
    }
  }

  async process(job: BullJob<AnalysisJobData>): Promise<void> {
    const { jobId, userId, repoUrl, requestId } = job.data;
    const startTime = Date.now();
    const deadline = job.data.deadline ?? (job.timestamp ?? startTime) + JOB_BUDGET_MS;

    this.logger.log(`Iniciando procesamiento de job ${jobId} para ${repoUrl}`);

    // Etapa 1: Conectando y validando credenciales
    const started = await this.jobsService.updateStatus(jobId, JobStatus.PROCESSING, {
      progress: 15,
      stage: 'conectando',
    });
    if (!started) return;
    const saved = await this.documentationService.findByJob(jobId, userId);
    if (saved) {
      await this.jobsService.complete(jobId, saved);
      return;
    }

    let claimed = false;
    let confirmedUnused = false;
    try {
      const user = await this.usersService.findByIdWithToken(userId);
      if (!user) {
        throw new UnrecoverableError('Usuario asociado al trabajo no encontrado');
      }

      const key = this.configService.get<string>('githubTokenEncryptionKey');
      const githubToken = user.githubToken ? decryptToken(user.githubToken, key) : '';

      if (deadline > Date.now() + 1000) {
        await this.aiGatewayService.waitUntilReady(deadline);
      }

      // Etapa 2: Leyendo repositorio con Git Trees API
      await this.jobsService.updateStatus(jobId, JobStatus.PROCESSING, {
        progress: 40,
        stage: 'leyendo_repositorio',
      });

      const remainingMs = deadline - Date.now() - 1000;
      if (remainingMs <= 0) {
        throw new HttpException(
          { errorCode: 'AI_TIMEOUT', message: 'Se agotó el plazo del análisis.' },
          504,
        );
      }
      if (!(await this.jobsService.claimDispatch(jobId))) {
        // Otro worker ya tomó este trabajo. Solo él puede cerrarlo.
        return;
      }
      claimed = true;
      const result = await this.aiGatewayService.analyze({
        remainingMs,
        repoUrl,
        githubToken,
        userId,
        jobId,
        requestId: requestId || jobId,
      });

      if (result.calls) {
        result.tokensUsed = await this.jobsService.recordUsage(
          jobId,
          result.calls,
          result.commitSha,
        );
      }
      // Etapa 3: Generando documentación con Gemini
      await this.jobsService.updateStatus(jobId, JobStatus.PROCESSING, {
        progress: 85,
        stage: 'generando_documentacion',
      });

      // Etapa 4: Guardando documentación
      await this.jobsService.updateStatus(jobId, JobStatus.PROCESSING, {
        progress: 95,
        stage: 'guardando',
      });

      const doc = await this.documentationService.create({
        userId: new Types.ObjectId(userId),
        jobId: new Types.ObjectId(jobId),
        repoUrl,
        content: result.markdown,
        sections: result.sections,
        tokensUsed: result.tokensUsed,
        filesAnalyzed: result.filesAnalyzed ?? 0,
        filesTotal: result.filesTotal ?? 0,
        truncated: result.truncated ?? false,
        expiresAt: user.expiresAt, // Limpieza automática TTL si es usuario demo
      });

      await this.jobsService.complete(jobId, doc, Date.now() - startTime);

      this.logger.log(`Job ${jobId} completado exitosamente en ${Date.now() - startTime}ms`);
    } catch (error: any) {
      this.logger.error(`Error en procesamiento de job ${jobId}: ${error.message}`);

      let errorCode = 'AI_UNAVAILABLE';
      let errorMessage =
        'El servicio de análisis no está disponible temporalmente. Por favor, reintenta más tarde.';

      const httpStatus: number | undefined =
        error instanceof HttpException
          ? error.getStatus()
          : (error?.status ?? error?.response?.status);

      const httpResponse = error instanceof HttpException ? error.getResponse() : undefined;

      // Mapear respuestas tipificadas de AiGatewayService o del motor de IA
      const detail = error?.response?.data?.detail;
      if (httpResponse && typeof httpResponse === 'object') {
        const respObj = httpResponse as Record<string, any>;
        if (Array.isArray(respObj.calls)) {
          confirmedUnused = respObj.calls.length === 0;
          if (!confirmedUnused) await this.jobsService.recordUsage(jobId, respObj.calls);
        }
        errorCode = respObj.errorCode || respObj.code || errorCode;
        errorMessage = respObj.message || errorMessage;
      } else if (typeof httpResponse === 'string') {
        errorMessage = httpResponse;
      } else if (detail && typeof detail === 'object') {
        errorCode = detail.code || errorCode;
        errorMessage = detail.message || errorMessage;
      } else if (typeof detail === 'string') {
        errorMessage = detail;
      } else if (httpStatus === 429) {
        errorCode = 'GITHUB_RATE_LIMIT';
        errorMessage =
          'GitHub ha limitado temporalmente las consultas. Por favor, espera unos minutos o inicia sesión con tu cuenta.';
      } else if (httpStatus === 404) {
        errorCode = 'REPO_NOT_FOUND';
        errorMessage = REPO_NOT_FOUND_MESSAGE;
      } else if (httpStatus === 422) {
        errorCode = 'REPO_EMPTY';
        errorMessage =
          'El repositorio está vacío o no contiene código fuente válido para analizar.';
      } else if (
        error?.code === 'ECONNABORTED' ||
        error?.message?.toLowerCase().includes('timeout')
      ) {
        errorCode = 'AI_TIMEOUT';
        errorMessage = 'El tiempo de espera para generar la documentación ha expirado.';
      }

      if (errorCode === 'REPO_NOT_FOUND' && errorMessage === LEGACY_REPO_NOT_FOUND_MESSAGE) {
        errorMessage = REPO_NOT_FOUND_MESSAGE;
      }

      const maxAttempts = job.opts?.attempts ?? 1;
      const isLastAttempt = job.attemptsMade + 1 >= maxAttempts;
      const busy = errorCode === 'AI_BUSY';
      if (busy) {
        await this.jobsService.updateStatus(jobId, JobStatus.PROCESSING, { dispatched: false });
      }
      // Solo AI_BUSY garantiza que el motor no inició el análisis.
      const isUnrecoverable = !busy || Date.now() + BUSY_DELAY_MS + 1000 >= deadline;

      if (isUnrecoverable || isLastAttempt) {
        const persisted = await this.documentationService.findByJob(jobId, userId);
        if (persisted) {
          await this.jobsService.complete(jobId, persisted);
          return;
        }
        await this.jobsService.updateStatus(
          jobId,
          JobStatus.ERROR,
          { errorCode, errorMessage, ...(confirmedUnused ? { dispatched: false } : {}) },
          false,
          !claimed,
        );
      }

      if (isUnrecoverable && !isLastAttempt && !(error instanceof UnrecoverableError)) {
        throw new UnrecoverableError(errorMessage);
      }

      throw error;
    }
  }
}
