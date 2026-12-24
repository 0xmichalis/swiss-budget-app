import type { Request, Response, NextFunction } from 'express';
import type { ApiResponse } from '../types/index.js';
import multer from 'multer';
import { logger } from '../utils/logger.js';
import { redactText } from '../utils/safe-error.js';

export class AppError extends Error {
  constructor(
    public code: string,
    message: string,
    public statusCode: number = 400,
    public details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

/** Bad uploads and unreadable request bodies are the client's error, not a 500. */
function toAppError(err: Error): Error {
  if (err instanceof multer.MulterError) {
    return new AppError('UPLOAD_ERROR', err.message, err.code === 'LIMIT_FILE_SIZE' ? 413 : 400);
  }
  // body-parser errors carry a type and a 4xx status
  const { status, type } = err as Error & { status?: number; type?: string };
  if (type && status && status >= 400 && status < 500) {
    return new AppError('INVALID_BODY', status === 413 ? 'Request body is too large' : 'Could not read the request body', status);
  }
  return err;
}

export function errorHandler(
  err: Error,
  _req: Request,
  res: Response,
  _next: NextFunction,
): void {
  err = toAppError(err);
  // Some messages quote an upstream service, which may repeat the key it was sent.
  const message = redactText(err.message);
  if (err instanceof AppError && err.statusCode < 500) logger.warn({ code: err.code }, message);
  else logger.error({ err }, 'Unhandled error');

  if (err instanceof AppError) {
    const response: ApiResponse = {
      success: false,
      error: {
        code: err.code,
        message,
        details: err.details,
      },
    };
    res.status(err.statusCode).json(response);
    return;
  }

  const response: ApiResponse = {
    success: false,
    error: {
      code: 'INTERNAL_ERROR',
      message: 'An unexpected error occurred',
    },
  };
  res.status(500).json(response);
}
