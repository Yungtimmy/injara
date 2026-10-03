import { getEnv } from "../config/env.js";
import { prisma } from "../db/prisma.js";
import { childLogger } from "../utils/logger.js";
import { validateInjectiveAddress } from "../domain/address.js";
import { getBankBalance } from "./injective.js";
import { injHumanToBase, injBaseToHuman } from "../domain/money.js";

const log = childLogger({ service: "withdraw" });

/** Flat service fee added on top of every withdrawal: 0.005 INJ. */
export const WITHDRAW_FEE_BASE = "5000000000000000";
/** Minimum withdrawable amount (before fee): 0.01 INJ. */
export const MIN_WITHDRAW_BASE = "10000000000000000";

export class WithdrawError extends Error {
  constructor(
    message: string,
    public readonly code: string,
  ) {
    super(message);
    this.name = "WithdrawError";
  }
}

/**
 * Derive the custodial private key for a user from the master mnemonic and
 * verify it matches their stored address. Shared by withdraw and the sell
 * auto-deposit pull.
 */
export async function getUserPrivateKey(userId: string) {
  const env = getEnv();
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user?.injAddress || user.walletIndex === null) {
    throw new WithdrawError("No wallet found.", "NO_WALLET");
  }
  if (!env.WALLET_MASTER_MNEMONIC) {
    throw new WithdrawError(
      "Wallet operations are not configured. Contact support.",
      "NOT_CONFIGURED",
    );
  }

  // Derive through cosmjs — the EXACT path wallet.ts used to create the
  // address. sdk-ts's PrivateKey.fromMnemonic uses a different BIP39/SLIP10
  // implementation and produces a DIFFERENT address for the same words, so
  // deriving there would never match wallets created by wallet.ts.
  const { DirectSecp256k1HdWallet } = await import("@cosmjs/proto-signing");
  const { stringToPath } = await import("@cosmjs/crypto");
  const wallet = await DirectSecp256k1HdWallet.fromMnemonic(
    env.WALLET_MASTER_MNEMONIC,
    {
      prefix: "inj",
      hdPaths: [stringToPath(`m/44'/60'/0'/0/${user.walletIndex}`)],
    },
  );
  // getAccountsWithPrivkeys is TS-private but stable; it returns the raw key.
  const accounts = await (wallet as any).getAccountsWithPrivkeys();
  const privHex = Buffer.from(accounts[0].privkey).toString("hex");

  const sdk = await import("@injectivelabs/sdk-ts");
  const privateKey = sdk.PrivateKey.fromHex(privHex);
  const derived = privateKey.toBech32();
  if (derived !== user.injAddress) {
    log.error(
      { userId, expected: user.injAddress, derived },
      "Derived address does not match stored wallet — refusing operation",
    );
    throw new WithdrawError(
      "Wallet verification failed. Contact support.",
      "WALLET_MISMATCH",
    );
  }
  return privateKey;
}

export interface WithdrawQuote {
  amountHuman: string;
  amountBase: string;
  feeHuman: string;
  feeBase: string;
  totalHuman: string;
  totalBase: string;
  balanceHuman: string;
  availabilityLine: string;
}

