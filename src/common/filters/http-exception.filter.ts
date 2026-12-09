import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Request, Response } from 'express';

export function sanitizeUrl(url: string): string {
  return url.replace(
    /([?&](?:code|state|token)=)([^&]*)/gi,
    '$1[REDACTED]',
  );
}

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    const status =
      exception instanceof HttpException
        ? exception.getStatus()
        : HttpStatus.INTERNAL_SERVER_ERROR;

    let message = 'Internal server error';
    let errorCode: string | undefined;

    if (exception instanceof HttpException) {
      const exceptionResponse = exception.getResponse();
      if (typeof exceptionResponse === 'string') {
        message = exceptionResponse;
      } else if (exceptionResponse && typeof exceptionResponse === 'object') {
        const respObj = exceptionResponse as Record<string, any>;
        if (typeof respObj.errorCode === 'string') {
          errorCode = respObj.errorCode;
        }
        if (Array.isArray(respObj.message)) {
          message = respObj.message.join('; ');
        } else if (typeof respObj.message === 'string') {
          message = respObj.message;
        } else if (typeof respObj.error === 'string') {
          message = respObj.error;
        }
      }
    }

    const safeUrl = sanitizeUrl(request.url);

    this.logger.error(
      `${request.method} ${safeUrl} → ${status}`,
      exception instanceof Error ? exception.stack : String(exception),
    );

    const payload: Record<string, any> = {
      statusCode: status,
      timestamp: new Date().toISOString(),
      path: safeUrl,
      message,
    };
    if (errorCode) {
      payload.errorCode = errorCode;
    }

    response.status(status).json(payload);
  }
}
