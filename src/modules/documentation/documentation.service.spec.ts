import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Types } from 'mongoose';
import { DocumentationService } from './documentation.service';

describe('DocumentationService (ACT-09)', () => {
  let service: DocumentationService;
  const userId = new Types.ObjectId();
  const docId = new Types.ObjectId();

  const mockDocModel = {
    findById: vi.fn(),
    findByIdAndDelete: vi.fn(),
  };
  const mockUserModel = {
    updateOne: vi.fn().mockReturnValue({ exec: vi.fn().mockResolvedValue({ modifiedCount: 1 }) }),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    service = new DocumentationService(
      mockDocModel as any,
      mockUserModel as any,
    );
  });

  it('al eliminar un documento debe decrementar analysisCount de forma segura (analysisCount > 0)', async () => {
    mockDocModel.findById.mockReturnValue({
      exec: vi.fn().mockResolvedValue({
        _id: docId,
        userId,
      }),
    });
    mockDocModel.findByIdAndDelete.mockReturnValue({
      exec: vi.fn().mockResolvedValue({ _id: docId }),
    });

    const result = await service.delete(docId.toString(), userId.toString());

    expect(result.success).toBe(true);
    expect(mockUserModel.updateOne).toHaveBeenCalledWith(
      { _id: userId, analysisCount: { $gt: 0 } },
      { $inc: { analysisCount: -1 } },
    );
  });
});
