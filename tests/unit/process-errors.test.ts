import { describe, expect, it, vi } from "vitest";
import { installProcessErrorHandlers } from "../../src/utils/process-errors.js";

type Handlers = {
  unhandledRejection?: (reason: unknown) => void;
  uncaughtException?: (err: Error) => void;
};

function harness() {
  const handlers: Handlers = {};
  const target = {
    on(event: "unhandledRejection" | "uncaughtException", listener: (...args: never[]) => void) {
      handlers[event] = listener as Handlers[typeof event];
    },
  };
  const log = {
    error: vi.fn(),
    flush: vi.fn((cb?: () => void) => cb?.()),
  };
  const exit = vi.fn();
  installProcessErrorHandlers(target, log, exit);
  return { handlers, log, exit };
}

describe("installProcessErrorHandlers", () => {
  it("logs an uncaught exception with its stack and then exits", () => {
    const { handlers, log, exit } = harness();
    const err = new Error("boom");

    handlers.uncaughtException?.(err);

    expect(log.error).toHaveBeenCalledWith(
      { err },
      "Uncaught exception; exiting",
    );
    expect(err.stack).toEqual(expect.any(String));
    expect(log.flush).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("logs an unhandled rejection and exits so the failure is not swallowed", () => {
    const { handlers, log, exit } = harness();
    const err = new Error("rejected");

    handlers.unhandledRejection?.(err);

    expect(log.error).toHaveBeenCalledWith(
      { err },
      "Unhandled promise rejection",
    );
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("still logs a non-Error rejection reason", () => {
    const { handlers, log, exit } = harness();

    handlers.unhandledRejection?.("socket hang up");

    expect(log.error).toHaveBeenCalledWith(
      { err: expect.objectContaining({ message: "Unhandled rejection: socket hang up" }) },
      "Unhandled promise rejection",
    );
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it("exits only once if both handlers fire", () => {
    const { handlers, exit } = harness();

    handlers.unhandledRejection?.(new Error("rejected"));
    handlers.uncaughtException?.(new Error("uncaught"));

    expect(exit).toHaveBeenCalledTimes(1);
  });
});
