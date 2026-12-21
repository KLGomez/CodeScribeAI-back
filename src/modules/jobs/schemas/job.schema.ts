import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import type { ModelCall } from '../../ai-gateway/ai-gateway.service';
import { Document, Types } from 'mongoose';

export type JobDocument = Job & Document;

export enum JobStatus {
  QUEUED = 'queued',
  PROCESSING = 'processing',
  DONE = 'done',
  ERROR = 'error',
  CANCELLED = 'cancelled',
}

@Schema({ timestamps: true })
export class Job {
  @Prop({ type: Types.ObjectId, ref: 'User', required: true, index: true })
  userId: Types.ObjectId;

  @Prop({ required: true })
  repoUrl: string;

  @Prop()
  activeRepo?: string;

  @Prop()
  admitted?: boolean;

  @Prop({
    type: String,
    required: true,
    default: JobStatus.QUEUED,
    enum: Object.values(JobStatus),
  })
  status: JobStatus;

  @Prop()
  stage?: string;

  @Prop()
  documentationId?: string;

  @Prop()
  errorCode?: string;

  @Prop()
  errorMessage?: string;

  @Prop({ default: 0, min: 0, max: 100 })
  progress: number;

  @Prop()
  tokensUsed?: number;

  @Prop()
  repoKey?: string;

  @Prop()
  commitSha?: string;

  @Prop()
  deadlineAt?: Date;

  @Prop()
  dispatched?: boolean;

  @Prop({ type: [Object], default: undefined })
  calls?: ModelCall[];

  @Prop()
  usagePending?: boolean;

  @Prop()
  refundPending?: boolean;

  @Prop()
  cancellationPending?: boolean;

  @Prop()
  partialUsage?: boolean;

  @Prop()
  durationMs?: number;

  /** TTL index for automatic ephemeral demo job cleanup */
  @Prop({ type: Date, index: { expireAfterSeconds: 0 } })
  expiresAt?: Date;
}

export const JobSchema = SchemaFactory.createForClass(Job);
JobSchema.index(
  { cancellationPending: 1 },
  { partialFilterExpression: { cancellationPending: true } },
);
JobSchema.index({ refundPending: 1 }, { partialFilterExpression: { refundPending: true } });
JobSchema.index({ userId: 1, repoKey: 1, commitSha: 1 });
JobSchema.index({ usagePending: 1 }, { partialFilterExpression: { usagePending: true } });

// B-11: Indice compuesto para busqueda eficiente de jobs por usuario y orden cronologico
JobSchema.index({ userId: 1, createdAt: -1 });
JobSchema.index(
  { userId: 1, activeRepo: 1 },
  {
    unique: true,
    partialFilterExpression: { activeRepo: { $type: 'string' } },
  },
);
JobSchema.index({ status: 1, updatedAt: 1 });
