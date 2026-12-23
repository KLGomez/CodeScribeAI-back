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
  remainingMs?: number;
}

export interface ModelCall {
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  completed: boolean;
}

export interface AnalyzeResponse {
  calls?: ModelCall[];
  commitSha?: string;
  markdown: string;
  tokensUsed: number;
  durationMs: number;
  sections: string[];
  filesAnalyzed?: number;
  filesTotal?: number;
  truncated?: boolean;
}

const REPO_NOT_FOUND_MESSAGE =
  'Repositorio no encontrado o privado: CodeScribe AI analiza únicamente repositorios públicos de GitHub.';
const LEGACY_REPO_NOT_FOUND_MESSAGE =
  'El repositorio solicitado no existe o no tienes permisos para acceder a él.';

@Injectable()
export class AiGatewayService {
  private readonly logger = new Logger(AiGatewayService.name);

  constructor(
    private httpService: HttpService,
    private configService: ConfigService,
  ) {}

  private defaultErrorCode(status?: number, isTimeout?: boolean): string {
    if (isTimeout) return 'AI_TIMEOUT';
    if (status === 404) return 'REPO_NOT_FOUND';
    if (status === 422) return 'REPO_EMPTY';
    if (status === 429) return 'GITHUB_RATE_LIMIT';
    return 'AI_UNAVAILABLE';
  }

  private buildHttpException(error: any): HttpException {
    const status: number | undefined = error?.response?.status;
    const detail = error?.response?.data?.detail;
    const isTimeout =
      error?.code === 'ECONNABORTED' || error?.message?.toLowerCase?.().includes('timeout');

    if (detail && typeof detail === 'object') {
      const errorCode = detail.code || detail.errorCode || this.defaultErrorCode(status, isTimeout);
      const rawMessage = detail.message || error?.message;
      const shouldNormalize404 =
        (status === 404 || errorCode === 'REPO_NOT_FOUND') &&
        (!rawMessage || rawMessage === LEGACY_REPO_NOT_FOUND_MESSAGE);
      return new HttpException(
        {
          errorCode,
          ...(Array.isArray(detail.calls) ? { calls: detail.calls } : {}),
          message: shouldNormalize404
            ? REPO_NOT_FOUND_MESSAGE
            : rawMessage || 'Error en el servicio de análisis',
        },
        status || HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

    if (typeof detail === 'string') {
      return new HttpException(
        {
          errorCode: this.defaultErrorCode(status, isTimeout),
          message:
            status === 404 && (!detail.trim() || detail === LEGACY_REPO_NOT_FOUND_MESSAGE)
              ? REPO_NOT_FOUND_MESSAGE
              : detail,
        },
        status || HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

    return new HttpException(
      {
        errorCode: this.defaultErrorCode(status, isTimeout),
        message:
          status === 404
            ? REPO_NOT_FOUND_MESSAGE
            : isTimeout
              ? 'El tiempo de espera para generar la documentación ha expirado.'
              : 'El motor de análisis no está disponible.',
      },
      status || (isTimeout ? HttpStatus.GATEWAY_TIMEOUT : HttpStatus.SERVICE_UNAVAILABLE),
    );
  }

  // GET sin credenciales. Nunca repetir el POST por un fallo de transporte.
  async waitUntilReady(deadline: number): Promise<void> {
    const url = this.configService.get<string>('aiService.url');
    const until = Math.min(deadline - 1000, Date.now() + 90_000);
    while (Date.now() < until) {
      const timeout = Math.min(15_000, until - Date.now());
      if (timeout <= 0) break;
      try {
        const { data, status } = await firstValueFrom(
          this.httpService.get(`${url}/ready`, {
            timeout,
            signal: AbortSignal.timeout(timeout),
            maxRedirects: 0,
            validateStatus: () => true,
          }),
        );
        if (
          status === 200 &&
          data?.status === 'ready' &&
          data.service === 'documentador-ai-service'
        )
          return;
        if (status === 503 && data?.detail?.reason === 'SERVICE_PAUSED') {
          throw new HttpException(
            {
              errorCode: 'SERVICE_PAUSED',
              message: 'Los análisis están pausados temporalmente. No se consumió tu cupo.',
            },
            503,
          );
        }
        if (
          data?.detail?.reason === 'GEMINI_NOT_CONFIGURED' ||
          (status >= 400 && status < 500 && status !== 408 && status !== 429)
        )
          break;
      } catch (error) {
        if (error instanceof HttpException) throw error;
        // Durante el arranque Render puede cerrar la conexión.
      }
      const delay = Math.min(3000, until - Date.now());
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    }
    throw new HttpException(
      {
        errorCode: 'AI_NOT_READY',
        message:
          'El motor no terminó de iniciar. No se consumió tu cupo. Intenta de nuevo más tarde.',
      },
      503,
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

    try {
      const { data } = await firstValueFrom(
        this.httpService.post<AnalyzeResponse>(`${url}/analyze`, payload, {
          headers,
          timeout: request.remainingMs ? request.remainingMs + 1000 : 360_000,
        }),
      );
      return data;
    } catch (error) {
      throw this.buildHttpException(error);
    }
  }

  async publicRevision(repoUrl: string): Promise<string | null> {
    try {
      const { data } = await firstValueFrom(
        this.httpService.post<{ commitSha?: string }>(
          `${this.configService.get<string>('aiService.url')}/revision`,
          { repoUrl },
          {
            headers: { 'X-Internal-Secret': this.configService.get<string>('aiService.secret') },
            timeout: 6000,
          },
        ),
      );
      return data.commitSha && /^[a-f0-9]{40}$/.test(data.commitSha) ? data.commitSha : null;
    } catch {
      this.logger.warn('No se pudo confirmar la revisión pública. Se omite la reutilización.');
      return null;
    }
  }
}
