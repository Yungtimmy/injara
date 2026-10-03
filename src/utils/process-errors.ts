/**
 * PXXL captures the pino stream. Node's default unhandled-rejection dump
 * often never shows up there, so a crash looks like a silent restart.
 * These handlers log through pino and then exit. An uncaught exception
 * leaves the process in an undefined state, so continuing after the log
 * would risk a half-dead payments process. An unhandled rejection is
 * exited for the same reason: installing the listener suppresses Node's
 * own termination, and swallowing it would hide the failure.
 */

type CrashLogger = {
  error: (obj: Record<string, unknown>, msg: string) => void;
  flush: (cb?: (err?: Error) => void) => void;
};

type ProcessLike = {
  on(event: "unhandledRejection", listener: (reason: unknown) => void): void;
  on(event: "uncaughtException", listener: (err: Error) => void): void;
};

export function flushLogAndExit(
  log: Pick<CrashLogger, "flush">,
  exit: (code: number) => void,
  code: number,
): void {
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    exit(code);
  };
  let flushed = false;
  try {
    log.flush(() => {
      flushed = true;
      finish();
    });
  } catch {
    finish();
    return;
  }
  if (flushed) return;
  const timer = setTimeout(finish, 1_000);
  timer.unref?.();
}

export function installProcessErrorHandlers(
  target: ProcessLike,
  log: CrashLogger,
  exit: (code: number) => void = (code) => {
    process.exit(code);
  },
): void {
  let exiting = false;

  const crash = (message: string, err: unknown) => {
    if (exiting) return;
    exiting = true;
    log.error({ err }, message);
    flushLogAndExit(log, exit, 1);
  };

  target.on("unhandledRejection", (reason) => {
    const err =
      reason instanceof Error
        ? reason
        : new Error(`Unhandled rejection: ${String(reason)}`, { cause: reason });
    crash("Unhandled promise rejection", err);
  });

  target.on("uncaughtException", (err) => {
    crash("Uncaught exception; exiting", err);
  });
}
