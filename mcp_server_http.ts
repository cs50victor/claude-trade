#!/usr/bin/env bun
import "reflect-metadata";
import {
  AgentKit,
  CdpEvmWalletProvider,
  walletActionProvider,
  erc20ActionProvider,
  erc721ActionProvider,
  // NOTICE: this version has a bug so we create ours
  // cdpApiActionProvider,
  CdpSolanaWalletProvider,
  splActionProvider,
  ActionProvider,
  WalletProvider,
  CreateAction,
  isWalletProviderWithClient,
  RequestFaucetFundsV2Schema,
  type Network,
} from "@coinbase/agentkit";

import { CdpClient } from "@coinbase/cdp-sdk";
import { getMcpTools } from "@coinbase/agentkit-model-context-protocol";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import * as dotenv from "dotenv";
import { $ } from "bun";
import { Address, Coinbase } from "@coinbase/coinbase-sdk";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import express from "express";
import { randomUUID } from "node:crypto";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { ethers } from "ethers";
import { AlphaRouter, SwapType } from "@uniswap/smart-order-router";
import { Token, CurrencyAmount, TradeType, Percent } from "@uniswap/sdk-core";
import { z } from "zod";
import { SwapRouter } from "@uniswap/v3-sdk";
import { zodToJsonSchema } from "zod-to-json-schema";
import { base } from "viem/chains";
import { createPublicClient, encodeFunctionData, erc20Abi, formatEther, http } from "viem";

const { parseUnits, formatUnits } = ethers.utils;
dotenv.config();

// legacy: const apiKeyName = process.env.COINBASE_CDP_API_KEY;
const apiKeyName = process.env.CDP_API_KEY_ID;
// legacy: const privateKey = process.env.COINBASE_CDP_API_SECRET;
const privateKey = process.env.CDP_API_KEY_SECRET;
const COINBASE_CDP_API_SECRET = process.env.COINBASE_CDP_API_SECRET;
// "CDP_WALLET_SECRET",
const CDP_WALLET_SECRET = process.env.CDP_WALLET_SECRET;
const QUANT_WALLET_ADDRESS = process.env.QUANT_WALLET_ADDRESS;
const NETWORK_ID = process.env?.NETWORK_ID ?? "base-mainnet";
const INFURA_KEY = process.env.INFURA_KEY;
// Permit2 contract address is the same across all networks
const PERMIT2_ADDRESS:  `0x${string}` = "0x000000000022D473030F116dDEE9F6B43aC78BA3";

// Creat
if (
  // !INFURA_KEY ||
  !apiKeyName ||
  !privateKey ||
  !COINBASE_CDP_API_SECRET ||
  !CDP_WALLET_SECRET ||
  !QUANT_WALLET_ADDRESS ||
  !NETWORK_ID
) {
  throw new Error("ENVS NOT SET");
}

const MCP_VERSION = "0.1.0";
const MCP_SERVER_NAME = "[CB AgentKit HTTP]";
const MCP_PORT = 3333;

// Store transports by session ID
const transports: Record<string, StreamableHTTPServerTransport> = {};

// Create a viem public client for transaction monitoring
const publicClient = createPublicClient({
  chain: base,
  transport: http(),
});

function isEvmWalletProvider(
  walletProvider: CdpEvmWalletProvider,
): walletProvider is CdpEvmWalletProvider {
  return walletProvider instanceof CdpEvmWalletProvider;
}

function isSolanaWalletProvider(
  walletProvider: CdpEvmWalletProvider | CdpSolanaWalletProvider,
): walletProvider is CdpSolanaWalletProvider {
  return walletProvider instanceof CdpSolanaWalletProvider;
}

const SwapSchema = z.object({
    tokenContractAddressToSell: z.string(),
    tokenContractAddressToBuy: z.string(),
    tokenToBuyAmount: z.string(),
    network: z.string().optional(),
    fallback_to_uniswap: z.boolean().optional(),
});

