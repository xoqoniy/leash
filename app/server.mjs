import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Keypair } from '@stellar/stellar-sdk';
import {
  STROOPS_PER_XLM,
  buildPauseMessage,
  buildPolicyMessage,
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
} from '../scripts/stellar-client.mjs';

const ROOT = path.resolve(process.cwd());
const PUBLIC_DIR = path.join(ROOT, 'app', 'public');
const DEPLOYMENT_PATH = path.join(ROOT, 'deployment.json');

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (!process.env[key]) process.env[key] = val;
  }
}

loadEnvFile(path.join(ROOT, '.env.local'));
loadEnvFile(path.join(ROOT, '.env'));

const deployment = fs.existsSync(DEPLOYMENT_PATH)
  ? JSON.parse(fs.readFileSync(DEPLOYMENT_PATH, 'utf8'))
  : null;

const CONTRACT_ID = process.env.ORBITGUARD_CONTRACT_ID || deployment?.contractId;
const AGENT_PUBLIC = process.env.ORBITGUARD_AGENT_SECRET
  ? Keypair.fromSecret(process.env.ORBITGUARD_AGENT_SECRET).publicKey()
  : deployment?.agentPublic;
const MERCHANT_PUBLIC = process.env.ORBITGUARD_MERCHANT_PUBLIC || deployment?.merchantPublic;

const server = createRpcServer();
const liveEvents = [...(deployment?.transactions || [])];

function hasSignerKeys() {
  return Boolean(
    process.env.ORBITGUARD_DEPLOYER_SECRET &&
    process.env.ORBITGUARD_AGENT_SECRET &&
    process.env.ORBITGUARD_PQ_SEED_HEX
  );
}

async function fetchLiveState() {
  if (!CONTRACT_ID) {
    return { configured: false, error: 'No contract deployed yet. Run npm run deploy:testnet.' };
  }

  const [config, balance, policy, remaining, merchantAllowed, ledger] = await Promise.all([
    readContract(server, CONTRACT_ID, 'get_config'),
    readContract(server, CONTRACT_ID, 'get_balance'),
    AGENT_PUBLIC ? readContract(server, CONTRACT_ID, 'get_policy', [scAddress(AGENT_PUBLIC)]) : null,
    AGENT_PUBLIC ? readContract(server, CONTRACT_ID, 'get_remaining_daily_budget', [scAddress(AGENT_PUBLIC)]) : 0n,
    MERCHANT_PUBLIC ? readContract(server, CONTRACT_ID, 'is_merchant_allowed', [scAddress(MERCHANT_PUBLIC)]) : false,
    server.getLatestLedger(),
  ]);

  return {
    configured: true,
    interactiveEnabled: hasSignerKeys(),
    network: 'testnet',
    protocolVersion: ledger.protocolVersion,
    latestLedger: ledger.sequence,
    contractId: CONTRACT_ID,
    tokenContractId: String(config.token),
    pqAlgorithm: 'ML-DSA-44 (NIST FIPS 204)',
    pqFingerprint: deployment?.pqFingerprint || '',
    nonce: Number(config.nonce),
    paused: Boolean(config.paused),
    balanceXlm: formatXlm(balance),
    totalSpentXlm: formatXlm(config.total_spent),
    txCount: Number(config.tx_count),
    agentPublic: AGENT_PUBLIC,
    merchantPublic: MERCHANT_PUBLIC,
    merchantAllowed: Boolean(merchantAllowed),
    policy: policy
      ? {
          active: Boolean(policy.active),
          maxPerTxXlm: formatXlm(policy.max_per_tx),
          dailyLimitXlm: formatXlm(policy.daily_limit),
          spentInWindowXlm: formatXlm(policy.spent_in_window),
          remainingDailyXlm: formatXlm(remaining),
          windowStart: Number(policy.window_start),
          expiresAt: Number(policy.expires_at),
        }
      : null,
    transactions: liveEvents,
  };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 100_000) reject(new Error('Body too large'));
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

