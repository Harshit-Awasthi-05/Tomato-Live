import type { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';

export const ERROR_CODES = {
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  INVALID_JSON: 'INVALID_JSON',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  UNAUTHORIZED: 'UNAUTHORIZED',
  FORBIDDEN: 'FORBIDDEN',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  ILLEGAL_TRANSITION: 'ILLEGAL_TRANSITION',
  OFFER_EXPIRED: 'OFFER_EXPIRED',
  CAPACITY_FULL: 'CAPACITY_FULL',
  ORDER_UNAVAILABLE: 'ORDER_UNAVAILABLE',
  IDEMPOTENCY_KEY_REUSED: 'IDEMPOTENCY_KEY_REUSED',
  UNPROCESSABLE_ENTITY: 'UNPROCESSABLE_ENTITY',
  RATE_LIMITED: 'RATE_LIMITED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

export interface ErrorEnvelope {
  error: {
    code: ErrorCode;
    message: string;
    details: Record<string, unknown>;
  };
}

export class AppError extends Error {
  readonly statusCode: number;
  readonly code: ErrorCode;
  readonly details: Record<string, unknown>;

  constructor(
    statusCode: number,
    code: ErrorCode,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function formatErrorResponse(
  code: ErrorCode,
  message: string,
  details: Record<string, unknown> = {},
): ErrorEnvelope {
  return {
    error: {
      code,
      message,
      details,
    },
  };
}

export function notFoundHandler(_req: Request, res: Response): void {
  res
    .status(404)
    .json(
      formatErrorResponse(ERROR_CODES.NOT_FOUND, 'Route not found', {}),
    );
}

function isBodyParserError(
  err: unknown,
): err is Error & { status?: number; type?: string } {
  return err instanceof Error && 'type' in err;
}

export function errorHandler(
  err: unknown,
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  // Delegate to Express default handler if an SSE or streamed response already started.
  if (res.headersSent) {
    next(err);
    return;
  }

  if (err instanceof AppError) {
    res
      .status(err.statusCode)
      .json(formatErrorResponse(err.code, err.message, err.details));
    return;
  }

  if (err instanceof ZodError) {
    // Expose only path and message so invalid input values (e.g. passwords) are never echoed.
    const issues = err.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
    }));
    res
      .status(400)
      .json(
        formatErrorResponse(
          ERROR_CODES.VALIDATION_ERROR,
          'Invalid request',
          { issues },
        ),
      );
    return;
  }

  if (isBodyParserError(err)) {
    if (err.type === 'entity.too.large' || err.status === 413) {
      res
        .status(413)
        .json(
          formatErrorResponse(
            ERROR_CODES.PAYLOAD_TOO_LARGE,
            'Request body too large',
            {},
          ),
        );
      return;
    }

    if (
      err.type === 'entity.parse.failed' ||
      err.type === 'charset.unsupported' ||
      err.status === 400
    ) {
      res
        .status(400)
        .json(
          formatErrorResponse(
            ERROR_CODES.INVALID_JSON,
            'Invalid JSON body',
            {},
          ),
        );
      return;
    }
  }

  // Log only route and error message; never log request bodies, headers, or tokens.
  const message = err instanceof Error ? err.message : 'Unknown error';
  console.error(`Unhandled error on ${req.method} ${req.path}:`, message);

  res
    .status(500)
    .json(
      formatErrorResponse(
        ERROR_CODES.INTERNAL_ERROR,
        'Internal server error',
        {},
      ),
    );
}