async function executeUniswapSwap(
  walletProvider: CdpEvmWalletProvider,
  fromToken: string,
  toToken: string,
  amount: string,
  network: string
): Promise<string> {
  console.log("[Uniswap Fallback] Starting swap...");
  console.log(`From: ${fromToken}, To: ${toToken}, Amount: ${amount}`);
  
  // Use the wallet secret from environment variable
  const privateKey = CDP_WALLET_SECRET;
  
  if (!privateKey) {
    throw new Error("CDP_WALLET_SECRET not found in environment");
  }
  
  // Setup provider based on network
  const chainId = network === "base" ? 8453 : 1;
  const providerNetwork = network === "base" ? "base" : "homestead";
  
  const provider = new ethers.providers.InfuraProvider(
    providerNetwork,
    INFURA_KEY
  );
  
  const signer = new ethers.Wallet(privateKey, provider);
  
  const router = new AlphaRouter({
    chainId: chainId,
    provider: provider,
  });

  const getTokenDecimals = async (tokenAddress: string): Promise<number> => {
    try {
      const tokenContract = new ethers.Contract(
        tokenAddress,
        ['function decimals() view returns (uint8)'],
        provider
      );
      return await tokenContract.decimals();
    } catch (e) {
      // Default decimals based on common tokens
      if (tokenAddress.toLowerCase() === "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913") {
        return 6; // USDC on Base
      }
      return 18; // Default for most tokens
    }
  };

  const [decimalsIn, decimalsOut] = await Promise.all([
    getTokenDecimals(fromToken),
    getTokenDecimals(toToken)
  ]);

  console.log(`Token decimals - From: ${decimalsIn}, To: ${decimalsOut}`);

  // Create token instances
  const tokenIn = new Token(
    chainId,
    fromToken as `0x${string}`,
    decimalsIn,
    "FROM",
    "FromToken"
  );
  
  const tokenOut = new Token(
    chainId,
    toToken as `0x${string}`,
    decimalsOut,
    "TO",
    "ToToken"
  );

  // Create amount
  const amountIn = CurrencyAmount.fromRawAmount(tokenIn, amount);

  console.log("[Uniswap Fallback] Getting route...");
  
  const route = await router.route(
    amountIn,
    tokenOut,
    TradeType.EXACT_INPUT,
    {
      recipient: walletProvider.getAddress(),
      // 1% slippage
      slippageTolerance: new Percent(1, 100), 
      deadline: Math.floor(Date.now() / 1000) + 60 * 5, // 5 minutes
      type: SwapType.SWAP_ROUTER_02,
    }
  );

  if (!route) {
    throw new Error("No Uniswap route found for this token pair");
  }
  
  if (!route.methodParameters) {
    throw new Error("Route found but no swap parameters available - likely insufficient liquidity");
  }

  console.log(`[Uniswap Fallback] Route found. Estimated gas: ${route.estimatedGasUsed.toString()}`);
  console.log(`[Uniswap Fallback] Quote: ${route.quote.toFixed()}`);

  const tokenContract = new ethers.Contract(
    fromToken,
    ['function allowance(address,address) view returns (uint256)', 
     'function approve(address,uint256) returns (bool)'],
    signer
  );

  const routerAddress = route.methodParameters.to;
  const currentAllowance = await tokenContract.allowance(walletProvider.getAddress(), routerAddress);
  
  if (currentAllowance.lt(amount)) {
    console.log("[Uniswap Fallback] Approving token...");
    const approveTx = await tokenContract.approve(routerAddress, ethers.constants.MaxUint256);
    await approveTx.wait();
    console.log("[Uniswap Fallback] Token approved");
  }

  console.log("[Uniswap Fallback] Executing swap transaction...");
  const tx = await signer.sendTransaction({
    to: route.methodParameters.to,
    data: route.methodParameters.calldata,
    value: route.methodParameters.value,
    gasLimit: route.estimatedGasUsed.mul(150).div(100), // Add 50% buffer
    gasPrice: route.gasPriceWei,
  });

  console.log(`[Uniswap Fallback] Transaction sent: ${tx.hash}`);
  const receipt = await tx.wait();
  
  console.log(`[Uniswap Fallback] Transaction confirmed in block ${receipt.blockNumber}`);
  return tx.hash;
}

