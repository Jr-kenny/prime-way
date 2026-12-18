// Wallet reads and transaction sending.
//
// Connection itself is wagmi (see ./wagmi.ts): injected browser
// wallets and Coinbase Wallet. This module only does the on-chain
// work the bridge needs, and never touches window.ethereum directly.
//
// Balances and allowances are read through the chain's public RPC
// URL supplied by Relay (httpRpcUrl), never invented. Transactions
// are sent through the wagmi wallet client, so the user signs in
// their own wallet. Private keys and seed phrases are never asked
// for, received, or stored.

import {
  createPublicClient,
  defineChain,
  erc20Abi,
  http,
  type Address,
  type Chain as ViemChain,
  type PublicClient,
} from "viem";
import type { Connector } from "wagmi";
import type { Chain, QuoteStepTx } from "./relay";

export interface ConnectedWallet {
  address: Address;
  chainId: number;
  connectorName: string;
}

export function toViemChain(chain: Chain): ViemChain {
  return defineChain({
    blockExplorers: chain.explorerUrl
      ? { default: { name: chain.displayName, url: chain.explorerUrl } }
      : undefined,
    id: chain.id,
    name: chain.displayName,
    nativeCurrency: {
      decimals: chain.nativeCurrency.decimals,
      name: chain.nativeCurrency.symbol,
      symbol: chain.nativeCurrency.symbol,
    },
    rpcUrls: {
      default: { http: [chain.rpcUrl || ""] },
    },
  });
}

export function getPublicClient(chain: Chain): PublicClient {
  return createPublicClient({
    chain: toViemChain(chain),
    transport: http(chain.rpcUrl),
  });
}

export async function getNativeBalance(
  chain: Chain,
  address: Address,
): Promise<bigint> {
  const client = getPublicClient(chain);
  return client.getBalance({ address });
}

export async function getTokenBalance(
  chain: Chain,
  tokenAddress: Address,
  owner: Address,
): Promise<bigint> {
  const client = getPublicClient(chain);
  return client.readContract({
    abi: erc20Abi,
    address: tokenAddress,
    args: [owner],
    functionName: "balanceOf",
  });
}

export async function getTokenAllowance(
  chain: Chain,
  tokenAddress: Address,
  owner: Address,
  spender: Address,
): Promise<bigint> {
  const client = getPublicClient(chain);
  return client.readContract({
    abi: erc20Abi,
    address: tokenAddress,
    args: [owner, spender],
    functionName: "allowance",
  });
}

/** Fetch balances for several ERC20 tokens in one multicall where the
 *  chain supports it; falls back to single reads. Native balances are
 *  read individually. Returns a map token address (lowercase) -> raw. */
export async function getTokenBalances(
  chain: Chain,
  tokenAddresses: Address[],
  owner: Address,
): Promise<Map<string, bigint>> {
  const out = new Map<string, bigint>();
  const client = getPublicClient(chain);
  try {
    const results = await client.multicall({
      contracts: tokenAddresses.map((address) => ({
        abi: erc20Abi,
        address,
        args: [owner],
        functionName: "balanceOf",
      })),
    });
    results.forEach((r, i) => {
      if (r.status === "success") {
        out.set(tokenAddresses[i].toLowerCase(), r.result as bigint);
      }
    });
    return out;
  } catch {
    for (const address of tokenAddresses) {
      try {
        const v = await getTokenBalance(chain, address, owner);
        out.set(address.toLowerCase(), v);
      } catch {
        // Leave unknown; the UI shows a dash rather than a wrong zero.
      }
    }
    return out;
  }
}

/** Send one Relay quote step transaction. Multichain model, like Relay:
 *  no network concept, no manual switching. Rabby, OKX, Zerion already
 *  hold every chain the user has funds on. But OKX ignores the chainId
 *  field on eth_sendTransaction and signs on its current network
 *  (verified 2026-12-18 on primewaylive), so when the wallet's current
 *  chain differs, the step goes through wallet_sendCalls, which names
 *  its chain explicitly. Wallets without sendCalls get one automatic
 *  switch, then the plain send. Returns the transaction hash. */
export async function sendStepTransaction(
  chain: Chain,
  tx: QuoteStepTx,
  account: Address,
  connector?: Connector | null,
  currentChainId?: number,
): Promise<string> {
  if (!connector) {
    throw new Error("Wallet is not ready. Reconnect and try again.");
  }
  const provider = (await connector.getProvider()) as {
    request: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
  };
  const hexChainId = `0x${chain.id.toString(16)}`;
  const value = `0x${BigInt(tx.value || "0").toString(16)}`;
  const txParams = {
    chainId: hexChainId,
    data: tx.data,
    from: account,
    ...(tx.gas ? { gas: `0x${BigInt(tx.gas).toString(16)}` } : {}),
    ...(tx.maxFeePerGas
      ? { maxFeePerGas: `0x${BigInt(tx.maxFeePerGas).toString(16)}` }
      : {}),
    ...(tx.maxPriorityFeePerGas
      ? {
          maxPriorityFeePerGas: `0x${BigInt(tx.maxPriorityFeePerGas).toString(16)}`,
        }
      : {}),
    to: tx.to,
    value,
  };
  const sendPlain = async () =>
    (await provider.request({
      method: "eth_sendTransaction",
      params: [txParams],
    })) as string;

  if (currentChainId === chain.id) return sendPlain();

  try {
    const callsId = (await provider.request({
      method: "wallet_sendCalls",
      params: [
        {
          atomicRequired: false,
          calls: [{ data: tx.data, to: tx.to, value }],
          chainId: hexChainId,
          from: account,
          version: "2.0.0",
        },
      ],
    })) as string | { id?: string };
    const id = typeof callsId === "string" ? callsId : callsId?.id;
    if (!id) throw new Error("Wallet returned no call id.");
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const status = (await provider.request({
        method: "wallet_getCallsStatus",
        params: [id],
      })) as {
        receipts?: Array<{ transactionHash?: string }>;
        status?: number;
      };
      const hash = status?.receipts?.[0]?.transactionHash;
      if (hash) return hash;
      if (status?.status !== undefined && status.status >= 400) {
        throw new Error("Transaction failed in your wallet.");
      }
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
    throw new Error("Wallet did not confirm the transaction in time.");
  } catch (err) {
    const code = (err as { code?: number })?.code;
    const message = err instanceof Error ? err.message.toLowerCase() : "";
    const unsupported =
      code === -32601 ||
      code === 4200 ||
      message.includes("not supported") ||
      message.includes("unsupported method") ||
      message.includes("method not found");
    if (!unsupported) throw err;
  }

  await provider.request({
    method: "wallet_switchEthereumChain",
    params: [{ chainId: hexChainId }],
  });
  return sendPlain();
}

export async function waitForReceipt(
  chain: Chain,
  hash: string,
  timeoutMs = 120_000,
): Promise<{ status: "success" | "reverted" }> {
  const client = getPublicClient(chain);
  const receipt = await client.waitForTransactionReceipt({
    hash: hash as `0x${string}`,
    timeout: timeoutMs,
  });
  return { status: receipt.status };
}

export function explorerTxUrl(chain: Chain, hash: string): string {
  if (!chain.explorerUrl) return "";
  return `${chain.explorerUrl.replace(/\/+$/, "")}/tx/${hash}`;
}
