import { Injectable } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { isAxiosError } from 'axios';
import { firstValueFrom } from 'rxjs';

export interface AnalyzeRequest {
  repoUrl: string;
  githubToken: string;
  userId: string;
  jobId: string;
}

export interface AnalyzeResponse {
  markdown: string;
  tokensUsed: number;
  durationMs: number;
  sections: string[];
  filesAnalyzed?: number;
  filesTotal?: number;
  truncated?: boolean;
}

// Only expose known codes and local messages. Upstream errors may contain credentials.
const messages = {
  REPO_NOT_FOUND: 'El repositorio no existe o no tenés permisos para acceder.',
  REPO_EMPTY: 'El repositorio no contiene código fuente válido para analizar.',
  INVALID_REQUEST: 'La solicitud de análisis no es válida.',
  GITHUB_RATE_LIMIT:
    'GitHub limitó las consultas. Volvé a intentarlo más tarde.',
  AI_BUSY: 'El motor está ocupado. Volvé a intentarlo en unos instantes.',
  AI_TIMEOUT: 'El tiempo de espera para generar la documentación ha expirado.',
  AI_UNAVAILABLE: 'El servicio de análisis no está disponible temporalmente.',
};

export class AnalysisError extends Error {
  constructor(
    readonly code: keyof typeof messages,
    readonly retryable: boolean,
  ) {
    super(messages[code]);
  }
}

function mapFailure(error: unknown): AnalysisError {
  if (!isAxiosError<{ detail?: { code?: string } }>(error)) {
    return new AnalysisError('AI_UNAVAILABLE', true);
  }
  const status = error.response?.status;
  const code = error.response?.data?.detail?.code;
  if (status === 404 && code === 'REPO_NOT_FOUND')
    return new AnalysisError(code, false);
  if (status === 422 && code === 'REPO_EMPTY')
    return new AnalysisError(code, false);
  if (status === 400 || status === 422)
    return new AnalysisError('INVALID_REQUEST', false);
  if (status === 429 && code === 'GITHUB_RATE_LIMIT')
    return new AnalysisError(code, false);
  if (status === 503 && code === 'AI_BUSY')
    return new AnalysisError(code, true);
  if (
    status === 504 ||
    status === 408 ||
    error.code === 'ECONNABORTED' ||
    error.code === 'ETIMEDOUT'
  ) {
    return new AnalysisError('AI_TIMEOUT', true);
  }
  return new AnalysisError(
    'AI_UNAVAILABLE',
    !status || status >= 500 || status === 429,
  );
}

@Injectable()
export class AiGatewayService {
  constructor(
    private httpService: HttpService,
    private configService: ConfigService,
  ) {}

  async analyze(request: AnalyzeRequest): Promise<AnalyzeResponse> {
    const url = this.configService.get<string>('aiService.url');
    const secret = this.configService.get<string>('aiService.secret');

    // BullMQ owns the retry budget. One HTTP call per queue attempt.
    try {
      const { data } = await firstValueFrom(
        this.httpService.post<AnalyzeResponse>(`${url}/analyze`, request, {
          headers: { 'X-Internal-Secret': secret },
          timeout: 360_000,
        }),
      );
      return data;
    } catch (error) {
      throw mapFailure(error);
    }
  }
}
