import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { InjectModel } from '@nestjs/mongoose';
import { Queue } from 'bullmq';
import { Model } from 'mongoose';
import { DocumentationService } from '../documentation/documentation.service';
import { Job, JobDocument, JobStatus } from './schemas/job.schema';
import { JobsService } from './jobs.service';

const MINUTE = 60_000;
const STALE_AFTER = 10 * MINUTE;

@Injectable()
export class JobsRecovery implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(JobsRecovery.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    @InjectModel(Job.name) private readonly model: Model<JobDocument>,
    @InjectQueue('analysis') private readonly queue: Queue,
    private readonly jobs: JobsService,
    private readonly docs: DocumentationService,
  ) {}

  async onApplicationBootstrap() {
    await this.recover();
    this.timer = setInterval(() => void this.recover(), MINUTE);
    this.timer.unref();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  async recover() {
    if (this.running) return;
    this.running = true;
    try {
      const refunds = await this.model
        .find({ status: JobStatus.ERROR, refundPending: true })
        .limit(100)
        .exec();
      for (const job of refunds) await this.jobs.finishRefund(String(job._id));
      const cancellations = await this.model.find({ cancellationPending: true }).limit(100).exec();
      for (const job of cancellations) await this.jobs.finishCancellation(job);
      const pending = await this.model.find({ usagePending: true }).limit(100).exec();
      for (const job of pending) {
        await this.jobs.settleUsage(
          String(job._id),
          job.tokensUsed ?? 0,
          job.calls?.length ?? 0,
          !!job.partialUsage,
        );
      }
      const stale = await this.model
        .find({
          status: { $in: [JobStatus.QUEUED, JobStatus.PROCESSING] },
          $or: [
            { deadlineAt: { $lte: new Date() } },
            {
              admitted: true,
              dispatched: { $ne: true },
              updatedAt: { $lt: new Date(Date.now() - MINUTE) },
            },
            { updatedAt: { $lt: new Date(Date.now() - STALE_AFTER) } },
          ],
        })
        .exec();
      if (!stale.length) return;
      // Antes de la migración BullMQ asignaba sus propios identificadores.
      const legacy = stale.some((job) => job.admitted === undefined)
        ? await this.queue.getJobs(['active', 'waiting', 'delayed'])
        : [];
      for (const job of stale) {
        try {
          const id = String(job._id);
          if (legacy.some((item) => item?.data.jobId === id)) continue;
          const queued = await this.queue.getJob(id);
          const state = await queued?.getState();
          const expired = job.deadlineAt && job.deadlineAt.getTime() <= Date.now();
          if (expired && !job.dispatched && state !== 'active') {
            await this.jobs.updateStatus(
              id,
              JobStatus.ERROR,
              {
                errorCode: 'AI_TIMEOUT',
                errorMessage: 'Se agotó el plazo de espera del análisis.',
              },
              job.status === JobStatus.QUEUED,
            );
            continue;
          }
          if (state && !['failed', 'completed', 'unknown'].includes(state)) continue;
          const saved = await this.docs.findByJob(id, String(job.userId));
          if (saved) {
            await this.jobs.complete(id, saved);
          } else if (!queued && job.admitted && !job.dispatched && !expired) {
            await this.jobs.enqueue(job);
          } else {
            await this.jobs.updateStatus(id, JobStatus.ERROR, {
              errorCode: 'AI_UNAVAILABLE',
              errorMessage: 'El análisis fue interrumpido.',
            });
          }
        } catch (error) {
          this.logger.warn(`No se pudo recuperar el trabajo ${job._id}: ${String(error)}`);
        }
      }
    } catch (error) {
      this.logger.error(`Fallo al consultar trabajos interrumpidos: ${String(error)}`);
    } finally {
      this.running = false;
    }
  }
}
