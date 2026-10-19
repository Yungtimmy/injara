import { getEnv } from "../config/env.js";
import { childLogger } from "../utils/logger.js";
import { prisma } from "../db/prisma.js";
import { encrypt, decrypt } from "../utils/crypto.js";

const log = childLogger({ service: "banking" });

// Single-code banks. Flutterwave's /banks/NG list is what the picker shows;
// this only fills in when that list code is missing or the name is the
// well-known short form ("GTBank" → 058). Fintech wallets with more than
// one published code live in FINTECH_CODE_FAMILIES instead.
const NIBSS_CODE_MAP: Record<string, string> = {
  accessbank: "044",
  gtbank: "058",
  gtb: "058",
  firstbank: "011",
  fidelity: "070",
  fidelitybank: "070",
  zenith: "057",
  zenithbank: "057",
  uba: "033",
  unitedbankforafrica: "033",
  stanbicibtc: "221",
  sterling: "232",
  sterlingbank: "232",
  unionbank: "032",
  fcmb: "214",
  wema: "035",
  wemabank: "035",
  polaris: "076",
  keystone: "082",
  unitybank: "215",
  suntrust: "100",
  providus: "101",
  sparkle: "51310",
  fairmoney: "562",
  carbon: "565",
  vfd: "566",
};

/**
 * Normalize a bank name for lookup: lowercase, strip ALL non-alphanumeric
 * characters (spaces, hyphens, dots, etc.) so "Moniepoint Microfinance Bank"
 * and "moniepointmicrofinancebank" both map to the same key.
 */
function normalizeBankName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * Wallets Flutterwave's bank list and its account-resolve endpoint disagree on.
 * `codes` is the order to try. The code the picker passed in is appended when
 * it is not already in that list, so a newly published list code is still tried.
 *
 * PalmPay: on 2026-10-19 live resolve rejected 100033 with "Unknown Bank Code".
 * 100033 is PalmPay's own / NIBSS mobile-money code (Monnify lists it too).
 * 999991 is the code Paystack's bank list publishes for PalmPay, and the one
 * to try first. Flutterwave's docs say to use the code from GET /banks/NG and
 * do not publish a PalmPay row, so 999991 is not confirmed against their API.
 *
 * OPay, Moniepoint, and Kuda have the same split (Paystack/short code vs the
 * 6-digit NIBSS institution code) and get the same treatment.
 */
const FINTECH_CODE_FAMILIES: ReadonlyArray<{ names: readonly string[]; codes: readonly string[] }> = [
  { names: ["palmpay"], codes: ["999991", "100033"] },
  { names: ["opay", "paycom"], codes: ["999992", "100004"] },
  { names: ["moniepoint"], codes: ["50515", "090405"] },
  { names: ["kuda"], codes: ["50211", "090267"] },
];

function nameMatchesKey(normalized: string, key: string): boolean {
  // Exact or prefix, so "PalmPay", "PALMPAY", and "PalmPay Limited" all hit
  // while a short key like "opay" does not match an unrelated name that
  // merely contains those letters.
  return normalized === key || normalized.startsWith(key);
}

function pushUnique(out: string[], code: string | undefined): void {
  const trimmed = code?.trim();
  if (!trimmed || out.includes(trimmed)) return;
  out.push(trimmed);
}

/**
 * Bank codes to send to Flutterwave account-resolve, most plausible first.
 * The code Flutterwave actually accepts is the one that must be stored.
 */
export function resolveBankCodeCandidates(bankName: string | undefined, listCode: string): string[] {
  const normalized = bankName ? normalizeBankName(bankName) : "";
  const ordered: string[] = [];

  for (const family of FINTECH_CODE_FAMILIES) {
    const nameHit = normalized !== "" && family.names.some((key) => nameMatchesKey(normalized, key));
    const codeHit = family.codes.includes(listCode.trim());
    if (!nameHit && !codeHit) continue;
    for (const code of family.codes) pushUnique(ordered, code);
    pushUnique(ordered, listCode);
    return ordered;
  }

  if (normalized && NIBSS_CODE_MAP[normalized]) {
    pushUnique(ordered, NIBSS_CODE_MAP[normalized]);
  }
  pushUnique(ordered, listCode);
  return ordered;
}

/** Flutterwave rejected the code itself, so another candidate is worth trying. */
function isRejectedBankCodeMessage(message: string): boolean {
  return /unknown bank code|invalid bank code|invalid account bank|unrecognized bank|destbankcode/i.test(message);
}

function flwErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return "unknown error";
}

export interface ResolvedAccount {
  bankCode: string;
  bankName: string;
  accountNumber: string;
  accountName: string;
}

