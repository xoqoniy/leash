import fs from 'node:fs';
import path from 'node:path';
import {
  createRpcServer,
  formatXlm,
  readContract,
  scAddress,
} from './stellar-client.mjs';

const ROOT = path.resolve(process.cwd());
const deployment = JSON.parse(fs.readFileSync(path.join(ROOT, 'deployment.json'), 'utf8'));

async function main() {
  const server = createRpcServer();
  const [ledger, config, balance, policy, remaining, allowed] = await Promise.all([
    server.getLatestLedger(),
    readContract(server, deployment.contractId, 'get_config'),
    readContract(server, deployment.contractId, 'get_balance'),
    readContract(server, deployment.contractId, 'get_policy', [scAddress(deployment.agentPublic)]),
    readContract(server, deployment.contractId, 'get_remaining_daily_budget', [scAddress(deployment.agentPublic)]),
    readContract(server, deployment.contractId, 'is_merchant_allowed', [scAddress(deployment.merchantPublic)]),
  ]);

  console.log('=== OrbitGuard Live Stellar Testnet Verification ===');
  console.log(`RPC Protocol Version:   ${ledger.protocolVersion} (Ledger #${ledger.sequence})`);
  console.log(`Contract ID:            ${deployment.contractId}`);
  console.log(`Token (XLM SAC):        ${config.token}`);
  console.log(`Vault Balance:          ${formatXlm(balance)} XLM`);
  console.log(`Total Agent Spend:      ${formatXlm(config.total_spent)} XLM (${config.tx_count} txs)`);
  console.log(`Owner PQ Key:           ${deployment.pqAlgorithm} (sha256:${deployment.pqFingerprint}...)`);
  console.log(`Owner Nonce:            ${config.nonce}`);
  console.log(`Vault Paused:           ${config.paused}`);
  console.log(`Merchant Allowlisted:   ${allowed} (${deployment.merchantPublic})`);
  console.log(`Agent Per-Tx Cap:       ${formatXlm(policy.max_per_tx)} XLM`);
  console.log(`Agent Daily Limit:      ${formatXlm(policy.daily_limit)} XLM`);
  console.log(`Remaining 24h Budget:   ${formatXlm(remaining)} XLM`);
  console.log(`Stellar Expert:         https://stellar.expert/explorer/testnet/contract/${deployment.contractId}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
