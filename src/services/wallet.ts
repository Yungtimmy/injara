import { getEnv, type Env } from "../config/env.js";
import { prisma } from "../db/prisma.js";
import { childLogger } from "../utils/logger.js";

const log = childLogger({ service: "wallet" });

const HD_PREFIX = "m/44'/60'/0'/0/";

/**
 * DEV-ONLY fallback mnemonic so local/testnet runs work without a real
 * master mnemonic in .env. NEVER used on mainnet — generateUserWallet()
 * refuses to fall back there. Funds derived from this mnemonic are
 * publicly known and hold zero real value.
 */
const DEV_FALLBACK_MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

function resolveMasterMnemonic(env: Env): string {
  if (env.WALLET_MASTER_MNEMONIC) return env.WALLET_MASTER_MNEMONIC;

  if (env.INJECTIVE_NETWORK === "mainnet") {
    throw new Error(
      "WALLET_MASTER_MNEMONIC not configured — refusing dev fallback on mainnet",
    );
  }

  log.warn(
    "WALLET_MASTER_MNEMONIC not set — using DEV-ONLY fallback mnemonic. " +
      "Set a real mnemonic in .env before running anywhere users can reach.",
  );
  return DEV_FALLBACK_MNEMONIC;
}

let _nextIndex: number | null = null;

async function getNextWalletIndex(): Promise<number> {
  if (_nextIndex === null) {
    const last = await prisma.user.findFirst({
      where: { walletIndex: { not: null } },
      orderBy: { walletIndex: "desc" },
      select: { walletIndex: true },
    });
    _nextIndex = (last?.walletIndex ?? -1) + 1;
  }
  const idx = _nextIndex;
  _nextIndex++;
  return idx;
}

export interface UserWallet {
  injAddress: string;
  walletIndex: number;
}

export async function generateUserWallet(): Promise<UserWallet> {
  const env = getEnv();
  const mnemonic = resolveMasterMnemonic(env);

  const index = await getNextWalletIndex();
  // cosmjs is only needed while deriving a new wallet. Loading it at import
  // time kept the HD stack resident in every process that touched this module.
  const [{ DirectSecp256k1HdWallet }, { stringToPath }] = await Promise.all([
    import("@cosmjs/proto-signing"),
    import("@cosmjs/crypto"),
  ]);
  const hdPath = stringToPath(`${HD_PREFIX}${index}`);

  const wallet = await DirectSecp256k1HdWallet.fromMnemonic(
    mnemonic,
    {
      prefix: "inj",
      hdPaths: [hdPath],
    },
  );

  // IMPORTANT: Injective addresses are ETHEREUM-style — bech32("inj",
  // keccak256(uncompressedPubKey)[-20:]) — NOT the cosmos-style
  // ripemd160(sha256(pubKey)) that cosmjs derives. A cosmjs-style address can
  // receive funds but NO key can ever spend them (the chain binds the signer
  // pubkey to the keccak-style account). So: derive the private key bytes via
  // cosmjs (stable custody mapping), then take the address from sdk-ts.
  const accounts = await (wallet as any).getAccountsWithPrivkeys();
  const privHex = Buffer.from(accounts[0].privkey).toString("hex");

  const { PrivateKey } = await import("./injective-sdk.js").then((sdk) => sdk.loadAccountsSdk());
  const address = PrivateKey.fromHex(privHex).toBech32();

  log.info({ walletIndex: index, address }, "Generated user wallet");

  return { injAddress: address, walletIndex: index };
}

export async function assignWalletToUser(
  userId: string,
): Promise<UserWallet> {
  const existing = await prisma.user.findUnique({ where: { id: userId } });
  if (existing?.injAddress) {
    return {
      injAddress: existing.injAddress,
      walletIndex: existing.walletIndex!,
    };
  }

  const wallet = await generateUserWallet();

  await prisma.user.update({
    where: { id: userId },
    data: {
      injAddress: wallet.injAddress,
      walletIndex: wallet.walletIndex,
    },
  });

  return wallet;
}