export async function quoteWithdraw(
  userId: string,
  injHuman: string,
): Promise<WithdrawQuote> {
  const { freezeBlock } = await import("./risk.js");
  const frozen = await freezeBlock(userId);
  if (frozen) throw new WithdrawError(frozen, "FROZEN");

  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user?.injAddress || user.walletIndex === null) {
    throw new WithdrawError("No wallet found. Please /start first.", "NO_WALLET");
  }
  if (!/^\d+(\.\d{1,8})?$/.test(injHuman)) {
    throw new WithdrawError("Invalid amount.", "INVALID_AMOUNT");
  }

  const amountBase = injHumanToBase(injHuman);
  if (BigInt(amountBase) < BigInt(MIN_WITHDRAW_BASE)) {
    throw new WithdrawError(
      `Minimum withdrawal is ${injBaseToHuman(MIN_WITHDRAW_BASE)} INJ.`,
      "BELOW_MIN",
    );
  }

  const totalBase = (BigInt(amountBase) + BigInt(WITHDRAW_FEE_BASE)).toString();

  let balanceBase = "0";
  try {
    balanceBase = await getBankBalance(user.injAddress);
  } catch {
    throw new WithdrawError(
      "Could not fetch your balance right now. Try again shortly.",
      "BALANCE_UNAVAILABLE",
    );
  }
  const { cardHoldForUser } = await import("./card-hold.js");
  const { formatAvailableLine } = await import("../domain/chargeback.js");
  const hold = await cardHoldForUser(userId);
  const line = formatAvailableLine({
    balanceBase,
    heldBase: hold.heldBase,
    unlocksAt: hold.unlocksAt,
  });
  const spendable =
    BigInt(balanceBase) > hold.heldBase ? BigInt(balanceBase) - hold.heldBase : 0n;
  if (spendable < BigInt(totalBase)) {
    throw new WithdrawError(
      hold.heldBase > 0n
        ? `That withdrawal uses INJ that is still on hold. ${line}`
        : `Insufficient balance. You need ${injBaseToHuman(totalBase)} INJ (amount + fee) but have ${injBaseToHuman(balanceBase)} INJ.`,
      "INSUFFICIENT_BALANCE",
    );
  }

  return {
    amountHuman: injBaseToHuman(amountBase),
    amountBase,
    feeHuman: injBaseToHuman(WITHDRAW_FEE_BASE),
    feeBase: WITHDRAW_FEE_BASE,
    totalHuman: injBaseToHuman(totalBase),
    totalBase,
    balanceHuman: injBaseToHuman(balanceBase),
    availabilityLine: line,
  };
}

async function getNetworkContext() {
  const env = getEnv();
  const sdk = await import("@injectivelabs/sdk-ts");
  const networks = await import("@injectivelabs/networks");
  const { Network } = networks;
  const network =
    env.INJECTIVE_NETWORK === "mainnet" ? Network.Mainnet : Network.Testnet;
  const endpoints = networks.getNetworkEndpoints(network);
  return { env, sdk, network, endpoints };
}

/**
 * Broadcast a MsgSend FROM the user's own derived wallet TO the destination.
 * The user's key is derived on demand from the master mnemonic by their
 * walletIndex (same derivation wallet.ts used to create the address).
 */
export async function executeWithdraw(
  userId: string,
  toAddress: string,
  injHuman: string,
): Promise<{ txHash: string; quote: WithdrawQuote }> {
  const quote = await quoteWithdraw(userId, injHuman);

  if (!validateInjectiveAddress(toAddress)) {
    throw new WithdrawError(
      "That doesn't look like a valid Injective address (should start with inj1).",
      "INVALID_ADDRESS",
    );
  }

  const privateKey = await getUserPrivateKey(userId);
  const fromAddress = privateKey.toBech32();

  const { env, sdk, network, endpoints } = await getNetworkContext();

  // Re-check balance immediately before broadcast (could have changed).
  const freshBalance = await getBankBalance(fromAddress);
  if (BigInt(freshBalance) < BigInt(quote.totalBase)) {
    throw new WithdrawError(
      "Insufficient balance right now. Try a smaller amount.",
      "INSUFFICIENT_BALANCE",
    );
  }

  // Two-leg tx: amount → destination, fee → treasury (so the fee is real
  // revenue rather than an accidental tip to the recipient).
  const amountMsg = sdk.MsgSend.fromJSON({
    amount: { denom: "inj", amount: quote.amountBase },
    srcInjectiveAddress: fromAddress,
    dstInjectiveAddress: toAddress,
  });
  const feeMsg = sdk.MsgSend.fromJSON({
    amount: { denom: "inj", amount: quote.feeBase },
    srcInjectiveAddress: fromAddress,
    dstInjectiveAddress: env.TREASURY_INJ_ADDRESS,
  });

  const broadcaster = new sdk.MsgBroadcasterWithPk({
    network,
    privateKey,
    endpoints,
  });

  log.info(
    { userId, from: fromAddress, to: toAddress, amount: quote.amountBase },
    "Broadcasting withdraw",
  );

  const result = await broadcaster.broadcast({ msgs: [amountMsg, feeMsg] });
  const txHash = result.txHash ?? "";
  if (!txHash || (result.code ?? 0) !== 0) {
    throw new WithdrawError(
      `Withdraw failed on-chain (code ${result.code ?? "unknown"}).`,
      "BROADCAST_FAILED",
    );
  }

  await prisma.auditLog.create({
    data: {
      actorUserId: userId,
      actorType: "user",
      action: "withdraw",
      entityType: "wallet",
      entityId: fromAddress,
      before: { balanceHuman: quote.balanceHuman },
      after: {
        to: toAddress,
        amountHuman: quote.amountHuman,
        feeHuman: quote.feeHuman,
        totalHuman: quote.totalHuman,
        txHash,
      },
    },
  });

  log.info({ userId, txHash, to: toAddress }, "Withdraw broadcast complete");
  return { txHash, quote };
}

