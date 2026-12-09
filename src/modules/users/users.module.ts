import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { BullModule } from '@nestjs/bullmq';
import { UsersService } from './users.service';
import { UsersController } from './users.controller';
import { User, UserSchema } from './schemas/user.schema';
import {
  Documentation,
  DocumentationSchema,
} from '../documentation/schemas/documentation.schema';
import { Job, JobSchema } from '../jobs/schemas/job.schema';
import {
  Repository,
  RepositorySchema,
} from '../repository/schemas/repository.schema';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: User.name, schema: UserSchema },
      { name: Documentation.name, schema: DocumentationSchema },
      { name: Job.name, schema: JobSchema },
      { name: Repository.name, schema: RepositorySchema },
    ]),
    BullModule.registerQueue({ name: 'analysis' }),
  ],
  providers: [UsersService],
  controllers: [UsersController],
  exports: [UsersService],
})
export class UsersModule {}

