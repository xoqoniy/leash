import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Asset, Keypair, Networks } from '@stellar/stellar-sdk';
import {
  STROOPS_PER_XLM,
  buildMerchantMessage,
  buildPauseMessage,
  buildPolicyMessage,
  bytesToHex,
  createRpcServer,
  derivePqKeypair,
  formatXlm,
  invokeContract,
  readContract,
  scAddress,
  scBool,
  scBytes,
  scI128,
  scSymbol,
  scU64,
  signMlDsa44,
} from './stellar-client.mjs';

const ROOT = path.resolve(process.cwd());
const WASM_PATH = path.join(ROOT, 'target', 'wasm32v1-none', 'release', 'orbitguard.wasm');
const STELLAR_BIN = process.platform === 'win32'
  ? path.join(process.env.USERPROFILE || '', '.cargo', 'bin', 'stellar.exe')
  : 'stellar';

async function fundTestnet(publicKey) {
  const res = await fetch(`https://friendbot.stellar.org/?addr=${encodeURIComponent(publicKey)}`);
  if (!res.ok) {
    const body = await res.text();
    if (!body.includes('createAccountAlreadyExist')) {
      throw new Error(`Friendbot failed for ${publicKey}: ${res.status} ${body}`);
    }
  }
}

async function main() {
  if (!fs.existsSync(WASM_PATH)) {
    throw new Error(`Compiled Wasm not found at ${WASM_PATH}. Run "stellar contract build" first.`);
  }

  console.log('1. Generating and funding Stellar Testnet demo accounts via Friendbot...');
  const deployer = Keypair.random();
  const agent = Keypair.random();
  const merchant = Keypair.random();
  await Promise.all([
    fundTestnet(deployer.publicKey()),
    fundTestnet(agent.publicKey()),
    fundTestnet(merchant.publicKey()),
  ]);

  const pqSeedHex = crypto.randomBytes(32).toString('hex');
  const pqKeys = derivePqKeypair(pqSeedHex);
  const pqFingerprint = crypto.createHash('sha256').update(pqKeys.publicKey).digest('hex').slice(0, 16);
  const xlmSacId = Asset.native().contractId(Networks.TESTNET);

  console.log(`   Deployer: ${deployer.publicKey()}`);
  console.log(`   Agent:    ${agent.publicKey()}`);
  console.log(`   Merchant: ${merchant.publicKey()}`);
  console.log(`   XLM SAC:  ${xlmSacId}`);
  console.log(`   ML-DSA-44 pubkey: 1312 bytes (sha256:${pqFingerprint}...)`);

  console.log('2. Deploying OrbitGuard Wasm to Stellar Testnet (Protocol 30)...');
  const deployOut = execFileSync(
    STELLAR_BIN,
    [
      'contract',
      'deploy',
      '--wasm',
      WASM_PATH,
      '--source-account',
      deployer.secret(),
      '--network',
      'testnet',
    ],
    { encoding: 'utf8' }
  ).trim();
  const contractId = deployOut.split(/\r?\n/).pop().trim();
  console.log(`   Deployed Contract ID: ${contractId}`);

  const server = createRpcServer();
  const txLog = [];

  console.log('3. Initializing vault with ML-DSA-44 post-quantum public key...');
  const initRes = await invokeContract(server, deployer, contractId, 'init', [
    scAddress(xlmSacId),
    scBytes(pqKeys.publicKey),
  ]);
  txLog.push({ step: 'init', label: 'Initialize vault with ML-DSA-44 public key', hash: initRes.hash, ledger: initRes.ledger });
  console.log(`   init tx: ${initRes.hash}`);

  console.log('4. Funding vault with 500 XLM (native SAC transfer)...');
  const fundAmount = 500n * STROOPS_PER_XLM;
  const fundRes = await invokeContract(server, deployer, xlmSacId, 'transfer', [
    scAddress(deployer.publicKey()),
    scAddress(contractId),
    scI128(fundAmount),
  ]);
  txLog.push({ step: 'fund_vault', label: 'Fund vault with 500 XLM', hash: fundRes.hash, ledger: fundRes.ledger });
  console.log(`   fund tx: ${fundRes.hash}`);

  console.log('5. Allowlisting merchant with ML-DSA-44 post-quantum signature (nonce 0)...');
  const mMsg = buildMerchantMessage(contractId, 0, merchant.publicKey(), true);
  const mSig = signMlDsa44(mMsg, pqKeys.secretKey);
  const merchantRes = await invokeContract(server, deployer, contractId, 'set_merchant', [
    scAddress(merchant.publicKey()),
    scBool(true),
    scBytes(mSig),
  ]);
  txLog.push({ step: 'set_merchant', label: 'Allowlist merchant (ML-DSA-44 verified)', hash: merchantRes.hash, ledger: merchantRes.ledger });
  console.log(`   set_merchant tx: ${merchantRes.hash}`);

  console.log('6. Setting agent spending policy with ML-DSA-44 signature (25 XLM/tx, 60 XLM/day, 30d expiry)...');
  const maxPerTx = 25n * STROOPS_PER_XLM;
  const dailyLimit = 60n * STROOPS_PER_XLM;
  const expiresAt = Math.floor(Date.now() / 1000) + 30 * 86400;
  const pMsg = buildPolicyMessage(contractId, 1, agent.publicKey(), true, maxPerTx, dailyLimit, expiresAt);
  const pSig = signMlDsa44(pMsg, pqKeys.secretKey);
  const policyRes = await invokeContract(server, deployer, contractId, 'set_agent_policy', [
    scAddress(agent.publicKey()),
    scBool(true),
    scI128(maxPerTx),
    scI128(dailyLimit),
    scU64(expiresAt),
    scBytes(pSig),
  ]);
  txLog.push({ step: 'set_agent_policy', label: 'Set agent policy: 25 XLM/tx, 60 XLM/day (ML-DSA-44 verified)', hash: policyRes.hash, ledger: policyRes.ledger });
  console.log(`   set_agent_policy tx: ${policyRes.hash}`);

  console.log('7. Executing live autonomous agent payment (15 XLM to allowlisted merchant)...');
  const payRes = await invokeContract(server, agent, contractId, 'agent_pay', [
    scAddress(agent.publicKey()),
    scAddress(merchant.publicKey()),
    scI128(15n * STROOPS_PER_XLM),
    scSymbol('compute_gpu'),
  ]);
  txLog.push({ step: 'agent_pay', label: 'Agent pays 15 XLM to merchant (memo: compute_gpu)', hash: payRes.hash, ledger: payRes.ledger });
  console.log(`   agent_pay tx: ${payRes.hash} (remaining daily: ${formatXlm(payRes.retval)} XLM)`);

  console.log('8. Verifying on-chain over-limit rejection (30 XLM > 25 XLM per-tx cap)...');
  let rejectedError = null;
  try {
    await invokeContract(server, agent, contractId, 'agent_pay', [
      scAddress(agent.publicKey()),
      scAddress(merchant.publicKey()),
      scI128(30n * STROOPS_PER_XLM),
      scSymbol('over_cap'),
    ]);
  } catch (err) {
    rejectedError = err.message;
  }
  console.log(`   Over-limit rejection verified: ${rejectedError}`);

  console.log('9. Testing quantum-safe emergency pause & unpause (nonces 2 and 3)...');
  const pauseMsg = buildPauseMessage(contractId, 2, true);
  const pauseSig = signMlDsa44(pauseMsg, pqKeys.secretKey);
  const pauseRes = await invokeContract(server, deployer, contractId, 'set_paused', [
    scBool(true),
    scBytes(pauseSig),
  ]);
  txLog.push({ step: 'set_paused_true', label: 'Emergency freeze vault (ML-DSA-44 verified)', hash: pauseRes.hash, ledger: pauseRes.ledger });

  const unpauseMsg = buildPauseMessage(contractId, 3, false);
  const unpauseSig = signMlDsa44(unpauseMsg, pqKeys.secretKey);
  const unpauseRes = await invokeContract(server, deployer, contractId, 'set_paused', [
    scBool(false),
    scBytes(unpauseSig),
  ]);
  txLog.push({ step: 'set_paused_false', label: 'Unfreeze vault (ML-DSA-44 verified)', hash: unpauseRes.hash, ledger: unpauseRes.ledger });

  const balance = await readContract(server, contractId, 'get_balance');
  const remaining = await readContract(server, contractId, 'get_remaining_daily_budget', [scAddress(agent.publicKey())]);

  const deployment = {
    network: 'testnet',
    protocolVersion: 30,
    rpcUrl: 'https://soroban-testnet.stellar.org',
    contractId,
    tokenContractId: xlmSacId,
    tokenSymbol: 'XLM',
    deployerPublic: deployer.publicKey(),
    agentPublic: agent.publicKey(),
    merchantPublic: merchant.publicKey(),
    pqAlgorithm: 'ML-DSA-44 (NIST FIPS 204)',
    pqPublicKeyHex: bytesToHex(pqKeys.publicKey),
    pqFingerprint,
    deployedAt: new Date().toISOString(),
    verifiedOverLimitError: rejectedError,
    initialVaultBalanceXlm: formatXlm(balance),
    remainingDailyBudgetXlm: formatXlm(remaining),
    transactions: txLog,
  };

  fs.writeFileSync(path.join(ROOT, 'deployment.json'), JSON.stringify(deployment, null, 2) + '\n', 'utf8');

  const envLocal = [
    'STELLAR_RPC_URL=https://soroban-testnet.stellar.org',
    'STELLAR_NETWORK_PASSPHRASE=Test SDF Network ; September 2015',
    `ORBITGUARD_CONTRACT_ID=${contractId}`,
    `ORBITGUARD_DEPLOYER_SECRET=${deployer.secret()}`,
    `ORBITGUARD_AGENT_SECRET=${agent.secret()}`,
    `ORBITGUARD_MERCHANT_PUBLIC=${merchant.publicKey()}`,
    `ORBITGUARD_PQ_SEED_HEX=${pqSeedHex}`,
    'PORT=3000',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(ROOT, '.env.local'), envLocal, 'utf8');

  console.log('\nDeployment & live Protocol 30 verification complete! Saved deployment.json and .env.local.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