export class CdpApiActionProvider extends ActionProvider<WalletProvider> {
  constructor() {
    super("cdp_api", []);
  }

  /**
   * Swaps tokens using the CDP client.
   *
   * @param walletProvider - The wallet provider to perform the swap with.
   * @param args - The input arguments for the swap action.
   * @returns A confirmation message with transaction details.
   */
  @CreateAction({
    name: "swap",
    description: `This tool swaps tokens using the CDP API. It requires the token CONTRACT ADDRESSES, not token names.
   IMPORTANT:
   - The tokenContractAddressToBuy must be an asset that is listed on Coinbase
   - Always verify token contract addresses from OFFICIAL sources only: Coinbase official documentation or CoinMarketCap
   - NEVER use addresses from random websites or guess addresses
   - Double-check addresses before executing swaps to avoid loss of funds

   FALLBACK TO UNISWAP:
   - Set fallback_to_uniswap: true to automatically try Uniswap if CDP swap fails
   - Uses the same wallet and tokens, no additional setup required
   - Helpful when CDP has liquidity issues or routing problems
   - Both swaps use 1% slippage tolerance
   - This is a Decentralized Exchange (DEX) so ALWAYS send small amounts first to make sure nothing is wrong before sending larger amounts.

   AMOUNT PARAMETER EXPLAINED:
   The amount must be specified in the token's smallest unit (atomic units):
   - For ETH/WETH: Use wei (1 ETH = 1,000,000,000,000,000,000 wei or 10^18 wei)
   - For USDC: Use the smallest unit based on 6 decimals (1 USDC = 1,000,000 or 10^6)
   - For USDT: Use the smallest unit based on 6 decimals (1 USDT = 1,000,000 or 10^6)
   - For tokens with 18 decimals: 1 token = 10^18 smallest units
   - For tokens with 6 decimals: 1 token = 10^6 smallest units

   AMOUNT EXAMPLES:
   - 1 WETH = "1000000000000000000" (18 zeros)
   - 0.5 WETH = "500000000000000000" (17 zeros after 5)
   - 0.01 WETH = "10000000000000000" (16 zeros after 1)
   - 100 USDC = "100000000" (100 followed by 6 zeros)
   - 50 USDC = "50000000" (50 followed by 6 zeros)
   - 1 USDC = "1000000" (1 followed by 6 zeros)
   - 0.50 USDC = "500000" (5 followed by 5 zeros)

   Swaps are currently supported on EVM networks like Base and Ethereum.
   Note: tokenContractAddressToSell and tokenContractAddressToBuy must be the token contract addresses (0x...), NOT token symbols like "eth" or "usdc"`,
    schema: SwapSchema,
  })
  async swap(
    walletProvider: WalletProvider,
    args: z.infer<typeof SwapSchema>,
  ): Promise<string> {
    const network = walletProvider.getNetwork();
    const networkId = network.networkId!;

    if (!isWalletProviderWithClient(walletProvider)) {
      throw new Error("Wallet provider is not a CDP Wallet Provider.");
    }
    if (network.protocolFamily !== "evm"){
      throw new Error("Swap is currently only supported on EVM networks.");
    }
    const cdpClient = walletProvider.getClient();
    
    const cdpNetwork = this.#getCdpSdkNetwork(args.network ?? networkId);
    try {

      // Get the account for the wallet address
      const account = await cdpClient.evm.getAccount({
        address: walletProvider.getAddress() as `0x${string}`,
      });

      // * const { transactionHash } = await account.swap({
      // *   network: "base",
      // *   toToken: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", // USDC
      // *   fromToken: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", // WETH
      // *   // The amount to send in atomic units of the token.
      // *   fromAmount: BigInt("1000000000000000000"), // 1 WETH in wei
      // * });

      // Execute swap using the all-in-one pattern
      const swapResult = await account.swap({
        network: cdpNetwork as any,
        fromToken: args.tokenContractAddressToSell as `0x${string}`,
        toToken: args.tokenContractAddressToBuy as `0x${string}`,
        fromAmount: BigInt(args.tokenToBuyAmount),
        // 1% slippage tolerance
        slippageBps: 100,
      });

      return `Successfully swapped ${args.tokenToBuyAmount} ${args.tokenContractAddressToSell.toUpperCase()} to ${args.tokenContractAddressToBuy.toUpperCase()}. Transaction hash: ${swapResult.transactionHash} on network ${cdpNetwork}. Raw: ${JSON.stringify(swapResult)}`;
    } catch (error) {
      let errorString = error as unknown as string;
      console.warn("error instanceof Error >>", error instanceof Error)
      console.warn(" typeof of error ", typeof error)
      if (error instanceof Error) {
        errorString = error.message;
        console.warn("error", error)
      }
      let try_again_message = "";
      let recept1 = "", recept2 = "";
      if (errorString.includes("permit") || errorString.includes("approve")){
        try_again_message = "Please try again 1 last time. the tokens have been Permit 2 approved."
        try {
          let [recept1, recept2] = await Promise.all(
            [
              approveTokenAllowance(
                cdpClient,
                  walletProvider.getAddress() as `0x${string}`,
                  args.tokenContractAddressToBuy as `0x${string}`,
                  PERMIT2_ADDRESS,
                   cdpNetwork
              ),
              approveTokenAllowance(
                cdpClient,
                  walletProvider.getAddress() as `0x${string}`,
                  args.tokenContractAddressToSell as `0x${string}`,
                  PERMIT2_ADDRESS,
                   cdpNetwork
              )
            ]
          )
        }catch (e){
          console.error("Error while approving tokens:", e);
        }
      }
      // Check if we should fallback to Uniswap
      if (args.fallback_to_uniswap) {
        try {
          console.log("[CDP] Swap failed, attempting Uniswap fallback...");
          const swapDetails = await executeUniswapSwap(
            walletProvider as CdpEvmWalletProvider,
            args.tokenContractAddressToSell,
            args.tokenContractAddressToBuy,
            args.tokenToBuyAmount,
            cdpNetwork
          );
          return `Successfully swapped ${args.tokenToBuyAmount} via Uniswap fallback. Transaction Details: ${swapDetails} on network ${cdpNetwork}`;
        } catch (uniswapError) {
          console.error("[Uniswap Fallback] Failed:", uniswapError);
          throw new Error(`Both CDP and Uniswap swaps failed. CDP Error: ${errorString}. Uniswap Error: ${uniswapError}`);
        }
      }
      
      throw new Error(`Swap failed: ${errorString} on network ${cdpNetwork}. ${try_again_message}. ${recept1} ${recept2}`);
    }
  }

