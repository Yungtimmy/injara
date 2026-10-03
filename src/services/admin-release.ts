import { prisma } from "../db/prisma.js";
import { postTx } from "./ledger.js";
import { OrderError } from "./orders.js";
import { injBaseToHuman, koboToNgnString } from "../domain/money.js";
import { lookupTransfersStrict } from "./flutterwave.js";
import {
  referencesEverSent,
  releaseRequiresForce,
  sellPayoutReleaseWarning,
} from "./payout-retry-rules.js";
import { childLogger } from "../utils/logger.js";
import type { Order, OrderStatus } from "@prisma/client";

const log = childLogger({ service: "admin-release" });

/**
 * Admin escape hatch for reservations stuck past their window.
 *
 * A live order's reservation is normally released by cancel/expiry/send/payout
 * paths. When those paths fail (sweeper crash, FLW outage, missed unreserve)
 * the reservation stays on the treasury counter and inventory silently
 * shrinks. `planRelease` vets the order and computes exactly what it holds;
 * `executeRelease` atomically flips the order to a terminal status and moves
 * the reservation back to available in the same DB transaction.
 *
 * This repairs the operational reservation counters. It does NOT undo money
 * that actually moved: the ledger postings keep the books consistent, and a
 * genuinely paid BUY should go through the EXPIRED → MANUAL_REVIEW → REFUNDED
 * flow instead of being released blindly (the plan output warns about it).
 */

export interface ReleasePlan {
  order: Order;
  /** INJ base units to move back to available (0n = none). */
  injBase: bigint;
  /** NGN kobo to move back to available (0n = none). */
  ngnKobo: bigint;
  /** Human-readable description of the reservation held. */
  heldHuman: string;
  /** Target status the order will be moved to. */
  targetStatus: "CANCELLED" | "EXPIRED";
  warnings: string[];
  /**
   * True when releasing would cancel a sell whose INJ is already in and whose
   * NGN payout is still owed. Plain `/release confirm` must be refused;
   * `/release confirm force` is the only way through, and even that is refused
   * when Flutterwave already has a transfer.
   */
  requiresForce: boolean;
}

/** Statuses per side that still hold a treasury reservation. */
export const BUY_RESERVED = new Set<OrderStatus>([
  "AWAITING_PAYMENT",
  "PAYMENT_RECEIVED",
  "PAYMENT_CONFIRMED",
  "TREASURY_SENDING",
  "SEND_FAILED",
  "MANUAL_REVIEW",
]);
export const SELL_RESERVED = new Set<OrderStatus>([
  "QUOTED",
  "AWAITING_DEPOSIT",
  "DEPOSIT_DETECTED",
  "DEPOSIT_CONFIRMED",
  "PAYOUT_PENDING",
  "PAYOUT_PROCESSING",
  "PAYOUT_FAILED",
  "DEPOSIT_MISMATCH",
  "MANUAL_REVIEW",
]);

/** Sell-time NGN reservation: payout + FLW fee = gross - platform fee. */
export function sellReservationKobo(order: {
  ngnAmountKobo: bigint | string;
  feeKobo: bigint | string;
}): bigint {
  return BigInt(order.ngnAmountKobo) - BigInt(order.feeKobo);
}

/**
 * Vet an order for release: computes what it actually holds, refuses anything
 * that must not be blindly released, and attaches warnings for the admin.
 */
