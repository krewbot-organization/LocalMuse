import { ErrorCodes } from "../protocol/methods.ts";

/** relay.enroll's answer to a key proof that doesn't check out (ErrorCodes.BadProof): most often a wrong clock (S2). */
export const BAD_PROOF_MESSAGE = "Check this device's date and time is set automatically, then try again.";

/** An error that is reported to the client as a JSON-RPC error with this code and message. */
export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
  static notFound(what: string) {
    return new RpcError(ErrorCodes.NotFound, `${what} not found`);
  }
  static forbidden(message: string) {
    return new RpcError(ErrorCodes.Forbidden, message);
  }
  static conflict(message: string) {
    return new RpcError(ErrorCodes.Conflict, message);
  }
  static invalidParams(message: string) {
    return new RpcError(ErrorCodes.InvalidParams, message);
  }
}

/** The HTTP status a client route answers an RpcError with (the file routes over HTTP and the relay alike). */
export function httpStatusOf(err: RpcError): number {
  return err.code === ErrorCodes.NotFound
    ? 404
    : err.code === ErrorCodes.Forbidden
      ? 403
      : err.code >= 400 && err.code < 600
        ? err.code
        : 400;
}