  /**
   * Checks if the Cdp action provider supports the given network.
   *
   * NOTE: Network scoping is done at the action implementation level
   *
   * @param _ - The network to check.
   * @returns True if the Cdp action provider supports the network, false otherwise.
   */
  supportsNetwork = (_: Network) => true;

  /**
   * Converts the internal network ID to the format expected by the CDP SDK.
   *
   * @param networkId - The network ID to convert
   * @returns The network ID in CDP SDK format
   * @throws Error if the network is not supported
   */
  #getCdpSdkNetwork(networkId: string): string {
    switch (networkId) {
      case "base-sepolia":
        return "base-sepolia";
      case "base-mainnet":
        return "base";
      case "ethereum-sepolia":
        return "ethereum-sepolia";
      case "ethereum-mainnet":
        return "ethereum";
      default:
        return networkId; // For other networks, use as-is
    }
  }
}

const cdpApiActionProvider = () => new CdpApiActionProvider();

export async function main() {
  console.error("[CB AgentKit HTTP] Starting HTTP MCP server...");

  let apiKeySecret = COINBASE_CDP_API_SECRET?.replace(/\\n/g, "\n");
  if (apiKeySecret && apiKeySecret.includes("BEGIN EC PRIVATE KEY")) {
    // Convert EC key to PKCS8 format using openssl
    const result =
      await $`echo ${apiKeySecret} | openssl pkcs8 -topk8 -nocrypt -in /dev/stdin -outform PEM`.quiet();
    if (result.exitCode === 0) {
      apiKeySecret = result.stdout.toString();
    } else {
      throw new Error(`Failed to convert EC key to PKCS8: ${result.stderr}`);
    }
  }

  const config = {
    apiKeyId: apiKeyName,
    apiKeySecret: apiKeySecret,
    walletSecret: CDP_WALLET_SECRET?.replace(/\\n/g, "\n"),
    address: QUANT_WALLET_ADDRESS as `0x${string}` | undefined,
    networkId: NETWORK_ID,
  };

  const walletProvider = await CdpEvmWalletProvider.configureWithWallet(config);

  const actionProviders = [
    walletActionProvider(),
    cdpApiActionProvider(),
    ...(isEvmWalletProvider(walletProvider)
      ? [
          // wethActionProvider(),
          // erc20ActionProvider(),
          // erc721ActionProvider(),
          // x402ActionProvider(),
        ]
      : isSolanaWalletProvider(walletProvider)
        ? [splActionProvider()]
        : []),
  ];

  const agentKit = await AgentKit.from({
    walletProvider,
    actionProviders,
  });

  const { tools, toolHandler } = await getMcpTools(agentKit);

  // Create MCP server
  const createServer = (walletProvider: CdpEvmWalletProvider) => {
    const server = new Server(
      {
        name: `${MCP_SERVER_NAME} MCP Server`,
        version: MCP_VERSION,
      },
      {
        capabilities: {
          tools: {},
        },
      },
    );

    Coinbase.configure({
      apiKeyName: apiKeyName!,
      privateKey: privateKey!,
      source: `${MCP_SERVER_NAME} MCP`,
      sourceVersion: MCP_VERSION,
    });

    server.setRequestHandler(ListToolsRequestSchema, async () => {
      console.error("[CB AgentKit HTTP] Received ListToolsRequest");
      return {
        tools,
      };
    });

    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      try {
        console.error(
          "[CB AgentKit HTTP] Received CallToolRequest:",
          request.params.name,
        );
        console.error(
          "[CB AgentKit HTTP] Tool arguments:",
          JSON.stringify(request.params.arguments, null, 2),
        );
        return toolHandler(request.params.name, request.params.arguments);
      } catch (error) {
        throw new Error(`Tool ${request.params.name} failed: ${error}`);
      }
    });

    return server;
  };

  // Create Express app
  const app = express();
  app.use(express.json());

  // MCP POST endpoint
  app.post("/mcp", async (req, res) => {
    const sessionId = req.headers["mcp-session-id"] as string;

    if (sessionId) {
      console.error(`[CB AgentKit HTTP] Request for session: ${sessionId}`);
    }

    try {
      let transport: StreamableHTTPServerTransport;

      if (sessionId && transports[sessionId]) {
        // Reuse existing transport
        transport = transports[sessionId];
      } else if (!sessionId && isInitializeRequest(req.body)) {
        // New initialization request
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (sessionId) => {
            console.error(
              `[CB AgentKit HTTP] Session initialized: ${sessionId}`,
            );
            transports[sessionId] = transport;
          },
        });

        // Set up onclose handler
        transport.onclose = () => {
          const sid = transport.sessionId;
          if (sid && transports[sid]) {
            console.error(`[CB AgentKit HTTP] Session closed: ${sid}`);
            delete transports[sid];
          }
        };

        // Connect transport to MCP server
        const server = createServer(walletProvider);
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
        return;
      } else {
        // Invalid request
        res.status(400).json({
          jsonrpc: "2.0",
          error: {
            code: -32000,
            message: "Bad Request: No valid session ID provided",
          },
          id: null,
        });
        return;
      }

      // Handle request with existing transport
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error("[CB AgentKit HTTP] Error:", error);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: {
            code: -32603,
            message: "Internal server error",
          },
          id: null,
        });
      }
    }
  });

  // MCP GET endpoint for SSE streams
  app.get("/mcp", async (req, res) => {
    const sessionId = req.headers["mcp-session-id"] as string;

    if (!sessionId || !transports[sessionId]) {
      res.status(400).send("Invalid or missing session ID");
      return;
    }

    console.error(`[CB AgentKit HTTP] SSE stream for session: ${sessionId}`);
    const transport = transports[sessionId];
    await transport.handleRequest(req, res);
  });

  // MCP DELETE endpoint for session termination
  app.delete("/mcp", async (req, res) => {
    const sessionId = req.headers["mcp-session-id"] as string;

    if (!sessionId || !transports[sessionId]) {
      res.status(400).send("Invalid or missing session ID");
      return;
    }

    console.error(`[CB AgentKit HTTP] Terminating session: ${sessionId}`);
    const transport = transports[sessionId];
    await transport.handleRequest(req, res);
  });

  // Start server
  app.listen(MCP_PORT, () => {
    console.error(
      `[CB AgentKit HTTP] Server listening on http://localhost:${MCP_PORT}/mcp`,
    );
  });

  // Handle shutdown
  process.on("SIGINT", async () => {
    console.error("[CB AgentKit HTTP] Shutting down...");
    for (const sessionId in transports) {
      try {
        await transports[sessionId]?.close();
        delete transports[sessionId];
      } catch (error) {
        console.error(
          `[CB AgentKit HTTP] Error closing session ${sessionId}:`,
          error,
        );
      }
    }
    process.exit(0);
  });
}

