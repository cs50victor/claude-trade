#!/usr/bin/env python
# /// script
# requires-python = ">=3.10"
# dependencies = [
#     "claude-code-sdk",
#     "selenium",
#     "beautifulsoup4",
#     "browser-cookie3",
#     "python-dotenv",
#     "anyio",
#     "requests",
#     "openai-agents>=0.1.0"
# ]
# ///

from typing import List, Dict, Optional
from datetime import datetime, timezone
from subprocess import Popen
import subprocess
import requests
import asyncio
import logging
import anyio
import json
import time
import os

from claude_code_sdk import (
    query,
    ClaudeCodeOptions,
    AssistantMessage,
    UserMessage,
    SystemMessage,
    ResultMessage,
    TextBlock,
    ToolUseBlock
)
from prompts import SYSTEM_MESSAGE
from selenium import webdriver
from dotenv import load_dotenv
from bs4 import BeautifulSoup
import browser_cookie3

logging.basicConfig(level=logging.INFO)
# logging.getLogger("mcp").setLevel(logging.DEBUG)

load_dotenv()
SLEEP_TIME_MINS = 15
ERROR_SLEEP_TIME_MINS = 1.5
ETHERSCAN_API_KEY = os.environ["ETHERSCAN_API_KEY"]
COINMARKETCAP_API_KEY = os.environ["COINMARKETCAP_API_KEY"]

# Coinbase Advanced Trade API
COINBASE_CDP_API_KEY = os.environ["COINBASE_CDP_API_KEY"]
COINBASE_CDP_API_SECRET = os.environ["COINBASE_CDP_API_SECRET"]
MAX_TURNS = 100

# Global variable to track MCP server process
mcp_server_process: Optional[Popen[bytes]] = None

async def get_mcp_tool_names():
    from agents.mcp import MCPServer, MCPServerStdio, MCPServerStreamableHttp
    
    time_mcp = MCPServerStdio(
        cache_tools_list=True,
        params={"command": "uvx", "args": ["mcp-server-time"]},
    )
    
    ether_mcp = MCPServerStdio(
        cache_tools_list=True,
        params={
            "command": "/usr/local/bin/etherscan-mcp-server",
            "args": [],
            "env": {
                "ETHERSCAN_API_KEY": ETHERSCAN_API_KEY
            }
        },
    )
    cmc_mcp = MCPServerStdio(
        cache_tools_list=True,
        params={
            "command": "npx",
            "args": ["-y",  "@shinzolabs/coinmarketcap-mcp"],
            "env": {
                "COINMARKETCAP_API_KEY": COINMARKETCAP_API_KEY,
                "SUBSCRIPTION_LEVEL": "Startup"
            }
        },
    )

    # Use HTTP server instead of stdio to avoid the KqueueSelector bug
    agentKit_mcp = MCPServerStreamableHttp(
        params={"url": "http://localhost:3333/mcp"},
        cache_tools_list=True,
    )

    all_mcp_tools = []
    async with time_mcp as time, ether_mcp as ether, cmc_mcp as cmc, agentKit_mcp as agentKit:
        tools = await time.list_tools()
        all_mcp_tools.extend([f"mcp__time__{t.name}" for t in tools])
        tools = await ether.list_tools()
        all_mcp_tools.extend([f"mcp__etherscan__{t.name}" for t in tools])
        tools = await cmc.list_tools()
        # mcp__coinmarketcap
        all_mcp_tools.extend([f"mcp__coinmarketcap__{t.name}" for t in tools])
        tools = await agentKit.list_tools()
        # mcp__agentKit
        all_mcp_tools.extend([f"mcp__agentKit__{t.name}" for t in tools])
    return all_mcp_tools

def parse_gainers_from_dom(driver) -> List[Dict[str, str]]:
    html = driver.page_source
    soup = BeautifulSoup(html, "html.parser")

    rows = soup.find_all(
        "tr", class_="cds-tableRow-trq0d55 cds-tableRowHover-t1gd5xs5"
    )

    gainers_data: List[Dict[str, str]] = []

    for row in rows:
        # Extract name and symbol
        name_div = row.find(
            "div",
            class_="cds-typographyResets-t6muwls cds-headline-h4steop cds-foreground-f1v7bdxr cds-transition-t1qvlahm cds-start-s1u0g7ow cds-truncate-tpurrmi",
        )
        symbol_p = row.find(
            "p",
            class_="cds-typographyResets-t6muwls cds-body-bwup3gq cds-foregroundMuted-flk4pe3 cds-transition-t1qvlahm cds-start-s1u0g7ow",
        )

        # Extract price
        price_p = row.find(
            "p",
            class_="cds-typographyResets-t6muwls cds-body-bwup3gq cds-foreground-f1v7bdxr cds-transition-t1qvlahm cds-start-s1u0g7ow",
        )

        # Extract percentage gain
        gain_span = row.find(
            "span",
            class_="cds-typographyResets-t6muwls cds-body-bwup3gq cds-positive-p1x0cdyx cds-transition-t1qvlahm cds-start-s1u0g7ow cds-truncate-tpurrmi",
        )

        if name_div and symbol_p and price_p and gain_span:
            gainers_data.append(
                {
                    "name": name_div.text.strip(),
                    "symbol": symbol_p.text.strip(),
                    "price": price_p.text.strip(),
                    "gain": gain_span.text.strip().replace("↗ ", ""),
                }
            )

    print(json.dumps(gainers_data[:5], indent=2))
    print("\n" + "=" * 80 + "\n")
    print(f"\nAnalyzing {len(gainers_data)} gainers...")
    return gainers_data