export interface FlwBank {
  id: number;
  code: string;
  name: string;
}

export async function listBanksNG(): Promise<FlwBank[]> {
  const { listBanksNG: flwListBanksNG } = await import("./flutterwave.js");
  return flwListBanksNG();
}

export async function resolveBankAccount(
  bankCode: string,
  accountNumber: string,
  bankName?: string,
): Promise<ResolvedAccount> {
  const env = getEnv();

  // ── Sandbox mock ─────────────────────────────────────────
  // Flutterwave's sandbox never touches the real NIBSS network and only
  // resolves a fixed set of test account numbers, so real accounts always
  // come back "invalid account". In sandbox, synthesize a deterministic
  // account name for any 10-digit number so the add-bank flow is testable.
  // The stored bank code is whatever FLW accepted here; real payouts still
  // require live keys and will validate the account for real.
  if (env.FLW_ENV === "sandbox") {
    log.warn(
      { bankCode, bankName, accountLast4: accountNumber.slice(-4) },
      "FLW_ENV=sandbox — mocking account resolve (sandbox cannot verify real accounts)",
    );
    const banks = await listBanksNG();
    const bank = banks.find((b) => b.code === bankCode);
    return {
      bankCode,
      bankName: bank?.name ?? bankName ?? "Unknown",
      accountNumber,
      accountName: `SANDBOX USER ${accountNumber.slice(-4)}`,
    };
  }

  const { resolveAccount: flwResolveAccount } = await import("./flutterwave.js");
  const candidates = resolveBankCodeCandidates(bankName, bankCode);
  let failure: Error | undefined;

  for (let i = 0; i < candidates.length; i++) {
    const code = candidates[i]!;
    try {
      const result = await flwResolveAccount(code, accountNumber);
      // The accepted code is what payouts must reuse. Never store a code
      // Flutterwave rejected, even if that was the one in the bank list.
      log.warn(
        { bankCode: code, bankName, flwMessage: result.message ?? "success" },
        "FLW resolve attempt accepted",
      );
      const banks = await listBanksNG();
      const bank = banks.find((b) => b.code === code);
      return {
        bankCode: code,
        bankName: bank?.name ?? bankName ?? "Unknown",
        accountNumber: result.data.account_number,
        accountName: result.data.account_name,
      };
    } catch (err) {
      const flwMessage = flwErrorMessage(err);
      failure = err instanceof Error ? err : new Error(flwMessage);
      log.warn({ bankCode: code, bankName, flwMessage }, "FLW resolve attempt failed");
      const moreCandidates = i < candidates.length - 1;
      if (!moreCandidates || !isRejectedBankCodeMessage(flwMessage)) break;
    }
  }

  throw failure ?? new Error("FLW resolve failed");
}

export async function storeBankAccount(
  userId: string,
  bankCode: string,
  bankName: string,
  accountNumber: string,
  accountName: string,
): Promise<string> {
  const env = getEnv();
  if (!env.PII_ENCRYPTION_KEY) {
    throw new Error("PII_ENCRYPTION_KEY not configured");
  }

  const accountNumberEncrypted = encrypt(accountNumber, env.PII_ENCRYPTION_KEY);
  const accountNameEncrypted = encrypt(accountName, env.PII_ENCRYPTION_KEY);

  const existing = await prisma.bankAccount.findFirst({
    where: {
      userId,
      bankCode,
      accountNumberBlind: accountNumberEncrypted.blind,
    },
  });

  if (existing) return existing.id;

  const bankAccount = await prisma.bankAccount.create({
    data: {
      userId,
      bankCode,
      bankName,
      accountNumberCipher: Buffer.from(accountNumberEncrypted.cipher),
      accountNumberIv: Buffer.from(accountNumberEncrypted.iv),
      accountNumberTag: Buffer.from(accountNumberEncrypted.tag),
      accountNumberBlind: accountNumberEncrypted.blind,
      accountNameCipher: Buffer.from(accountNameEncrypted.cipher),
      resolvedName: accountName,
      keyVersion: 1,
    },
  });

  log.info({ userId, bankCode, bankAccountId: bankAccount.id }, "Bank account stored");
  return bankAccount.id;
}

export async function getUserBankAccounts(userId: string) {
  return prisma.bankAccount.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
  });
}

export async function decryptAccountNumber(bankAccountId: string): Promise<string> {
  const env = getEnv();
  const account = await prisma.bankAccount.findUniqueOrThrow({
    where: { id: bankAccountId },
  });

  return decrypt(
    new Uint8Array(account.accountNumberCipher),
    new Uint8Array(account.accountNumberIv),
    new Uint8Array(account.accountNumberTag),
    env.PII_ENCRYPTION_KEY,
  );
}