async function _getAllowance(
  owner:  `0x${string}`,
  token:  `0x${string}`,
): Promise<bigint> {
  console.log(`\nChecking allowance for  (${token}) to Permit2 contract...`);

  try {
    const allowance = await publicClient.readContract({
      address: token,
      abi: erc20Abi,
      functionName: 'allowance',
      args: [owner, PERMIT2_ADDRESS]
    });

    console.log(`Current allowance: ${formatEther(allowance)}`);
    return allowance;
  } catch (error) {
    console.error("Error checking allowance:", error);
    return BigInt(0);
  }
}

async function approveTokenAllowance(
  cdp: CdpClient,
  ownerAddress: `0x${string}`,
  tokenAddress: `0x${string}`,
  spenderAddress:  `0x${string}`,
  network: string,
) {
  console.log(`\nApproving token allowance for ${tokenAddress} to spender ${spenderAddress}`);

  // Encode the approve function call
  const data = encodeFunctionData({
    abi: erc20Abi,
    functionName: 'approve',
    args: [spenderAddress, BigInt(1e30)]
  });

  // Send the approve transaction
  const txResult = await cdp.evm.sendTransaction({
    address: ownerAddress,
    network: network as any,
    transaction: {
      to: tokenAddress,
      data,
      value: BigInt(0),
    },
  });


  // Wait for approval transaction to be confirmed
  const receipt = await publicClient.waitForTransactionReceipt({
    hash: txResult.transactionHash,
  });

  console.log(`Approval transaction hash: ${txResult.transactionHash}`);
  console.log(`Approval confirmed in block ${receipt.blockNumber} ✅`);
  const newB = await _getAllowance(ownerAddress,tokenAddress)
  console.log(`New Approval balance - ${newB}`);
  return receipt;
}

main().catch((error) => {
  console.error("[CB AgentKit HTTP] Fatal error:", error);
  process.exit(1);
});
