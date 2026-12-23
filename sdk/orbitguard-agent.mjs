import { Keypair } from '@stellar/stellar-sdk';
import {
  STROOPS_PER_XLM,
  createRpcServer,
  formatXlm,
  invokeContract,
  readContract,
  scAddress,
  scI128,
  scSymbol,
} from '../scripts/stellar-client.mjs';

export const ORBITGUARD_ERRORS = {
  1: 'AlreadyInitialized',
  2: 'NotInitialized',
  3: 'VaultPaused',
  4: 'InvalidAmount',
  5: 'InvalidLimit',
  6: 'MerchantNotAllowed',
  7: 'AgentNotAuthorized',
  8: 'PolicyExpired',
  9: 'ExceedsPerTxLimit',
  10: 'ExceedsDailyLimit',
  11: 'MathOverflow',
};

/**
 * Drop-in tool schema for OpenAI function calling, Anthropic tool use, or MCP servers.
 */
export const ORBITGUARD_TOOL_SCHEMA = {
  name: 'orbitguard_pay',
  description:
    'Execute a bounded XLM payment from an OrbitGuard quantum-safe Soroban treasury to an allowlisted merchant.',
  parameters: {
    type: 'object',
    properties: {
      merchant: {
        type: 'string',
        description: 'Stellar G... address of an on-chain allowlisted merchant.',
      },
      amountXlm: {
        type: 'number',
        description: 'Amount in XLM to transfer (must be within per-tx cap and rolling 24h budget).',
      },
      memo: {
        type: 'string',
        description: 'Short Soroban symbol memo (e.g. inference_api, gpu_job).',
      },
    },
    required: ['merchant', 'amountXlm', 'memo'],
  },
};

export function parseOrbitGuardError(err) {
  const msg = String(err?.message || err || '');
  const match = /Error\(Contract,\s*#(\d+)\)/.exec(msg);
  if (!match) return { code: null, name: 'UnknownError', message: msg };
  const code = Number(match[1]);
  return {
    code,
    name: ORBITGUARD_ERRORS[code] || 'ContractError',
    message: msg,
  };
}

/**
 * Lightweight client for autonomous AI agents spending from an OrbitGuard vault.
 */
export class OrbitGuardAgentClient {
  constructor({ contractId, agentPublic, agentSecret = null, rpcServer = null }) {
    this.contractId = contractId;
    this.agentKeypair = agentSecret ? Keypair.fromSecret(agentSecret) : null;
    this.agentPublic = agentPublic || this.agentKeypair?.publicKey();
    this.server = rpcServer || createRpcServer();
  }

  async getStatus() {
    const [config, balance, policy, remaining] = await Promise.all([
      readContract(this.server, this.contractId, 'get_config'),
      readContract(this.server, this.contractId, 'get_balance'),
      readContract(this.server, this.contractId, 'get_policy', [scAddress(this.agentPublic)]),
      readContract(this.server, this.contractId, 'get_remaining_daily_budget', [
        scAddress(this.agentPublic),
      ]),
    ]);

    return {
      paused: Boolean(config.paused),
      nonce: Number(config.nonce),
      vaultBalanceXlm: formatXlm(balance),
      remainingDailyXlm: formatXlm(remaining),
      maxPerTxXlm: policy ? formatXlm(policy.max_per_tx) : '0',
      dailyLimitXlm: policy ? formatXlm(policy.daily_limit) : '0',
      active: Boolean(policy?.active),
    };
  }

  async checkMerchant(merchantAddress) {
    return Boolean(
      await readContract(this.server, this.contractId, 'is_merchant_allowed', [
        scAddress(merchantAddress),
      ])
    );
  }

  async pay({ merchant, amountXlm, memo = 'agent_pay' }) {
    if (!this.agentKeypair) {
      throw new Error('agentSecret is required to sign live agent_pay transactions.');
    }
    const stroops = BigInt(Math.round(Number(amountXlm) * Number(STROOPS_PER_XLM)));
    try {
      const tx = await invokeContract(this.server, this.agentKeypair, this.contractId, 'agent_pay', [
        scAddress(this.agentPublic),
        scAddress(merchant),
        scI128(stroops),
        scSymbol(memo.replace(/[^a-zA-Z0-9_]/g, '').slice(0, 24) || 'agent_pay'),
      ]);
      return {
        ok: true,
        hash: tx.hash,
        ledger: tx.ledger,
        remainingDailyXlm: formatXlm(tx.retval),
      };
    } catch (err) {
      return {
        ok: false,
        error: parseOrbitGuardError(err),
      };
    }
  }
}
