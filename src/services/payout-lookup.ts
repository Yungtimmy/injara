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

/** True only when Flutterwave's row names this exact reference. */
export function transferMatchesReference(
  transfer: { reference?: string | null },
  reference: string,
): boolean {
  return typeof transfer.reference === "string" && transfer.reference.length > 0 && transfer.reference === reference;
}

/**
 * Turn strict lookups of every reference this payout has ever used into a
 * send / stop decision. A failed lookup is unknown, never "nothing found".
 * A returned transfer counts only when its own reference is one we asked
 * about for this payout. More than one such transfer means stop.
 */
export function interpretTransferLookups(
  lookups: Array<{ reference: string; lookup: TransferLookup }>,
  ownedReferences?: readonly string[],
): LookupDecision {
  const owned = new Set(ownedReferences ?? lookups.map((item) => item.reference));
  const found: FoundTransfer[] = [];
  for (const item of lookups) {
    if (item.lookup.result === "error") {
      return { action: "unknown", reference: item.reference, reason: item.lookup.reason };
    }
    if (item.lookup.result === "found") {
      for (const transfer of item.lookup.transfers) {
        if (!transferMatchesReference(transfer, item.reference)) continue;
        if (!owned.has(transfer.reference)) continue;
        found.push({ reference: transfer.reference, transfer });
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
