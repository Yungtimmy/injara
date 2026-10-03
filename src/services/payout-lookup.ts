import type { FlwTransfer, TransferLookup } from "./flutterwave.js";

export interface FoundTransfer {
  reference: string;
  transfer: FlwTransfer;
}

export type LookupDecision =
  | { action: "unknown"; reference: string; reason: string }
  | { action: "double"; found: FoundTransfer[] }
  | { action: "existing"; found: FoundTransfer }
  | { action: "send" };

/**
 * Turn strict lookups of every reference this payout has ever used into a
 * send / stop decision. A failed lookup is unknown, never "nothing found".
 * More than one transfer means stop: the customer may already have been paid twice.
 */
export function interpretTransferLookups(
  lookups: Array<{ reference: string; lookup: TransferLookup }>,
): LookupDecision {
  const found: FoundTransfer[] = [];
  for (const item of lookups) {
    if (item.lookup.result === "error") {
      return { action: "unknown", reference: item.reference, reason: item.lookup.reason };
    }
    if (item.lookup.result === "found") {
      for (const transfer of item.lookup.transfers) {
        found.push({ reference: item.reference, transfer });
      }
    }
  }
  if (found.length > 1) return { action: "double", found };
  if (found.length === 1) return { action: "existing", found: found[0]! };
  return { action: "send" };
}

export function transferTerminalStatus(
  status: string | undefined,
): "successful" | "failed" | "pending" {
  const normalized = status?.toLowerCase();
  if (normalized === "successful") return "successful";
  if (normalized === "failed" || normalized === "reversed") return "failed";
  return "pending";
}
