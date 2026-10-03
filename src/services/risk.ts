import { prisma } from "../db/prisma.js";
import { freezeUserMessage, publicIdFromFlagDetail } from "../domain/chargeback.js";

export const FREEZE_FLAG_TYPES = ["CHARGEBACK", "MANUAL"] as const;

/**
 * Soft freeze: an active CHARGEBACK or MANUAL flag. Banned users are blocked
 * earlier by bot middleware. Returns the user-facing sentence, or null.
 */
export async function freezeBlock(userId: string): Promise<string | null> {
  const flag = await prisma.riskFlag.findFirst({
    where: { userId, active: true, type: { in: [...FREEZE_FLAG_TYPES] } },
    orderBy: { createdAt: "desc" },
  });
  if (!flag) return null;
  return freezeUserMessage(publicIdFromFlagDetail(flag.detail));
}