const httpServer = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://localhost');

    if (req.method === 'GET' && url.pathname === '/api/state') {
      const state = await fetchLiveState();
      return sendJson(res, 200, state);
    }

    if (req.method === 'POST' && url.pathname === '/api/agent-pay') {
      if (!hasSignerKeys()) {
        return sendJson(res, 400, { error: 'Testnet signer keys not configured in .env.local (read-only mode).' });
      }
      const body = await readJsonBody(req);
      const amountXlm = Number(body.amountXlm || 0);
      const memo = String(body.memo || 'api_call').replace(/[^a-zA-Z0-9_]/g, '').slice(0, 16) || 'api_call';
      if (!(amountXlm > 0)) {
        return sendJson(res, 400, { error: 'Amount must be positive.' });
      }
      const stroops = BigInt(Math.round(amountXlm * 1e7));
      const agentKp = Keypair.fromSecret(process.env.ORBITGUARD_AGENT_SECRET);
      const targetMerchant = body.merchant || MERCHANT_PUBLIC;
      const result = await invokeContract(server, agentKp, CONTRACT_ID, 'agent_pay', [
        scAddress(agentKp.publicKey()),
        scAddress(targetMerchant),
        scI128(stroops),
        scSymbol(memo),
      ]);
      const entry = {
        step: 'agent_pay',
        label: `Agent paid ${amountXlm} XLM (memo: ${memo})`,
        hash: result.hash,
        ledger: result.ledger,
      };
      liveEvents.unshift(entry);
      return sendJson(res, 200, { ok: true, tx: entry, remainingDailyXlm: formatXlm(result.retval) });
    }

    if (req.method === 'POST' && url.pathname === '/api/toggle-pause') {
      if (!hasSignerKeys()) {
        return sendJson(res, 400, { error: 'Testnet signer keys not configured in .env.local (read-only mode).' });
      }
      const body = await readJsonBody(req);
      const paused = Boolean(body.paused);
      const deployerKp = Keypair.fromSecret(process.env.ORBITGUARD_DEPLOYER_SECRET);
      const pqKeys = derivePqKeypair(process.env.ORBITGUARD_PQ_SEED_HEX);
      const nonce = await readContract(server, CONTRACT_ID, 'get_nonce');
      const msg = buildPauseMessage(CONTRACT_ID, nonce, paused);
      const sig = signMlDsa44(msg, pqKeys.secretKey);
      const result = await invokeContract(server, deployerKp, CONTRACT_ID, 'set_paused', [
        scBool(paused),
        scBytes(sig),
      ]);
      const entry = {
        step: paused ? 'set_paused_true' : 'set_paused_false',
        label: paused ? 'ML-DSA-44 emergency freeze activated' : 'ML-DSA-44 vault unfrozen',
        hash: result.hash,
        ledger: result.ledger,
      };
      liveEvents.unshift(entry);
      return sendJson(res, 200, { ok: true, tx: entry });
    }

    if (req.method === 'POST' && url.pathname === '/api/update-policy') {
      if (!hasSignerKeys()) {
        return sendJson(res, 400, { error: 'Testnet signer keys not configured in .env.local (read-only mode).' });
      }
      const body = await readJsonBody(req);
      const maxPerTxXlm = Number(body.maxPerTxXlm || 25);
      const dailyLimitXlm = Number(body.dailyLimitXlm || 60);
      if (maxPerTxXlm <= 0 || dailyLimitXlm <= 0 || maxPerTxXlm > dailyLimitXlm) {
        return sendJson(res, 400, { error: 'Limits must be positive and maxPerTx <= dailyLimit.' });
      }
      const deployerKp = Keypair.fromSecret(process.env.ORBITGUARD_DEPLOYER_SECRET);
      const pqKeys = derivePqKeypair(process.env.ORBITGUARD_PQ_SEED_HEX);
      const nonce = await readContract(server, CONTRACT_ID, 'get_nonce');
      const expiresAt = Math.floor(Date.now() / 1000) + 30 * 86400;
      const maxPerTx = BigInt(Math.round(maxPerTxXlm * 1e7));
      const dailyLimit = BigInt(Math.round(dailyLimitXlm * 1e7));
      const msg = buildPolicyMessage(CONTRACT_ID, nonce, AGENT_PUBLIC, true, maxPerTx, dailyLimit, expiresAt);
      const sig = signMlDsa44(msg, pqKeys.secretKey);
      const result = await invokeContract(server, deployerKp, CONTRACT_ID, 'set_agent_policy', [
        scAddress(AGENT_PUBLIC),
        scBool(true),
        scI128(maxPerTx),
        scI128(dailyLimit),
        scU64(expiresAt),
        scBytes(sig),
      ]);
      const entry = {
        step: 'set_agent_policy',
        label: `ML-DSA-44 policy updated: ${maxPerTxXlm} XLM/tx, ${dailyLimitXlm} XLM/day`,
        hash: result.hash,
        ledger: result.ledger,
      };
      liveEvents.unshift(entry);
      return sendJson(res, 200, { ok: true, tx: entry });
    }

    // Serve static frontend
    const filePath = url.pathname === '/' ? path.join(PUBLIC_DIR, 'index.html') : path.join(PUBLIC_DIR, url.pathname);
    if (filePath.startsWith(PUBLIC_DIR) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      const ext = path.extname(filePath);
      const mime = ext === '.html' ? 'text/html; charset=utf-8' : ext === '.css' ? 'text/css' : 'application/javascript';
      res.writeHead(200, { 'Content-Type': mime });
      fs.createReadStream(filePath).pipe(res);
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  } catch (err) {
    sendJson(res, 500, { error: err.message || String(err) });
  }
});

const PORT = Number(process.env.PORT || 3000);
httpServer.listen(PORT, () => {
  console.log(`OrbitGuard live dashboard running at http://localhost:${PORT}`);
  if (CONTRACT_ID) {
    console.log(`Connected to Stellar Testnet contract: ${CONTRACT_ID}`);
  }
});
