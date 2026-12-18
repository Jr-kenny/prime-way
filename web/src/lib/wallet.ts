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
 *  no network switching. Rabby, OKX, Zerion and other multichain wallets
 *  already hold every chain the user has funds on, so the transaction
 *  carries its chainId and the wallet signs it on that chain. Only a
 *  wallet that rejects a foreign-chain transaction gets one
 *  switch-and-retry. Returns the transaction hash. */
export async function sendStepTransaction(
  chain: Chain,
  tx: QuoteStepTx,
  account: Address,
  connector?: Connector | null,
): Promise<string> {
  if (!connector) {
    throw new Error("Wallet is not ready. Reconnect and try again.");
  }
  const provider = (await connector.getProvider()) as {
    request: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
  };
  const txParams = {
    chainId: `0x${chain.id.toString(16)}`,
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
    value: `0x${BigInt(tx.value || "0").toString(16)}`,
  };
  try {
    return (await provider.request({
      method: "eth_sendTransaction",
      params: [txParams],
    })) as string;
  } catch (err) {
    const code = (err as { code?: number })?.code;
    const message = err instanceof Error ? err.message.toLowerCase() : "";
    const chainMismatch =
      code !== 4001 &&
      (message.includes("chain") || code === 4902 || code === -32602);
    if (!chainMismatch) throw err;
    await provider.request({
      method: "wallet_switchEthereumChain",
      params: [{ chainId: txParams.chainId }],
    });
    return (await provider.request({
      method: "eth_sendTransaction",
      params: [txParams],
    })) as string;
  }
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
