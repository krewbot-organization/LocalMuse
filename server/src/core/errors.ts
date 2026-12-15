import { ErrorCodes } from "../protocol/methods.ts";

/** relay.enroll's answer to a key proof that doesn't check out (ErrorCodes.BadProof): most often a wrong clock. */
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

/** What the person reads when a call failed because a connection dropped (consumer words, not the socket's). */
export const NETWORK_FAILURE_MESSAGE = "Couldn't connect just now. Try again in a moment.";

/** Keep transport details in diagnostics. Use the same wording for live and stored failures. */
export function displayFailure(message: string, cause: unknown = message): string {
  return isNetworkFailure(cause) ? NETWORK_FAILURE_MESSAGE : message;
}

/** A failure of the network itself (a dropped or refused connection, a timeout), as Bun's fetch and sockets report it. */
export function isNetworkFailure(err: unknown): boolean {
  const code = (err as { code?: unknown } | undefined)?.code;
  if (typeof code === "string" && NETWORK_CODES.has(code)) return true;
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return /\b(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|ConnectionRefused|ConnectionClosed|FailedToOpenSocket)\b|socket connection was closed|fetch failed|Unable to connect/i.test(
    message,
  );
}

const NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ConnectionRefused",
  "ConnectionClosed",
  "FailedToOpenSocket",
]);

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
