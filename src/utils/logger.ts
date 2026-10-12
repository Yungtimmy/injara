import pino from "pino";

// Pretty logs need pino-pretty, which is a devDependency and is not in the
// production image. Anything other than an explicit development env (including
// an unset NODE_ENV on a PaaS) stays on JSON logs.
const pretty = process.env.NODE_ENV === "development";
const level = process.env.LOG_LEVEL ?? (pretty ? "debug" : "info");

export const logger = pino({
  level,
  transport: pretty ? { target: "pino-pretty", options: { colorize: true } } : undefined,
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
