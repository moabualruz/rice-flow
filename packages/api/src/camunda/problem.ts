// Camunda 8.10 problem details, byte for byte. The shape is RFC 9457 with `type: about:blank` and the request path as
// `instance`. Titles follow two families observed on a real 8.10 run (golden fixtures in test/fixtures/camunda-8.10):
// request binding errors carry the HTTP reason phrase (`Bad Request`, `Not Found`, `Method Not Allowed`), while
// validation and engine rejections carry the rejection code (`INVALID_ARGUMENT`, `NOT_FOUND`, `ALREADY_EXISTS`, ...).
import { GatewayError, GrpcCode, type GrpcCodeValue, type RenderedError } from '../errors.js';

export type RejectionCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'ALREADY_EXISTS'
  | 'INVALID_STATE'
  | 'PROCESSING_ERROR'
  | 'EXCEEDED_BATCH_RECORD_SIZE'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'RESOURCE_EXHAUSTED'
  | 'UNAVAILABLE'
  | 'INTERNAL';

const REJECTION_STATUS: Readonly<Record<RejectionCode, [number, GrpcCodeValue]>> = {
  INVALID_ARGUMENT: [400, GrpcCode.INVALID_ARGUMENT],
  NOT_FOUND: [404, GrpcCode.NOT_FOUND],
  ALREADY_EXISTS: [409, GrpcCode.ALREADY_EXISTS],
  INVALID_STATE: [409, GrpcCode.FAILED_PRECONDITION],
  PROCESSING_ERROR: [500, GrpcCode.INTERNAL],
  EXCEEDED_BATCH_RECORD_SIZE: [400, GrpcCode.INVALID_ARGUMENT],
  UNAUTHORIZED: [401, GrpcCode.UNAUTHENTICATED],
  FORBIDDEN: [403, GrpcCode.PERMISSION_DENIED],
  RESOURCE_EXHAUSTED: [429, GrpcCode.RESOURCE_EXHAUSTED],
  UNAVAILABLE: [503, GrpcCode.UNAVAILABLE],
  INTERNAL: [500, GrpcCode.INTERNAL],
};

/** A problem whose title is a rejection code (validation and engine rejections). */
export function rejection(code: RejectionCode, detail: string): GatewayError {
  const [status, grpcCode] = REJECTION_STATUS[code];
  return new GatewayError({ grpcCode, title: code, detail, status });
}

/** A request binding error: title `Bad Request`. */
export const bindingError = (detail: string) => new GatewayError({ grpcCode: GrpcCode.INVALID_ARGUMENT, title: 'Bad Request', detail, status: 400 });

/** An engine command rejection, formatted as `Command 'CREATE' rejected with code 'NOT_FOUND': <reason>`. */
export function commandRejection(command: string, code: RejectionCode, reason: string): GatewayError {
  return rejection(code, `Command '${command}' rejected with code '${code}': ${reason}`);
}

export const invalidArgument = (detail: string) => rejection('INVALID_ARGUMENT', detail);
export const notFoundProblem = (detail: string) => rejection('NOT_FOUND', detail);

/** The key validation message Camunda gives for a non-numeric key in a body or filter. */
export const invalidKey = (field: string, value: unknown) =>
  invalidArgument(`The provided ${field} '${String(value)}' is not a valid key. Expected a numeric value. Did you pass an entity id instead of an entity key?.`);

/** Renders any gateway error in the Camunda shape; router-level errors get the Spring texts Camunda answers with. */
export function renderCamundaProblem(error: GatewayError, instance: string, method: string): RenderedError {
  let title = error.title;
  let detail = error.detail;
  if (error.reason === 'route-not-found') {
    title = 'Not Found';
    detail = `No static resource ${instance.slice(1)}.`;
  } else if (error.reason === 'method-not-allowed') {
    title = 'Method Not Allowed';
    detail = `Method '${method}' is not supported.`;
  }
  return {
    status: error.status,
    contentType: 'application/problem+json',
    body: JSON.stringify({ type: 'about:blank', title, status: error.status, detail, instance }),
    headers: error.headers,
  };
}