async def start_mcp_http_server():
    """Start the HTTP MCP server in the background"""
    # Check if server is already running
    try:
        response = requests.get("http://localhost:3333/mcp", timeout=1)
        if response.status_code < 500:
            print("[CB AgentKit HTTP] Server already running")
            return
    except:
        pass

    # Start the server
    env = os.environ.copy()
    env.update({
        "CDP_API_KEY_ID": os.environ["COINBASE_CDP_API_KEY"],
        "CDP_API_KEY_SECRET": os.environ["COINBASE_CDP_API_SECRET"],
        "CDP_WALLET_SECRET": os.environ["CDP_WALLET_SECRET"],
        "QUANT_WALLET_ADDRESS": os.environ["QUANT_WALLET_ADDRESS"],
        "NETWORK_ID": os.environ.get("NETWORK_ID", "base-mainnet"),
    })

    # Start the HTTP server in the background
    global mcp_server_process
    mcp_server_process = subprocess.Popen(
        ["bun", "./mcp_server_http.ts"],
        env=env
    )

    # Wait for server to start
    print("[CB AgentKit HTTP] Starting HTTP server...")
    time.sleep(5)

def display_message(msg):
    """Standardized message display function.

    - UserMessage: "User: <content>"
    - AssistantMessage: "Claude: <content>"
    - SystemMessage: ignored
    - ResultMessage: "Result ended" + cost if available
    """
    # ANSI color codes
    USER_COLOR = "\033[94m"  # Blue
    CLAUDE_COLOR = "\033[92m"  # Green
    TOOL_COLOR = "\033[93m"  # Yellow
    TOOL_RESULT_COLOR = "\033[96m"  # Cyan
    ERROR_COLOR = "\033[91m"  # Red
    RESET_COLOR = "\033[0m"

    if isinstance(msg, UserMessage):
        for block in msg.content:
            if isinstance(block, TextBlock):
                print(f"{USER_COLOR}User:{RESET_COLOR} {block.text}")
            if isinstance(block, ToolUseBlock):
                print(f"\t{TOOL_COLOR}- Tool ({block.name}):{RESET_COLOR} {block.input}")
            if hasattr(block, 'content') and isinstance(block, dict) and block.get('type') == 'tool_result':
                is_error = block.get('is_error') if hasattr(block, 'get') else False
                if is_error:
                    print(f"\t{ERROR_COLOR}- Tool Result:\n\nis_error:{is_error}\n\n{block.content}{RESET_COLOR}")
                else:
                    print(f"\t{TOOL_RESULT_COLOR}- Tool Result:\n\nis_error:{is_error}\n\n{block.content}{RESET_COLOR}")
            else:
                print(f"{USER_COLOR}User:{RESET_COLOR} {block}")
    elif isinstance(msg, AssistantMessage):
        for block in msg.content:
            if isinstance(block, TextBlock):
                print(f"{CLAUDE_COLOR}Claude:{RESET_COLOR} {block.text}")
            if isinstance(block, ToolUseBlock):
                print(f"\t{TOOL_COLOR}- Tool ({block.name}):{RESET_COLOR} {block.input}")
    elif isinstance(msg, SystemMessage):
        # Ignore system messages
        pass
    elif isinstance(msg, ResultMessage):
        print("Result ended")

