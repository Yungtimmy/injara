import pino from "pino";

const level = process.env.LOG_LEVEL ?? (process.env.NODE_ENV === "production" ? "info" : "debug");

export const logger = pino({
  level,
  transport:
    process.env.NODE_ENV !== "production"
      ? { target: "pino-pretty", options: { colorize: true } }
      : undefined,
  redact: {
    paths: [
      "password",
      "secret",
      "key",
      "token",
      "authorization",
      "treasury_private_key",
      "pii_encryption_key",
      "pii_blind_index_key",
      "FLW_PROXY_URL",
      "FIXIE_URL",
      "*.FLW_PROXY_URL",
      "*.FIXIE_URL",
    ],
    censor: "[REDACTED]",
  },
});

export function childLogger(bindings: Record<string, unknown>): pino.Logger {
  return logger.child(bindings);
}
