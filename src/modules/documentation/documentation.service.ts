import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  UnauthorizedException,
  Logger,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Documentation, DocumentationDocument } from './schemas/documentation.schema';
import { User, UserDocument } from '../users/schemas/user.schema';

@Injectable()
export class DocumentationService {
  private readonly logger = new Logger(DocumentationService.name);

  constructor(
    @InjectModel(Documentation.name)
    private docModel: Model<DocumentationDocument>,
    @InjectModel(User.name)
    private userModel: Model<UserDocument>,
  ) {}

  /**
   * Guarda un documento en MongoDB asignando obligatoriamente el userId autenticado
   */
  async create(data: Partial<Documentation>): Promise<DocumentationDocument> {
    if (!data.userId) {
      throw new BadRequestException('El campo userId es obligatorio para guardar la documentación');
    }

    const payload = {
      ...data,
      userId: new Types.ObjectId(data.userId.toString()),
      jobId: data.jobId ? new Types.ObjectId(data.jobId.toString()) : undefined,
    };

    if (!payload.jobId) throw new BadRequestException('Falta el trabajo asociado');
    return this.docModel
      .findOneAndUpdate(
        { jobId: payload.jobId, userId: payload.userId },
        { $setOnInsert: payload },
        { upsert: true, returnDocument: 'after', runValidators: true },
      )
      .exec();
  }

  async findByJob(jobId: string, userId: string) {
    return this.docModel
      .findOne({ jobId: new Types.ObjectId(jobId), userId: new Types.ObjectId(userId) })
      .select('_id tokensUsed')
      .exec();
  }

  /**
   * Obtiene una documentación por su ID garantizando la verificación de propiedad
   */
  async findById(id: string, userId: string): Promise<DocumentationDocument> {
    if (!Types.ObjectId.isValid(id)) {
      throw new BadRequestException('Identificador de documentación inválido');
    }

    const doc = await this.docModel.findById(id).exec();
    if (!doc) {
      throw new NotFoundException('Documentación no encontrada');
    }

    // Regla de seguridad: verificar que el documento pertenezca al usuario del token
    if (doc.userId.toString() !== userId.toString()) {
      throw new ForbiddenException('No tienes autorización para acceder a esta documentación');
    }

    return doc;
  }

  /**
   * Obtiene obligatoriamente solo los documentos creados por el usuario autenticado
   */
  async findByUser(userId: string): Promise<DocumentationDocument[]> {
    if (!userId || !Types.ObjectId.isValid(userId)) {
      throw new UnauthorizedException('Identificador de usuario inválido o no autenticado');
    }

    return this.docModel
      .find({ userId: new Types.ObjectId(userId) })
      .sort({ createdAt: -1 })
      .select('-content') // omite el contenido pesado para optimizar la carga del listado
      .exec();
  }

  async delete(id: string, userId: string): Promise<{ success: boolean; message: string }> {
    if (!Types.ObjectId.isValid(id)) {
      throw new BadRequestException('Identificador de documentación inválido');
    }

    // 1. Verificar existencia del documento
    const doc = await this.docModel.findById(id).exec();
    if (!doc) {
      throw new NotFoundException('La documentación solicitada no existe');
    }

    // 2. Regla de seguridad estricta: verificar que userId coincida con el JWT
    if (doc.userId.toString() !== userId.toString()) {
      this.logger.warn(
        `Intento de eliminación no autorizada: Usuario ${userId} intentó borrar documento ${id} perteneciente a ${doc.userId}`,
      );
      throw new ForbiddenException('No tienes permiso para eliminar esta documentación');
    }

    const removed = await this.docModel.findOneAndDelete({ _id: id, userId: doc.userId }).exec();
    if (!removed) throw new NotFoundException('Documento ya eliminado');

    // Solo el ganador del borrado libera la reserva. La próxima admisión
    // reconcilia el contador si el proceso se interrumpe entre escrituras.
    const jobId = String(removed.jobId);
    const result = await this.userModel
      .updateOne(
        { _id: doc.userId, analysisJobs: jobId },
        { $pull: { analysisJobs: jobId }, $inc: { analysisCount: -1 } },
      )
      .exec();
    if (!result.matchedCount) {
      await this.userModel
        .updateOne(
          { _id: doc.userId, analysisJobs: { $exists: false }, analysisCount: { $gt: 0 } },
          { $inc: { analysisCount: -1 } },
        )
        .exec();
    }

    this.logger.log(`Documentación ${id} eliminada físicamente de MongoDB por usuario ${userId}`);

    return {
      success: true,
      message: 'Documentación eliminada permanentemente',
    };
  }
}