async def trade(gainers_data: List[Dict]):
    """Execute trading using Claude Code SDK"""
    # Start the HTTP server first
    await start_mcp_http_server()

    wallet_address = os.environ["QUANT_WALLET_ADDRESS"]

    # Prepare the prompt with gainers data
    prompt = f"""Your wallet address is: {wallet_address}
Network: base-mainnet (primary), ethereum-mainnet (fallback)
Chain ID: 8453 (Base), 1 (Ethereum Mainnet)
YOUR WALLET HOLD MULTIPLE BALANCES ON DIFFERENT NETWORKS. 
PLEASE CHECK ALL YOUR NETWORKS NOT JUST BASE. ALSO CHECK YOUR ETH / USDC / etc BALANCES ON THE ETHEREUM NETWORK.

IMPORTANT MULTI-NETWORK TRADING STRATEGY:
1. Start with Base network (base-mainnet) as it has lower fees
2. If you encounter "Insufficient liquidity" error on Base, immediately retry the same trade on Ethereum mainnet by adding the network parameter: network="ethereum-mainnet"
3. Always check your ETH balance on the current network before trading
4. Use the AgentKit tools for trading with the network parameter when needed
5. If you have USDC and want ETH, swap your USDC to ETH then continue. <---- very important.

Note: Token contract addresses may differ between networks. Always verify the correct contract address for each network.

TRADING MEMORY INSTRUCTIONS:
- Before making any trades, use the Glob tool to find recent memory files in ./trading_memory directory
- Read 3-5 most recent memory files to learn from past trading sessions
- After completing trades, write a new memory file to ./trading_memory with format: <next_number>_<YYYYMMDD_HHMMSS>.md
- Include trade details, lessons learned, and strategy insights in the memory file

Here is the list of current tokens on the gainers table from coinbase:
{json.dumps(gainers_data, indent=2)}"""

    cwd = os.path.expanduser("~/dev/claude-trade")
    all_tools = [
        # Some Built-in Claude Code tools
        "WebSearch",
        "WebFetch",
        "Task",
        "Agent",
        "exit_plan_mode",
        "NotebookRead",
        "TodoRead",
        "TodoWrite",
        "Glob",
        "LS",
        # "Grep",
        "Read",
        "Write",
        # "Bash",
        # "Edit",
        # "MultiEdit"
    ]
    
    all_tools.extend(await get_mcp_tool_names())

    # Configure Claude Code options with MCP servers
    options = ClaudeCodeOptions(
        cwd=cwd,
        system_prompt=SYSTEM_MESSAGE,
        max_turns=MAX_TURNS,
        mcp_servers={
            "time": {
                "command": "uvx",
                "args": ["mcp-server-time"]
            },
            "etherscan": {
                "command": "/usr/local/bin/etherscan-mcp-server",
                "args": [],
                "env": {
                    "ETHERSCAN_API_KEY": ETHERSCAN_API_KEY
                }
            },
            "coinmarketcap": {
                "command": "npx",
                "args": ["-y", "@shinzolabs/coinmarketcap-mcp"],
                "env": {
                    "COINMARKETCAP_API_KEY": COINMARKETCAP_API_KEY,
                    "SUBSCRIPTION_LEVEL": "Startup"
                }
            },
            "agentKit": {
                "type": "http",
                "url": "http://localhost:3333/mcp"
            }
        },
        # Auto-accept file edits
        # permission_mode='acceptEdits',
        permission_mode='bypassPermissions',
        # Allow all the tools we need
        allowed_tools=all_tools
    )

    try:
        i = 0
        async for message in query(prompt=prompt, options=options):
            display_message(message)
    except Exception as e:
        print(f"Error during query: {e}")
        final_output = f"Error: {str(e)}\n"

async def main():
    print("Trading agent starting (Claude Code SDK)")
    safari_cookies = browser_cookie3.safari()
    driver = webdriver.Safari()
    driver.set_window_size(150, 150)

    for cookie in safari_cookies:
        if "coinbase.com" in cookie.domain:
            selenium_cookie = {
                "name": cookie.name,
                "value": cookie.value,
                "domain": cookie.domain,
            }
            driver.add_cookie(selenium_cookie)

    driver.get("https://www.coinbase.com/leaderboards")

    while True:
        driver.refresh()
        time.sleep(15)
        try:
            gainers_data = parse_gainers_from_dom(driver)
            await trade(gainers_data)
            time.sleep(60 * SLEEP_TIME_MINS)
        except KeyboardInterrupt:
            print("\nShutting down trading agent...")
            break
        except EOFError:
            break
        except Exception as e:
            print(f"Error occurred: {e}")
            # Continue running after errors
            time.sleep(60 * ERROR_SLEEP_TIME_MINS)

def cleanup():
    """Cleanup function to stop MCP server"""
    global mcp_server_process
    if isinstance(mcp_server_process, Popen):
        print("\nStopping MCP server...")
        try:
            mcp_server_process.terminate()
            mcp_server_process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            mcp_server_process.kill()

if __name__ == "__main__":
    # [DO NOT DELETE CAN BE USED FOR TESTING LATER]
    # all_mcp_tools = anyio.run(get_mcp_tool_names)
    # print("all_mcp_tools", all_mcp_tools)
    # exit()
    try:
        anyio.run(main)
    finally:
        cleanup()
