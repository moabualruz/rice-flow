// One error type for the gateway and one error shape per surface (plan contract C9): RFC 9457 problem detail for the
// Camunda-compatible `/v2` and for `/rice-flow/v1`, `google.rpc.Status` JSON for the Temporal HTTP `/api/v1` (the shape the
// Temporal frontend's grpc-gateway emits), and a gRPC status on the gRPC port.

/** gRPC status codes (google.rpc.Code). */
export const GrpcCode = {
  OK: 0,
  CANCELLED: 1,
  UNKNOWN: 2,
  INVALID_ARGUMENT: 3,
  DEADLINE_EXCEEDED: 4,
  NOT_FOUND: 5,
  ALREADY_EXISTS: 6,
  PERMISSION_DENIED: 7,
  RESOURCE_EXHAUSTED: 8,
  FAILED_PRECONDITION: 9,
  ABORTED: 10,
  OUT_OF_RANGE: 11,
  UNIMPLEMENTED: 12,
  INTERNAL: 13,
  UNAVAILABLE: 14,
  DATA_LOSS: 15,
  UNAUTHENTICATED: 16,
} as const;

export type GrpcCodeValue = (typeof GrpcCode)[keyof typeof GrpcCode];

/** The HTTP status grpc-gateway assigns to each gRPC code (runtime/errors.go HTTPStatusFromCode). */
export function httpStatusFromGrpc(code: GrpcCodeValue): number {
  switch (code) {
    case GrpcCode.OK:
      return 200;
    case GrpcCode.CANCELLED:
      return 499;
    case GrpcCode.INVALID_ARGUMENT:
    case GrpcCode.FAILED_PRECONDITION:
    case GrpcCode.OUT_OF_RANGE:
      return 400;
    case GrpcCode.DEADLINE_EXCEEDED:
      return 504;
    case GrpcCode.NOT_FOUND:
      return 404;
    case GrpcCode.ALREADY_EXISTS:
    case GrpcCode.ABORTED:
      return 409;
    case GrpcCode.PERMISSION_DENIED:
      return 403;
    case GrpcCode.UNAUTHENTICATED:
      return 401;
    case GrpcCode.RESOURCE_EXHAUSTED:
      return 429;
    case GrpcCode.UNIMPLEMENTED:
      return 501;
    case GrpcCode.UNAVAILABLE:
      return 503;
    default:
      return 500;
  }
}

export interface GatewayErrorInit {
  readonly grpcCode: GrpcCodeValue;
  readonly title: string;
  readonly detail: string;
  /** HTTP status; defaults to the grpc-gateway mapping of grpcCode. */
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  /** A machine reason for errors a surface renders in its own words (`route-not-found`, `method-not-allowed`). */
  readonly reason?: string;
}

export class GatewayError extends Error {
  readonly grpcCode: GrpcCodeValue;
  readonly title: string;
  readonly detail: string;
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly reason: string | undefined;

  constructor(init: GatewayErrorInit) {
    super(init.detail);
    this.name = 'GatewayError';
    this.grpcCode = init.grpcCode;
    this.title = init.title;
    this.detail = init.detail;
    this.status = init.status ?? httpStatusFromGrpc(init.grpcCode);
    this.headers = init.headers ?? {};
    this.reason = init.reason;
  }
}

export const unauthenticated = (detail = 'missing or invalid credentials') =>
  new GatewayError({ grpcCode: GrpcCode.UNAUTHENTICATED, title: 'Unauthorized', detail, headers: { 'www-authenticate': 'Bearer' } });
export const forbidden = (detail: string) => new GatewayError({ grpcCode: GrpcCode.PERMISSION_DENIED, title: 'Forbidden', detail });
export const notFound = (detail: string, reason?: string) => new GatewayError({ grpcCode: GrpcCode.NOT_FOUND, title: 'Not Found', detail, ...(reason ? { reason } : {}) });
export const badRequest = (detail: string) => new GatewayError({ grpcCode: GrpcCode.INVALID_ARGUMENT, title: 'Bad Request', detail });
export const notImplemented = (detail: string) => new GatewayError({ grpcCode: GrpcCode.UNIMPLEMENTED, title: 'Not Implemented', detail });
export const unavailable = (detail: string) => new GatewayError({ grpcCode: GrpcCode.UNAVAILABLE, title: 'Service Unavailable', detail });
export const internal = (detail = 'internal gateway error') => new GatewayError({ grpcCode: GrpcCode.INTERNAL, title: 'Internal Server Error', detail });
export const methodNotAllowed = (detail: string) =>
  new GatewayError({ grpcCode: GrpcCode.UNIMPLEMENTED, title: 'Method Not Allowed', detail, status: 405, reason: 'method-not-allowed' });

export interface RenderedError {
  readonly status: number;
  readonly contentType: string;
  readonly body: string;
  readonly headers: Readonly<Record<string, string>>;
}

/** Renders a gateway error in one surface's shape. A surface may replace the default renderer (the `/v2` surface does). */
export type ErrorRenderer = (error: GatewayError, instance: string, method: string) => RenderedError;

export const renderProblemDetail: ErrorRenderer = (error, instance) => ({
  status: error.status,
  contentType: 'application/problem+json',
  body: JSON.stringify({ type: 'about:blank', title: error.title, status: error.status, detail: error.detail, instance }),
  headers: error.headers,
});

export const renderRpcStatus: ErrorRenderer = (error) => ({
  status: error.status,
  contentType: 'application/json',
  body: JSON.stringify({ code: error.grpcCode, message: error.detail, details: [] }),
  headers: error.headers,
});

export function toGatewayError(error: unknown): GatewayError {
  return error instanceof GatewayError ? error : internal();
}
