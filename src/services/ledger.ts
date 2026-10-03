import type { LedgerAccount, LedgerDirection, Asset } from "@prisma/client";
import { prisma } from "../db/prisma.js";
import type { PrismaTransactionClient } from "../db/tx.js";
import { childLogger } from "../utils/logger.js";

const log = childLogger({ service: "ledger" });

export interface LedgerPosting {
  account: LedgerAccount;
  asset: Asset;
  amountBase: string;
  direction: LedgerDirection;
}

export async function post(
  bookTxId: string,
  orderId: string | null,
  postings: LedgerPosting[],
  idempotencySuffix: string,
): Promise<void> {
  // Key includes the posting POSITION, not just account+direction: a book tx
  // can legitimately hit the same account twice in the same direction (e.g. a
  // buy capture debits TREASURY_NGN_FLW for the gross AND the fee), and an
  // account+direction key would collide on the second leg and poison the retry.
  for (let i = 0; i < postings.length; i++) {
    const p = postings[i]!;
    await prisma.ledgerEntry.create({
      data: {
        bookTxId,
        orderId,
        account: p.account,
        asset: p.asset,
        amountBase: p.amountBase,
        direction: p.direction,
        idempotencyKey: `${bookTxId}:${orderId ?? "none"}:${idempotencySuffix}:${i}:${p.account}:${p.direction}`,
      },
    });
  }

  await assertBalanced(bookTxId);
  log.debug({ bookTxId, orderId, count: postings.length }, "Ledger posted");
}

export async function postTx(
  tx: PrismaTransactionClient,
  bookTxId: string,
  orderId: string | null,
  postings: LedgerPosting[],
  idempotencySuffix: string,
): Promise<void> {
  // Same position-based key as post() — see the rationale there.
  for (let i = 0; i < postings.length; i++) {
    const p = postings[i]!;
    await tx.ledgerEntry.create({
      data: {
        bookTxId,
        orderId,
        account: p.account,
        asset: p.asset,
        amountBase: p.amountBase,
        direction: p.direction,
        idempotencyKey: `${bookTxId}:${orderId ?? "none"}:${idempotencySuffix}:${i}:${p.account}:${p.direction}`,
      },
    });
  }

  await assertBalancedTx(tx, bookTxId);
  log.debug({ bookTxId, orderId, count: postings.length }, "Ledger posted (tx)");
}

/**
 * Post unless this bookTxId was already written. Callers that might replay
 * (chargeback webhooks, the poller) use this. A unique violation aborts the
 * surrounding Postgres transaction, so this checks first instead of catching.
 */
export async function postTxOnce(
  tx: PrismaTransactionClient,
  bookTxId: string,
  orderId: string | null,
  postings: LedgerPosting[],
  idempotencySuffix: string,
): Promise<boolean> {
  const existing = await tx.ledgerEntry.findFirst({
    where: { bookTxId },
    select: { id: true },
  });
  if (existing) return false;
  await postTx(tx, bookTxId, orderId, postings, idempotencySuffix);
  return true;
}

async function assertBalancedTx(
  tx: PrismaTransactionClient,
  bookTxId: string,
): Promise<void> {
  const entries = await tx.ledgerEntry.findMany({
    where: { bookTxId },
  });

  const byAsset: Record<string, { debit: bigint; credit: bigint }> = {};
  for (const e of entries) {
    if (!byAsset[e.asset]) byAsset[e.asset] = { debit: 0n, credit: 0n };
    const amount = BigInt(e.amountBase);
    if (e.direction === "debit") {
      byAsset[e.asset]!.debit += amount;
    } else {
      byAsset[e.asset]!.credit += amount;
    }
  }

  for (const [asset, { debit, credit }] of Object.entries(byAsset)) {
    if (debit !== credit) {
      throw new Error(
        `Ledger unbalanced for bookTxId=${bookTxId} asset=${asset}: debit=${debit} credit=${credit}`,
      );
    }
  }
}

async function assertBalanced(bookTxId: string): Promise<void> {
  const entries = await prisma.ledgerEntry.findMany({
    where: { bookTxId },
  });

  const byAsset: Record<string, { debit: bigint; credit: bigint }> = {};
  for (const e of entries) {
    if (!byAsset[e.asset]) byAsset[e.asset] = { debit: 0n, credit: 0n };
    const amount = BigInt(e.amountBase);
    if (e.direction === "debit") {
      byAsset[e.asset]!.debit += amount;
    } else {
      byAsset[e.asset]!.credit += amount;
    }
  }

  for (const [asset, { debit, credit }] of Object.entries(byAsset)) {
    if (debit !== credit) {
      throw new Error(
        `Ledger unbalanced for bookTxId=${bookTxId} asset=${asset}: debit=${debit} credit=${credit}`,
      );
    }
  }
}

export async function netBalance(
  accounts: LedgerAccount[],
  asset: Asset,
  since?: Date,
): Promise<bigint> {
  const where: any = { account: { in: accounts }, asset };
  if (since) where.createdAt = { gte: since };

  const entries = await prisma.ledgerEntry.findMany({ where });
  let net = 0n;
  for (const e of entries) {
    const amount = BigInt(e.amountBase);
    net += e.direction === "debit" ? amount : -amount;
  }
  return net;
}
