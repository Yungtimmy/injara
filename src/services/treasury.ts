import { prisma } from "../db/prisma.js";
import type { InjBase, NgnKobo } from "../domain/money.js";
import { availableInjBase, cmpBase } from "../domain/money.js";
import { getEnv } from "../config/env.js";
import { childLogger } from "../utils/logger.js";
import { getBankBalance } from "./injective.js";
import { getNgnBalanceKobo } from "./flutterwave.js";
import { ngnBalanceApiEnabled } from "./flw-poll.js";

const log = childLogger({ service: "treasury" });

export async function getTreasury() {
  let treasury = await prisma.treasuryState.findUnique({ where: { id: 1 } });
  if (!treasury) {
    treasury = await prisma.treasuryState.create({
      data: {
        id: 1,
        walletAddress: getEnv().TREASURY_INJ_ADDRESS,
        onchainInjBase: "0",
        reservedInjBase: "0",
        gasBufferInjBase: "50000000000000000", // 0.05 INJ
        flwAvailableNgnKobo: 0n,
        reservedNgnKobo: 0n,
        lastSyncedAt: new Date(),
      },
    });
  }
  return treasury;
}

export async function syncTreasuryInj(): Promise<void> {
  const env = getEnv();
  const balance = await getBankBalance(env.TREASURY_INJ_ADDRESS);
  // Upsert so a worker starting before the seed/treasury row exists still works.
  await prisma.treasuryState.upsert({
    where: { id: 1 },
    create: {
      id: 1,
      walletAddress: env.TREASURY_INJ_ADDRESS,
      onchainInjBase: balance,
      reservedInjBase: "0",
      gasBufferInjBase: "50000000000000000",
      lastSyncedAt: new Date(),
    },
    update: { onchainInjBase: balance, lastSyncedAt: new Date() },
  });
}

/**
 * Pull the live NGN wallet balance from Flutterwave into the treasury row.
 * Called periodically by the treasury-syncer so `ngnAvailable()` always
 * reflects real money. Note: this is the TOTAL balance; `reservedNgnKobo`
 * (incremented per pending sell quote) is subtracted separately, so a sync
 * never overstates what is spendable even when quotes are in flight.
 */
export async function syncTreasuryNgn(): Promise<void> {
  const env = getEnv();
  const balanceKobo = await getNgnBalanceKobo();
  await prisma.treasuryState.upsert({
    where: { id: 1 },
    create: {
      id: 1,
      walletAddress: env.TREASURY_INJ_ADDRESS,
      onchainInjBase: "0",
      reservedInjBase: "0",
      gasBufferInjBase: "50000000000000000",
      flwAvailableNgnKobo: balanceKobo,
      reservedNgnKobo: 0n,
      lastSyncedAt: new Date(),
    },
    update: { flwAvailableNgnKobo: balanceKobo, lastSyncedAt: new Date() },
  });
}

/**
 * One live balance read immediately before a payout. The background poll is
 * slow on purpose. A failed read must not block the transfer — Flutterwave
 * still enforces the real balance, and the cached figure stays as it was.
 */
export async function refreshTreasuryNgnBestEffort(): Promise<void> {
  if (!ngnBalanceApiEnabled(getEnv())) return;
  try {
    await syncTreasuryNgn();
  } catch (err) {
    log.warn({ err }, "Pre-payout NGN balance refresh failed; continuing");
  }
}

export function availableInj(treasury: {
  onchainInjBase: string;
  reservedInjBase: string;
  gasBufferInjBase: string;
}): InjBase {
  return availableInjBase(
    treasury.onchainInjBase,
    treasury.reservedInjBase,
    treasury.gasBufferInjBase,
  );
}

export async function ngnAvailable(): Promise<NgnKobo> {
  const env = getEnv();

  // Ops override: pin the NGN pool to a fixed value (testing, incident
  // response). Unset = trust the synced FLW balance.
  if (env.FLW_NGN_BALANCE_KOBO !== undefined) {
    return BigInt(env.FLW_NGN_BALANCE_KOBO);
  }

  const treasury = await getTreasury();
  return treasury.flwAvailableNgnKobo - treasury.reservedNgnKobo;
}

export class NgnInventoryUnknownError extends Error {
  constructor() {
    super("NGN inventory unknown - try later");
    this.name = "NgnInventoryUnknownError";
  }
}

export async function canBuyInj(amountBase: InjBase): Promise<{
  ok: boolean;
  treasury: Awaited<ReturnType<typeof getTreasury>>;
  available: InjBase;
}> {
  const treasury = await getTreasury();
  const available = availableInj(treasury);
  const ok = cmpBase(available, amountBase) >= 0;
  return { ok, treasury, available };
}
