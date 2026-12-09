import { Injectable, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { firstValueFrom } from 'rxjs';

export interface AnalyzeRequest {
  repoUrl: string;
  githubToken: string;
  userId: string;
  jobId: string;
  requestId?: string;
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

@Injectable()
export class AiGatewayService {
  private readonly logger = new Logger(AiGatewayService.name);
  private readonly MAX_RETRIES = 2;

  constructor(
    private httpService: HttpService,
    private configService: ConfigService,
  ) {}

  private defaultErrorCode(status?: number, isTimeout?: boolean): string {
    if (isTimeout) return 'AI_TIMEOUT';
    if (status === 404) return 'REPO_NOT_FOUND';
    if (status === 422) return 'REPO_EMPTY';
    if (status === 429) return 'GITHUB_RATE_LIMIT';
    if (status === 503) return 'SERVICE_PAUSED';
    return 'AI_UNAVAILABLE';
  }

  private buildHttpException(error: any): HttpException {
    const status: number | undefined = error?.response?.status;
    const detail = error?.response?.data?.detail;
    const isTimeout =
      error?.code === 'ECONNABORTED' ||
      error?.message?.toLowerCase?.().includes('timeout');

    if (detail && typeof detail === 'object') {
      return new HttpException(
        {
          errorCode:
            detail.code ||
            detail.errorCode ||
            this.defaultErrorCode(status, isTimeout),
          message:
            detail.message ||
            error?.message ||
            'Error en el servicio de análisis',
        },
        status || HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

    if (typeof detail === 'string') {
      return new HttpException(
        {
          errorCode: this.defaultErrorCode(status, isTimeout),
          message: detail,
        },
        status || HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

    return new HttpException(
      {
        errorCode: this.defaultErrorCode(status, isTimeout),
        message: isTimeout
          ? 'El tiempo de espera para generar la documentación ha expirado.'
          : `AI Service unavailable after ${this.MAX_RETRIES} attempts`,
      },
      status ||
        (isTimeout
          ? HttpStatus.GATEWAY_TIMEOUT
          : HttpStatus.SERVICE_UNAVAILABLE),
    );
  }

  async analyze(request: AnalyzeRequest): Promise<AnalyzeResponse> {
    const url = this.configService.get<string>('aiService.url');
    const secret = this.configService.get<string>('aiService.secret');
    const { requestId, ...payload } = request;

    const headers: Record<string, string> = {
      'X-Internal-Secret': secret,
    };
    if (requestId) {
      headers['X-Request-Id'] = requestId;
    }

    for (let attempt = 1; attempt <= this.MAX_RETRIES; attempt++) {
      try {
        this.logger.log(
          `[attempt ${attempt}] Calling AI Service for job ${request.jobId}`,
        );
        const { data } = await firstValueFrom(
          this.httpService.post<AnalyzeResponse>(`${url}/analyze`, payload, {
            headers,
            timeout: 360_000, // 6 min — generous for large repos
          }),
        );
        return data;
      } catch (error: any) {
        const status: number | undefined = error?.response?.status;
        const detailCode: string | undefined = error?.response?.data?.detail?.code;
        const isClientError =
          typeof status === 'number' && status >= 400 && status < 500;
        const isExplicitPaused = detailCode === 'SERVICE_PAUSED';

        this.logger.warn(
          `Attempt ${attempt} failed (${status ?? error?.code ?? 'network'}): ${error?.message ?? 'unknown'}`,
        );

        if (isClientError || isExplicitPaused || attempt === this.MAX_RETRIES) {
          throw this.buildHttpException(error);
        }

        // Exponential backoff: 2s
        await new Promise((r) => setTimeout(r, 2 ** attempt * 1000));
      }
    }

    throw new HttpException(
      {
        errorCode: 'AI_UNAVAILABLE',
        message: `AI Service unavailable after ${this.MAX_RETRIES} attempts`,
      },
      HttpStatus.SERVICE_UNAVAILABLE,
    );
  }
}