export async function planRelease(publicId: string): Promise<ReleasePlan> {
  const order = await prisma.order.findUnique({ where: { publicId } });
  if (!order) {
    throw new OrderError("Order not found", "NOT_FOUND");
  }

  const terminal = ["CANCELLED", "EXPIRED", "COMPLETED", "REFUNDED"];
  if (terminal.includes(order.status)) {
    throw new OrderError(
      `Order is already terminal (${order.status}); nothing is reserved.`,
      "INVALID_STATUS",
    );
  }

  const injBase =
    order.orderType === "BUY" && BUY_RESERVED.has(order.status)
      ? BigInt(order.injAmountBase)
      : 0n;
  const ngnKobo =
    order.orderType === "SELL" && SELL_RESERVED.has(order.status)
      ? sellReservationKobo(order)
      : 0n;

  if (injBase === 0n && ngnKobo === 0n) {
    throw new OrderError(
      `${order.orderType} ${order.status} holds no treasury reservation — run the normal cancel/expire flow instead.`,
      "NOTHING_RESERVED",
    );
  }

  const warnings: string[] = [];
  const requiresForce = releaseRequiresForce(order.orderType, order.status);

  // A captured payment means real NGN entered the FLW wallet. Releasing the
  // INJ reservation here is correct only if the operator refunds the payment
  // (EXPIRED → MANUAL_REVIEW → REFUNDED) — flag it loudly.
  if (order.orderType === "BUY" && ["PAYMENT_CONFIRMED", "TREASURY_SENDING", "SEND_FAILED", "MANUAL_REVIEW"].includes(order.status)) {
    warnings.push(
      "Payment was already captured for this order. Release only if the customer is being refunded via the EXPIRED → MANUAL_REVIEW → REFUNDED flow.",
    );
  }

  // Payout in flight: releasing cancels the order and the customer loses the
  // INJ they already sent. Refuse outright when Flutterwave may already have
  // the transfer. Otherwise require an explicit force confirm.
  if (requiresForce) {
    const payout = await prisma.payout.findUnique({ where: { orderId: order.id } });
    if (payout?.flutterwaveId) {
      throw new OrderError(
        `Refusing release: this payout already has Flutterwave transfer ${payout.flutterwaveId}. Use Admin → Stuck Payouts → Sync status. Releasing would free NGN that may already be on its way.`,
        "PAYOUT_IN_FLIGHT",
      );
    }
    if (payout) {
      for (const ref of referencesEverSent(payout)) {
        const lookup = await lookupTransfersStrict(ref);
        if (lookup.result === "error") {
          throw new OrderError(
            "Couldn't confirm with Flutterwave, try later.",
            "FLW_UNKNOWN",
          );
        }
        if (lookup.result === "found") {
          const status = lookup.transfers[0]?.status ?? "unknown";
          throw new OrderError(
            `Refusing release: Flutterwave already has a transfer under ${ref} (${status}). Use Admin → Stuck Payouts → Sync status.`,
            "PAYOUT_IN_FLIGHT",
          );
        }
      }
    }
    const owed = payout ? koboToNgnString(payout.amountKobo) : koboToNgnString(ngnKobo);
    warnings.push(sellPayoutReleaseWarning(owed));
  } else if (
    order.orderType === "SELL" &&
    ["DEPOSIT_CONFIRMED", "DEPOSIT_MISMATCH", "MANUAL_REVIEW"].includes(order.status)
  ) {
    // A confirmed deposit means the customer's INJ is already in the treasury
    // (USER_CLEARING_INJ). Freeing the NGN reservation without a payout plan
    // takes the customer's INJ and gives nothing back.
    warnings.push(
      "A confirmed INJ deposit exists for this sell. Release only if the deposit will be returned or the payout re-planned — otherwise the customer loses funds.",
    );
  }

  const heldHuman =
    injBase > 0n
      ? `${injBaseToHuman(injBase.toString())} INJ reserved`
      : `NGN ${koboToNgnString(ngnKobo)} reserved`;

  // Dead-but-not-expired orders (quote lapsed, sweeper never ran) map to
  // CANCELLED as an operator decision; EXPIRED remains reserved for the
  // automated expiry paths and the refund flow that follows it.
  const targetStatus: ReleasePlan["targetStatus"] = "CANCELLED";

  return { order, injBase, ngnKobo, heldHuman, targetStatus, warnings, requiresForce };
}

/**
 * Execute a vetted release: CAS the order to a terminal status and move the
 * reservation counters back to available in one transaction. Ledger postings
 * keep TREASURY_INJ / TREASURY_INJ_RESERVED in step with the INJ side.
 */
export async function executeRelease(plan: ReleasePlan): Promise<{
  releasedInjBase: bigint;
  releasedNgnKobo: bigint;
  status: string;
}> {
  const { order, injBase, ngnKobo } = plan;

  await prisma.$transaction(async (tx) => {
    // CAS on current status: a webhook or sweeper that advanced the order
    // between plan and execute wins, and this release becomes a no-op.
    const claimed = await tx.order.updateMany({
      where: { id: order.id, status: order.status },
      data: {
        status: plan.targetStatus,
        cancelledAt: new Date(),
        failureReason: `Admin release (was ${order.status})`,
      },
    });
    if (claimed.count === 0) {
      throw new OrderError(
        "Order state changed since the plan was shown — nothing was released. Re-run to re-vet.",
        "INVALID_STATUS",
      );
    }

    // Serialize with every other reservation mutator (accept/cancel/sweep/
    // send/payout) via the treasury row lock.
    await tx.$executeRaw`SELECT id FROM treasury WHERE id = 1 FOR UPDATE`;
    const treasury = await tx.treasuryState.findUnique({ where: { id: 1 } });
    if (treasury) {
      if (injBase > 0n) {
        const bookTxId = `admin_release_inj:${order.id}`;
        await postTx(tx, bookTxId, order.id, [
          { account: "TREASURY_INJ", asset: "INJ", amountBase: injBase.toString(), direction: "debit" },
          { account: "TREASURY_INJ_RESERVED", asset: "INJ", amountBase: injBase.toString(), direction: "credit" },
        ], "unreserve");

        const current = BigInt(treasury.reservedInjBase);
        if (current < injBase) {
          log.warn(
            { orderId: order.id, reserved: current.toString(), release: injBase.toString() },
            "reservedInjBase below expected value during admin release; clamping to zero",
          );
        }
        await tx.treasuryState.update({
          where: { id: 1 },
          data: { reservedInjBase: (current > injBase ? current - injBase : 0n).toString() },
        });
      }

      if (ngnKobo > 0n) {
        const current = treasury.reservedNgnKobo;
        if (current < ngnKobo) {
          log.warn(
            { orderId: order.id, reserved: current.toString(), release: ngnKobo.toString() },
            "reservedNgnKobo below expected value during admin release; clamping to zero",
          );
        }
        await tx.treasuryState.update({
          where: { id: 1 },
          data: { reservedNgnKobo: current > ngnKobo ? current - ngnKobo : 0n },
        });
      }
    }

    return true;
  });

  log.warn(
    {
      orderId: order.id,
      publicId: order.publicId,
      fromStatus: order.status,
      injReleased: injBase.toString(),
      ngnReleased: ngnKobo.toString(),
    },
    "Admin released stuck reservation",
  );

  return { releasedInjBase: injBase, releasedNgnKobo: ngnKobo, status: plan.targetStatus };
}
