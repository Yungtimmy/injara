import { getEnv } from "../config/env.js";
import { Network, getNetworkEndpoints } from "@injectivelabs/networks";
import { childLogger } from "../utils/logger.js";

const log = childLogger({ service: "injective" });

let _bankApi: any = null;
let _authApi: any = null;
let _explorerApi: any = null;
let _privateKey: any = null;
let _treasuryAddress: string = "";

function getNetwork() {
  const env = getEnv();
  return env.INJECTIVE_NETWORK === "mainnet" ? Network.Mainnet : Network.Testnet;
}

function getEndpoints() {
  return getNetworkEndpoints(getNetwork());
}

async function lazyInit() {
  if (_bankApi) return;

  const [{ ChainGrpcBankApi, ChainRestAuthApi }, { IndexerGrpcExplorerApi }, { PrivateKey }] =
    await Promise.all([
      import("./injective-sdk.js").then((sdk) => sdk.loadChainSdk()),
      import("./injective-sdk.js").then((sdk) => sdk.loadIndexerSdk()),
      import("./injective-sdk.js").then((sdk) => sdk.loadAccountsSdk()),
    ]);
  const endpoints = getEndpoints();

  _bankApi = new ChainGrpcBankApi(endpoints.grpc);
  _authApi = new ChainRestAuthApi(endpoints.rest);
  _explorerApi = new IndexerGrpcExplorerApi(endpoints.indexer);

  const env = getEnv();
  if (env.TREASURY_PRIVATE_KEY) {
    _privateKey = PrivateKey.fromHex(env.TREASURY_PRIVATE_KEY);
    _treasuryAddress = env.TREASURY_INJ_ADDRESS;

    const derivedAddress = _privateKey.toBech32();
    if (derivedAddress !== _treasuryAddress) {
      throw new Error(
        `Treasury address mismatch: env=${_treasuryAddress}, derived=${derivedAddress}`,
      );
    }
  }

  log.info(
    { network: env.INJECTIVE_NETWORK, treasury: _treasuryAddress },
    "Injective client initialized",
  );
}

export async function getBankBalance(address: string): Promise<string> {
  await lazyInit();
  const balance = await _bankApi.fetchBalance({
    accountAddress: address,
    denom: "inj",
  });
  // ChainGrpcBankApi (pinned 1.20.34) returns `{ denom, amount }` where amount
  // is the base-unit string. Some other shapes nest it as `{ amount: { amount } }`.
  const amount = balance?.amount;
  if (typeof amount === "string") return amount;
  return amount?.amount ?? "0";
}

export async function getTreasuryBalance(): Promise<string> {
  await lazyInit();
  return getBankBalance(_treasuryAddress);
}

export interface IncomingTx {
  txHash: string;
  height: bigint;
  fromAddress: string;
  toAddress: string;
  denom: string;
  amount: string;
  memo: string;
  code: number;
}

export async function searchByMemo(
  memo: string,
  minHeight?: number,
): Promise<IncomingTx[]> {
  await lazyInit();
  const endpoints = getEndpoints();
  const tmBase = ((endpoints as any).tm ?? (endpoints as any).rpc ?? "").replace(/\/$/, "");
  const rest = ((endpoints as any).rest ?? "").replace(/\/$/, "");
  if (!tmBase || !rest) throw new Error("Missing Tendermint RPC or LCD endpoint");

  // Memos are NOT a searchable index on Injective mainnet sentries, but bank
  // transfer events ARE (transfer.sender / transfer.recipient). The treasury
  // is one side of every tx we care about, so: (1) collect candidate hashes
  // from real-time tx_search, (2) fetch each tx's full JSON body from the LCD
  // and match the memo client-side. The per-hash LCD endpoint decodes the raw
  // tx and does not depend on the broken indexer query service.
  const queries = [
    `transfer.recipient='${_treasuryAddress}'`,
    `transfer.sender='${_treasuryAddress}'`,
  ];
  if (minHeight) queries.push(`tx.height>=${minHeight}`);

  const hashes = new Set<string>();
  for (const q of queries) {
    try {
      const url = `${tmBase}/tx_search?query=${encodeURIComponent(`"${q}"`)}&per_page=100&order_by=${encodeURIComponent('"desc"')}`;
      const r = await fetch(url, { signal: AbortSignal.timeout(15_000) });
      if (!r.ok) continue;
      const d = (await r.json()) as {
        result?: { txs?: Array<{ hash: string }> };
      };
      for (const t of d.result?.txs ?? []) hashes.add(t.hash);
    } catch (err) {
      log.warn({ err, query: q }, "tx_search candidate query failed");
    }
  }

  const results: IncomingTx[] = [];
  for (const hash of hashes) {
    try {
      const r = await fetch(`${rest}/cosmos/tx/v1beta1/txs/${hash}`, {
        signal: AbortSignal.timeout(15_000),
      });
      if (!r.ok) continue;
      const d = (await r.json()) as any;
      const body = d.tx?.body;
      if (body?.memo !== memo) continue;
      const parsed = incomingTxFromLcdTx(body, d.tx_response ?? {});
      if (parsed) results.push(parsed);
    } catch {
      // Skip unreadable candidates; they'll be retried on the next poll.
    }
  }
  return results;
}