/**
 * Auto-deposit for SELL orders: pull exactly the quoted INJ from the user's
 * custodial wallet to the treasury, tagged with the order's deposit memo, so
 * the existing deposit-watcher → payout chain processes it normally.
 */
export async function pullSellDeposit(
  userId: string,
  treasuryAddress: string,
  memo: string,
  injAmountBase: string,
): Promise<{ txHash: string }> {
  const { freezeBlock } = await import("./risk.js");
  const frozen = await freezeBlock(userId);
  if (frozen) throw new WithdrawError(frozen, "FROZEN");

  const { cardHoldForUser } = await import("./card-hold.js");
  const { formatAvailableLine } = await import("../domain/chargeback.js");
  const hold = await cardHoldForUser(userId);
  if (hold.heldBase > 0n) {
    const user = await prisma.user.findUnique({ where: { id: userId } });
    const balanceBase = user?.injAddress ? await getBankBalance(user.injAddress) : "0";
    const spendable =
      BigInt(balanceBase) > hold.heldBase ? BigInt(balanceBase) - hold.heldBase : 0n;
    if (spendable < BigInt(injAmountBase)) {
      throw new WithdrawError(
        `That sell uses INJ that is still on hold. ${formatAvailableLine({
          balanceBase,
          heldBase: hold.heldBase,
          unlocksAt: hold.unlocksAt,
        })}`,
        "CARD_HOLD",
      );
    }
  }

  const privateKey = await getUserPrivateKey(userId);
  const fromAddress = privateKey.toBech32();

  const { sdk, network, endpoints } = await getNetworkContext();

  const balance = await getBankBalance(fromAddress);
  // The user's wallet also pays tx gas (~0.0005 INJ); require a little headroom
  // or a whole-balance sell would fail at broadcast.
  const gasBuffer = 1000000000000000n; // 0.001 INJ
  if (BigInt(balance) < BigInt(injAmountBase) + gasBuffer) {
    throw new WithdrawError(
      `Insufficient INJ in your wallet to sell (amount + network gas needed). Balance: ${injBaseToHuman(balance)} INJ.`,
      "INSUFFICIENT_BALANCE",
    );
  }

  const msg = sdk.MsgSend.fromJSON({
    amount: { denom: "inj", amount: injAmountBase },
    srcInjectiveAddress: fromAddress,
    dstInjectiveAddress: treasuryAddress,
  });

  const broadcaster = new sdk.MsgBroadcasterWithPk({
    network,
    privateKey,
    endpoints,
  });

  log.info(
    { userId, from: fromAddress, to: treasuryAddress, memo, amount: injAmountBase },
    "Broadcasting sell deposit (auto-pull)",
  );

  const result = await broadcaster.broadcast({
    msgs: msg,
    memo,
  });
  const txHash = result.txHash ?? "";
  if (!txHash || (result.code ?? 0) !== 0) {
    throw new WithdrawError(
      `Deposit transfer failed on-chain (code ${result.code ?? "unknown"}).`,
      "BROADCAST_FAILED",
    );
  }

  log.info({ userId, txHash, memo }, "Sell deposit broadcast complete");
  return { txHash };
}
