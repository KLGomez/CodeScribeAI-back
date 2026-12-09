import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { DocumentationService } from './documentation.service';
import { DocumentationController } from './documentation.controller';
import {
  Documentation,
  DocumentationSchema,
} from './schemas/documentation.schema';
import { User, UserSchema } from '../users/schemas/user.schema';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Documentation.name, schema: DocumentationSchema },
      { name: User.name, schema: UserSchema },
    ]),
  ],
  providers: [DocumentationService],
  controllers: [DocumentationController],
  exports: [DocumentationService],
})
export class DocumentationModule {}