/**
 * Extract an IncomingTx from an LCD tx body + response. Only MsgSend (bank)
 * messages with a plain `inj` amount are relevant; IBC and exchange messages
 * are ignored.
 */
function incomingTxFromLcdTx(body: any, resp: any): IncomingTx | null {
  try {
    for (const msg of body?.messages ?? []) {
      const typeUrl: string = msg["@type"] ?? msg.type ?? "";
      if (!typeUrl.includes("MsgSend")) continue;
      const amounts: Array<{ denom: string; amount: string }> = Array.isArray(
        msg.amount,
      )
        ? msg.amount
        : [];
      const amt = amounts.find((a) => a.denom === "inj");
      if (!amt) continue;
      return {
        txHash: resp.txhash ?? "",
        height: BigInt(resp.height ?? "0"),
        fromAddress: msg.from_address ?? "",
        toAddress: msg.to_address ?? "",
        denom: "inj",
        amount: amt.amount ?? "0",
        memo: body.memo ?? "",
        code: resp.code ?? 0,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export async function getLatestHeight(): Promise<bigint> {
  await lazyInit();
  const endpoints = getEndpoints();
  const response = await fetch(`${(endpoints as any).rest}/cosmos/base/tendermint/v1beta1/blocks/latest`, {
    signal: AbortSignal.timeout(10_000),
  });
  const data = (await response.json()) as {
    block?: { header?: { height?: string } };
  };
  return BigInt(data.block?.header?.height ?? "0");
}

export async function broadcastMsgSend(args: {
  to: string;
  amountBase: string;
  memo: string;
}): Promise<{ txHash: string; height?: bigint; code: number }> {
  await lazyInit();

  const [{ MsgSend }, { MsgBroadcasterWithPk, TxClient, createTransaction }] = await Promise.all([
    import("./injective-sdk.js").then((sdk) => sdk.loadModulesSdk()),
    import("./injective-sdk.js").then((sdk) => sdk.loadTxSdk()),
  ]);

  const env = getEnv();
  const network = env.INJECTIVE_NETWORK === "mainnet" ? Network.Mainnet : Network.Testnet;
  const endpoints = getNetworkEndpoints(network);

  const accountDetails = await _authApi.fetchAccount(_treasuryAddress);

  const amountInChain = {
    denom: "inj",
    amount: args.amountBase,
  };

  const msg = MsgSend.fromJSON({
    amount: amountInChain,
    srcInjectiveAddress: _treasuryAddress,
    dstInjectiveAddress: args.to,
  });

  const pubKey = _privateKey.toPublicKey().toBase64();

  const { txRaw } = createTransaction({
    message: msg,
    memo: args.memo,
    fee: {
      amount: [{ denom: "inj", amount: "500000000000000" }],
      gas: "200000",
    },
    chainId: network === Network.Mainnet ? "injective-1" : "injective-888",
    pubKey,
    sequence: accountDetails.account?.sequence ?? 0,
    accountNumber: accountDetails.account?.accountNumber ?? 0,
  });

  const preHash = TxClient.hash(txRaw);

  const broadcaster = new MsgBroadcasterWithPk({
    network,
    privateKey: _privateKey,
    endpoints,
  });

  log.info({ to: args.to, memo: args.memo, preHash }, "Broadcasting MsgSend");

  const result = await broadcaster.broadcast({
    msgs: msg,
    memo: args.memo,
  });

  return {
    txHash: result.txHash ?? preHash,
    height: result.height ? BigInt(result.height) : undefined,
    code: result.code ?? 0,
  };
}

export async function fetchTxByHash(
  txHash: string,
): Promise<{ code: number; height: bigint } | null> {
  await lazyInit();
  try {
    const tx = await _explorerApi.fetchTxByHash({ txHash });
    return {
      code: tx.code ?? 0,
      height: BigInt(tx.height ?? 0),
    };
  } catch {
    return null;
  }
}
