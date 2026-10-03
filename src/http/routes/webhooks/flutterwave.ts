import type { FastifyInstance } from "fastify";
import { safeEqual } from "../../../utils/crypto.js";
import { getEnv } from "../../../config/env.js";
import { prisma } from "../../../db/prisma.js";
import { childLogger } from "../../../utils/logger.js";
import { outboxKindForFlwEvent } from "../../../domain/chargeback.js";

const log = childLogger({ route: "flw-webhook" });

export interface FlwWebhook {
  event?: string;
  data?: {
    id?: number | string;
    status?: string;
    amount?: string | number;
    currency?: string;
    tx_ref?: string;
    reference?: string;
    flw_ref?: string;
    due_date?: string;
    stage?: string;
    type?: string;
    comment?: string;
    payment_type?: string;
    created_at?: string;
  };
}

export async function flutterwaveWebhook(app: FastifyInstance): Promise<void> {
  app.post("/webhooks/flutterwave", async (req, reply) => {
    const env = getEnv();
    const verifHash = String(req.headers["verif-hash"] ?? "");

    if (!safeEqual(verifHash, env.FLW_SECRET_HASH)) {
      return reply.code(401).send();
    }

    const payload = req.body as FlwWebhook;

    if (!payload?.data) {
      return reply.code(200).send({ ok: true });
    }

    const data = payload.data;
    const fingerprint = `flutterwave:${data.id}:${payload.event}:${data.status}`;

    try {
      await prisma.$transaction(async (tx: any) => {
        const existing = await tx.webhookEvent.findUnique({
          where: { fingerprint },
        });

        if (existing) {
          if (existing.processedAt) return;

          await tx.$executeRaw`
            SELECT id FROM webhook_events
            WHERE fingerprint = ${fingerprint}
            FOR UPDATE
          `;

          const row = await tx.webhookEvent.findUniqueOrThrow({
            where: { fingerprint },
          });

          if (row.processedAt) return;

          await ensureOutbox(tx, row.id, payload);
          return;
        }

        const kind = outboxKind(payload);

        const row = await tx.webhookEvent.create({
          data: {
            fingerprint,
            provider: "flutterwave",
            event: payload.event ?? "unknown",
            payload: payload as any,
            signatureValid: true,
            flwId: String(data.id ?? ""),
            txRef: data.tx_ref ?? data.reference ?? null,
            status: data.status ?? null,
          },
        });

        await enqueueOutbox(tx, row.id, kind);
      });
    } catch (err) {
      if ((err as any)?.code === "P2002") {
        log.info({ fingerprint }, "Webhook duplicate (P2002)");
      } else {
        log.error({ err, fingerprint }, "Webhook processing error");
      }
    }

    return reply.code(200).send({ ok: true });
  });
}

export function outboxKind(payload: FlwWebhook): string {
  return outboxKindForFlwEvent(payload.event, payload.data?.status);
}

async function ensureOutbox(
  tx: any,
  webhookEventId: string,
  payload: FlwWebhook,
): Promise<void> {
  const kind = outboxKind(payload);
  // Outbox ids are cuids and never equal the webhook id, so an upsert on
  // `id` used to insert a fresh job on every redelivery. Look up by the
  // webhook id instead. The webhook row is already locked by the caller.
  const existing = await tx.outboxJob.findFirst({
    where: { webhookEventId },
    select: { id: true },
  });
  if (existing) return;
  await tx.outboxJob.create({
    data: {
      kind,
      payload: { webhookEventId },
      webhookEventId,
    },
  });
}

async function enqueueOutbox(
  tx: any,
  webhookEventId: string,
  kind: string,
): Promise<void> {
  await tx.outboxJob.create({
    data: {
      kind,
      payload: { webhookEventId },
      webhookEventId,
    },
  });
}
