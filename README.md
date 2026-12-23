# Leash

[![Leash CI](https://github.com/xoqoniy/orbitguard/actions/workflows/ci.yml/badge.svg)](https://github.com/xoqoniy/orbitguard/actions/workflows/ci.yml)

Give your AI agent a spending leash, not your treasury key. A post-quantum treasury and bounded AI agent spending vault built for Stellar Protocol 30 ("Bell").

- **Live Public App (GitHub Pages):** https://xoqoniy.github.io/orbitguard/
- **Demo Video (2 min live Testnet walkthrough):** https://youtu.be/GlIr2c4is5E
- **Live Testnet Contract (Stellar Expert):** https://stellar.expert/explorer/testnet/contract/CC32WT7L55WGLJFHN6A3L3U5AZVPOG34L4VNNBJL6TGKGVEVLQ73M4PW

## Architecture

```mermaid
flowchart LR
  Owner["Human Owner\n(ML-DSA-44 Post-Quantum Key)"] -->|"Policy / Allowlist / Freeze / Rotate\n(NIST FIPS 204 + Anti-Replay Nonce)"| Vault["Leash Soroban Contract\nProtocol 30 ml_dsa_44_verify"]
  Agent["Autonomous AI Agent\n(Ed25519 Session Key)"] -->|"agent_pay(merchant, amount, memo)"| Vault
  Vault -->|"Enforces per-tx cap, 24h budget,\nexpiry, pause, allowlist"| Merchant["Allowlisted Merchants\n(SAC XLM / USDC)"]
```

## Why Leash (Threat Model & Comparison)

Teams giving autonomous AI agents payment access on Stellar face two problems: handing an agent an unrestricted signing key is unsafe, while long-lived treasury keys should be protected against future quantum attacks.

| Approach | Bounded Per-Tx & 24h Caps | Merchant Allowlist | Instant Freeze | Post-Quantum Owner Key (Protocol 30) |
| --- | :---: | :---: | :---: | :---: |
| Raw Ed25519 Agent Hot Wallet | No | No | No | No |
| Standard Stellar Multisig | Manual per tx | No | Manual | No |
| **Leash (Protocol 30)** | **Yes (on-chain)** | **Yes (on-chain)** | **Yes (1 tx)** | **Yes (native `ml_dsa_44_verify`)** |

## What it does

Leash separates long-term ownership from day-to-day agent execution inside one Soroban smart contract (`contracts/orbitguard/src/lib.rs`):

1. **Post-quantum owner authority (Protocol 30 ML-DSA-44):** Every privileged action (`set_agent_policy`, `set_merchant`, `set_paused`, `owner_withdraw`, `rotate_pq_key`) is verified natively on-chain via Stellar Protocol 30's `env.crypto().ml_dsa_44_verify` host function (NIST FIPS 204, 1,312-byte public key, 2,420-byte signature, domain-separated context `orbitguard:v1`, and monotonic anti-replay nonce bound to the contract address).
2. **Bounded autonomous agent payments (`agent_pay`):** An AI agent signs normal Ed25519 Soroban transactions (`agent.require_auth()`) to transfer Stellar Asset Contract (SAC) tokens only within strict on-chain limits:
   - Per-transaction cap (`max_per_tx`)
   - Rolling 24-hour daily budget (`daily_limit`, resets automatically on ledger timestamp)
   - Explicit merchant allowlist (`is_merchant_allowed`)
   - Policy expiration timestamp (`expires_at`)
   - Emergency pause switch (`paused`) controlled by the ML-DSA-44 owner key
3. **Drop-in AI Agent SDK (`sdk/orbitguard-agent.mjs`):** Exposes `OrbitGuardAgentClient` and `ORBITGUARD_TOOL_SCHEMA` (compatible with OpenAI function calling, Anthropic tool use, and MCP servers) with structured parsing of all 12 on-chain contract error codes.
4. **Live Public Dashboard (`docs/index.html` & `app/`):** Connects directly to Stellar Testnet Protocol 30 RPC (`https://soroban-testnet.stellar.org`), supports 1-click real Testnet XLM deposits via Friendbot, live Soroban VM policy & ML-DSA-44 rejection simulation, and in-browser ML-DSA-44 signing/tamper verification.

## Live Stellar Testnet deployment (Protocol 30)

- **Live Public Dashboard:** [https://xoqoniy.github.io/orbitguard/](https://xoqoniy.github.io/orbitguard/)
- **Network:** Stellar Testnet (`protocolVersion: 30`)
- **Contract ID:** [`CC32WT7L55WGLJFHN6A3L3U5AZVPOG34L4VNNBJL6TGKGVEVLQ73M4PW`](https://stellar.expert/explorer/testnet/contract/CC32WT7L55WGLJFHN6A3L3U5AZVPOG34L4VNNBJL6TGKGVEVLQ73M4PW)
- **Wasm Hash:** `86c08c7d9b942bbe2afce34b466f799701a95ca6c2d7d7d7b565f58c8bcf18b4` (`16,198` bytes optimized)
- **Token (Native XLM SAC):** `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`
- **Owner Post-Quantum Key:** ML-DSA-44 (NIST FIPS 204), `sha256:e8ce3d0662f6b1ec...`

### Verified on-chain transactions

| Step | Ledger | Transaction Hash |
| --- | ---: | --- |
| Contract deploy | #6395088 | [`2a95201aa2ebf1730dd032edeb439597eecc21d53e10373f80a11da144c79e5b`](https://stellar.expert/explorer/testnet/tx/2a95201aa2ebf1730dd032edeb439597eecc21d53e10373f80a11da144c79e5b) |
| `init` (ML-DSA-44 pubkey) | #6395089 | [`b426c3b050617e79387e8961a7744833f2ba671b578bc6c66bccd51be47922e4`](https://stellar.expert/explorer/testnet/tx/b426c3b050617e79387e8961a7744833f2ba671b578bc6c66bccd51be47922e4) |
| Fund vault (500 XLM) | #6395090 | [`c63d6106c73377e9502c247747d348d6d57e33635899c92fdea988598e718d19`](https://stellar.expert/explorer/testnet/tx/c63d6106c73377e9502c247747d348d6d57e33635899c92fdea988598e718d19) |
| `set_merchant` (ML-DSA-44 verified) | #6395091 | [`9728eb9ce67cbedc9dee92340b79772da9863570a9a096b19394612349d73e65`](https://stellar.expert/explorer/testnet/tx/9728eb9ce67cbedc9dee92340b79772da9863570a9a096b19394612349d73e65) |
| `set_agent_policy` (ML-DSA-44 verified) | #6395092 | [`bb642347cb57d7d85943bb9b6cf2b658856d2b24fc31b60539915bd98f9191e5`](https://stellar.expert/explorer/testnet/tx/bb642347cb57d7d85943bb9b6cf2b658856d2b24fc31b60539915bd98f9191e5) |
| `agent_pay` (15 XLM to merchant) | #6395093 | [`573b115902a53976885cc2aabb72a1e50fc9d323e8bee2175ae6891e6aef66ba`](https://stellar.expert/explorer/testnet/tx/573b115902a53976885cc2aabb72a1e50fc9d323e8bee2175ae6891e6aef66ba) |
| `set_paused(true)` (ML-DSA-44 verified) | #6395094 | [`a486c3501d5e7f513f9e40c30a4a240f4bde735205734d316cbc7fd8aa53d51b`](https://stellar.expert/explorer/testnet/tx/a486c3501d5e7f513f9e40c30a4a240f4bde735205734d316cbc7fd8aa53d51b) |
| `set_paused(false)` (ML-DSA-44 verified) | #6395095 | [`51a6b66361d91f0440b9b63879e10c013dfae43591c40e438e9a45406eeaca8b`](https://stellar.expert/explorer/testnet/tx/51a6b66361d91f0440b9b63879e10c013dfae43591c40e438e9a45406eeaca8b) |

## How to run

Requires Node.js 22+ (for the dashboard and verification scripts) and optionally Rust + Stellar CLI 30.x (if rebuilding/redeploying the contract).

### 1. Try the live hosted app (zero setup)

Open [https://xoqoniy.github.io/orbitguard/](https://xoqoniy.github.io/orbitguard/).

### 2. Start the local Testnet dashboard (one command)

```sh
npm install && npm run dev
```

Open `http://localhost:3000`. Without `.env.local`, the dashboard runs in read-only mode against the live deployed Stellar Testnet contract in `deployment.json`.

### 3. Verify live on-chain state from the CLI

```sh
npm run verify:testnet
```

### 4. Run Soroban contract unit tests and rebuild Wasm

```sh
cargo test
stellar contract build
```

All 10 Rust unit tests pass, covering real NIST FIPS 204 ML-DSA-44 signing and verification (`ml_dsa_44_verify`), tamper/replay rejection, double-init rejection, invalid policy and zero/negative amount checks, rolling 24-hour budget resets, per-tx caps, merchant allowlist and revocation, agent deactivation, expiry, emergency pause, owner withdrawal, and key rotation (verifying the rotated-out key is rejected).

### 5. Deploy your own fresh Testnet instance (enables local interactive owner signing)

```sh
npm run deploy:testnet
npm run dev
```

## AI Agent Integration (`sdk/orbitguard-agent.mjs`)

```js
import { OrbitGuardAgentClient, ORBITGUARD_TOOL_SCHEMA } from './sdk/orbitguard-agent.mjs';

const client = new OrbitGuardAgentClient({
  contractId: 'CC32WT7L55WGLJFHN6A3L3U5AZVPOG34L4VNNBJL6TGKGVEVLQ73M4PW',
  agentSecret: process.env.ORBITGUARD_AGENT_SECRET,
});

const result = await client.pay({
  merchant: 'GBQXDO6YEL7KXMOMHYGQHVVHH33BTNUZSEZ7ZVYMHKNGQLEF3HKVAMXJ',
  amountXlm: 10,
  memo: 'inference_api',
});
```

## Honest status and limitations

- All contract code, unit tests, Testnet transactions, and live browser RPC calls are real and unmocked.
- In local interactive mode, ML-DSA-44 signing runs on the local Node server (`app/server.mjs`) using `.env.local` Testnet demo keys rather than a browser hardware wallet, since standard browser extensions do not yet expose NIST FIPS 204 ML-DSA-44 signing APIs.
- The contract manages one SAC token per vault instance (native XLM on Testnet, configurable at `init` to any SAC such as USDC/EURC).

## Repository layout

- `contracts/orbitguard/src/lib.rs` - Soroban Protocol 30 smart contract
- `contracts/orbitguard/src/test.rs` - 10 Rust unit tests with real ML-DSA-44 signatures
- `sdk/orbitguard-agent.mjs` - Drop-in AI Agent SDK and OpenAI/MCP tool schema
- `docs/` - Self-hosted live GitHub Pages dashboard (`index.html`, `stellar-sdk.min.js`, `ml-dsa.bundle.js`)
- `scripts/` - Canonical payload builder, ML-DSA-44 signer, Testnet deployer, and live verifier
- `app/` - Local Node dashboard server (`npm run dev`)
- `.github/workflows/ci.yml` - Automated CI for Rust unit tests, Wasm build, and live Testnet verification
- `deployment.json` - Public Testnet contract ID, addresses, and verified transaction hashes
