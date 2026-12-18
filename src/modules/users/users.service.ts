import {
  Injectable,
  InternalServerErrorException,
  NotFoundException,
  Logger,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { User, UserDocument } from './schemas/user.schema';
import {
  Documentation,
  DocumentationDocument,
} from '../documentation/schemas/documentation.schema';
import { Job, JobDocument, JobStatus } from '../jobs/schemas/job.schema';
import { Repository, RepositoryDocument } from '../repository/schemas/repository.schema';
import { ConfigService } from '@nestjs/config';
import { encryptToken } from '../../common/utils/crypto.util';

@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);

  constructor(
    @InjectModel(User.name) private userModel: Model<UserDocument>,
    @InjectModel(Documentation.name)
    private documentationModel: Model<DocumentationDocument>,
    @InjectModel(Job.name) private jobModel: Model<JobDocument>,
    @InjectModel(Repository.name)
    private repositoryModel: Model<RepositoryDocument>,
    @InjectQueue('analysis') private analysisQueue: Queue,
    private configService: ConfigService,
  ) {}

  async findOrCreate(profile: {
    githubId: string;
    username: string;
    displayName?: string;
    avatarUrl?: string;
    email?: string;
    accessToken: string;
  }): Promise<UserDocument> {
    const key = this.configService.get<string>('githubTokenEncryptionKey');
    const encryptedToken = encryptToken(profile.accessToken, key);

    return this.userModel.findOneAndUpdate(
      { githubId: profile.githubId },
      {
        $set: {
          username: profile.username,
          displayName: profile.displayName,
          avatarUrl: profile.avatarUrl,
          email: profile.email,
          githubToken: encryptedToken,
        },
      },
      { upsert: true, new: true },
    );
  }

  async createDemoUser(data: {
    githubId: string;
    username: string;
    displayName: string;
    avatarUrl: string;
    email: string;
    expiresAt: Date;
  }): Promise<UserDocument> {
    const key = this.configService.get<string>('githubTokenEncryptionKey');
    const encryptedToken = encryptToken('demo_ephemeral_token', key);

    return this.userModel.create({
      githubId: data.githubId,
      username: data.username,
      displayName: data.displayName,
      avatarUrl: data.avatarUrl,
      email: data.email,
      githubToken: encryptedToken,
      plan: 'free',
      analysisCount: 0,
      isDemo: true,
      expiresAt: data.expiresAt,
    });
  }

  async findById(id: string): Promise<UserDocument | null> {
    return this.userModel.findById(id).exec();
  }

  /** Includes the encrypted githubToken field (excluded by default) */
  async findByIdWithToken(id: string): Promise<UserDocument | null> {
    return this.userModel.findById(id).select('+githubToken').exec();
  }

  async hasDocument(userId: string, jobId: string) {
    return !!(await this.documentationModel.exists({
      userId: new Types.ObjectId(userId),
      jobId: new Types.ObjectId(jobId),
    }));
  }

  analysisLimit(user: Pick<User, 'isDemo' | 'plan'>): number | undefined {
    const FREE_LIMIT = 5;
    return user.isDemo
      ? this.configService.get<number>('demo.analysisLimit', 2)
      : user.plan === 'free'
        ? FREE_LIMIT
        : undefined;
  }

  async usage(userId: string) {
    const [summary] = await this.jobModel.aggregate([
      { $match: { userId: new Types.ObjectId(userId), dispatched: true } },
      {
        $group: {
          _id: null,
          analyses: { $sum: 1 },
          calls: { $sum: { $size: { $ifNull: ['$calls', []] } } },
          inputTokens: { $sum: { $sum: '$calls.inputTokens' } },
          outputTokens: { $sum: { $sum: '$calls.outputTokens' } },
          totalTokens: { $sum: '$tokensUsed' },
          incomplete: { $sum: { $cond: [{ $ifNull: ['$partialUsage', true] }, 1, 0] } },
        },
      },
      { $project: { _id: 0 } },
    ]);
    return (
      summary ?? {
        analyses: 0,
        calls: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        incomplete: 0,
      }
    );
  }

  // Inicialización diferida para cuentas previas a las reservas por trabajo.
  async prepareQuota(userId: string): Promise<void> {
    const user = await this.userModel.findById(userId).select('+analysisJobs').lean();
    if (!user) throw new NotFoundException('Usuario no encontrado');
    const previous = user.analysisJobs;
    const active = await this.jobModel.distinct('_id', {
      userId: new Types.ObjectId(userId),
      status: { $in: [JobStatus.QUEUED, JobStatus.PROCESSING] },
      ...(previous ? { _id: { $in: previous } } : { admitted: { $exists: false } }),
    });
    // Consultar primero los trabajos evita perder una finalización concurrente.
    const saved = await this.documentationModel.distinct('jobId', {
      userId: new Types.ObjectId(userId),
    });
    const jobs = [...new Set([...active, ...saved].map(String))];
    if (previous && previous.length === jobs.length && jobs.every((id) => previous.includes(id)))
      return;
    await this.userModel.updateOne(
      { _id: userId, analysisJobs: previous ?? { $exists: false } },
      { $set: { analysisJobs: jobs, analysisCount: jobs.length } },
    );
  }

  async reserveAnalysis(userId: string, jobId: string, limit?: number): Promise<boolean> {
    const result = await this.userModel.updateOne(
      {
        _id: userId,
        analysisJobs: { $exists: true, $ne: jobId },
        ...(limit === undefined ? {} : { analysisCount: { $lt: limit } }),
      },
      { $push: { analysisJobs: jobId }, $inc: { analysisCount: 1 } },
    );
    return result.modifiedCount === 1;
  }

  async releaseAnalysis(userId: string, jobId: string): Promise<void> {
    await this.userModel.updateOne(
      { _id: userId, analysisJobs: jobId },
      { $pull: { analysisJobs: jobId }, $inc: { analysisCount: -1 } },
    );
  }

  /**
   * Elimina definitivamente la cuenta de un usuario y todos sus datos en cascada:
   * 1. Documentaciones generadas
   * 2. Trabajos (jobs) registrados
   * 3. Repositorios registrados
   * 4. Jobs del usuario en BullMQ
   * 5. Documento del usuario
   */
  async deleteAccount(userId: string): Promise<void> {
    try {
      const targetUserId = Types.ObjectId.isValid(userId) ? new Types.ObjectId(userId) : userId;

      // 1. Eliminar documentaciones generadas por el usuario
      await this.documentationModel
        .deleteMany({
          $or: [{ userId: targetUserId }, { userId }],
        })
        .exec();

      // 2. Eliminar trabajos (jobs) registrados del usuario
      await this.jobModel
        .deleteMany({
          $or: [{ userId: targetUserId }, { userId }],
        })
        .exec();

      // 3. Eliminar repositorios registrados del usuario
      await this.repositoryModel
        .deleteMany({
          $or: [{ userId: targetUserId }, { userId }],
        })
        .exec();

      // 4. Remover jobs pendientes/históricos del usuario en BullMQ
      try {
        const bullJobs = await this.analysisQueue.getJobs([
          'waiting',
          'delayed',
          'completed',
          'failed',
        ]);
        for (const bullJob of bullJobs) {
          if (bullJob?.data?.userId?.toString() === userId.toString()) {
            await bullJob.remove().catch((err) => {
              this.logger.warn(`No se pudo remover job ${bullJob.id} de BullMQ: ${err?.message}`);
            });
          }
        }
      } catch (queueErr: any) {
        this.logger.warn(
          `No se pudieron limpiar jobs en BullMQ para usuario ${userId}: ${queueErr?.message}`,
        );
      }

      // 5. Eliminar el documento del usuario
      const deletedUser = await this.userModel.findByIdAndDelete(userId).exec();
      if (!deletedUser) {
        throw new NotFoundException(`Usuario con ID ${userId} no encontrado`);
      }

      this.logger.log(
        `Cuenta del usuario ${userId} y sus datos asociados eliminados definitivamente.`,
      );
    } catch (error: any) {
      if (error instanceof NotFoundException) {
        throw error;
      }
      this.logger.error(
        `Error al eliminar la cuenta del usuario ${userId}: ${error?.message}`,
        error?.stack,
      );
      throw new InternalServerErrorException('Error al eliminar la cuenta y los datos asociados');
    }
  }
}
