export type ErrorCode =
  | "INVALID_ARGUMENT"
  | "ACCESS_DENIED"
  | "NOT_FOUND"
  | "ALREADY_EXISTS"
  | "LIMIT_EXCEEDED"
  | "UNSUPPORTED"
  | "FFMPEG_FAILED"
  | "TIMEOUT"
  | "CANCELLED"
  | "QUEUE_FULL"
  | "SHUTTING_DOWN";

/** An expected failure whose message is safe and useful to show to the caller. */
export class MediaError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = "MediaError";
    this.code = code;
  }
}

export function isErrno(error: unknown, ...codes: string[]): boolean {
  return error instanceof Error && "code" in error && codes.includes(String(error.code));
}
