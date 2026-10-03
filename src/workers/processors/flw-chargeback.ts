import { processFlwChargeback as apply } from "../../services/chargebacks.js";

export async function processFlwChargeback(job: {
  webhookEventId?: string | null;
  payload?: {
    source?: string;
    chargeback?: { id?: number | string; flw_ref?: string };
    webhookEventId?: string;
  };
}): Promise<void> {
  await apply(job);
}
