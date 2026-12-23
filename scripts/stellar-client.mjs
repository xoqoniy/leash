import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';
import {
  Account,
  Address,
  Contract,
  Keypair,
  Networks,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';

export const RPC_URL =
  process.env.STELLAR_RPC_URL || 'https://soroban-testnet.stellar.org';
export const NETWORK_PASSPHRASE =
  process.env.STELLAR_NETWORK_PASSPHRASE || Networks.TESTNET;
export const ML_DSA_CONTEXT = new TextEncoder().encode('orbitguard:v1');
export const STROOPS_PER_XLM = 10_000_000n;

export function createRpcServer() {
  return new rpc.Server(RPC_URL);
}

export function hexToBytes(hex) {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToHex(bytes) {
  return Buffer.from(bytes).toString('hex');
}

export function derivePqKeypair(seedHex) {
  const seed = hexToBytes(seedHex);
  return ml_dsa44.keygen(seed);
}

export function signMlDsa44(messageBytes, secretKey) {
  return ml_dsa44.sign(messageBytes, secretKey, { context: ML_DSA_CONTEXT });
}

function u64Be(val) {
  const buf = new Uint8Array(8);
  const view = new DataView(buf.buffer);
  view.setBigUint64(0, BigInt(val), false);
  return buf;
}

function i128Be(val) {
  const bi = BigInt(val);
  const buf = new Uint8Array(16);
  let tmp = bi < 0n ? (1n << 128n) + bi : bi;
  for (let i = 15; i >= 0; i--) {
    buf[i] = Number(tmp & 0xffn);
    tmp >>= 8n;
  }
  return buf;
}

function concatBytes(...parts) {
  const total = parts.reduce((acc, p) => acc + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function utf8(str) {
  return new TextEncoder().encode(str);
}

export function buildPolicyMessage(
  contractId,
  nonce,
  agentAddress,
  active,
  maxPerTx,
  dailyLimit,
  expiresAt
) {
  return concatBytes(
    utf8(`ORBITGUARD:v1:${contractId}:SET_POLICY:`),
    u64Be(nonce),
    utf8(`:${agentAddress}`),
    new Uint8Array([active ? 1 : 0]),
    i128Be(maxPerTx),
    i128Be(dailyLimit),
    u64Be(expiresAt)
  );
}

export function buildMerchantMessage(contractId, nonce, merchantAddress, allowed) {
  return concatBytes(
    utf8(`ORBITGUARD:v1:${contractId}:SET_MERCHANT:`),
    u64Be(nonce),
    utf8(`:${merchantAddress}`),
    new Uint8Array([allowed ? 1 : 0])
  );
}

export function buildPauseMessage(contractId, nonce, paused) {
  return concatBytes(
    utf8(`ORBITGUARD:v1:${contractId}:SET_PAUSED:`),
    u64Be(nonce),
    new Uint8Array([paused ? 1 : 0])
  );
}

export function buildWithdrawMessage(contractId, nonce, recipientAddress, amount) {
  return concatBytes(
    utf8(`ORBITGUARD:v1:${contractId}:WITHDRAW:`),
    u64Be(nonce),
    utf8(`:${recipientAddress}`),
    i128Be(amount)
  );
}

export async function readContract(server, contractId, method, args = []) {
  const dummy = Keypair.random();
  const source = new Account(dummy.publicKey(), '0');
  const contract = new Contract(contractId);
  const tx = new TransactionBuilder(source, {
    fee: '100',
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(30)
    .build();

  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`Simulation failed for ${method}: ${sim.error}`);
  }
  if (!sim.result || !sim.result.retval) {
    return null;
  }
  return scValToNative(sim.result.retval);
}

export async function invokeContract(server, signerKeypair, contractId, method, args = []) {
  const account = await server.getAccount(signerKeypair.publicKey());
  const contract = new Contract(contractId);
  const tx = new TransactionBuilder(account, {
    fee: '100000',
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(60)
    .build();

  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(sim.error);
  }

  const prepared = rpc.assembleTransaction(tx, sim).build();
  prepared.sign(signerKeypair);
  const sendRes = await server.sendTransaction(prepared);
  if (sendRes.status === 'ERROR') {
    throw new Error(`sendTransaction error: ${JSON.stringify(sendRes.errorResult)}`);
  }

  const hash = sendRes.hash;
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    const status = await server.getTransaction(hash);
    if (status.status === 'SUCCESS') {
      const retval = status.returnValue ? scValToNative(status.returnValue) : null;
      return { hash, ledger: status.ledger, retval };
    }
    if (status.status === 'FAILED') {
      throw new Error(`Transaction ${hash} failed on-chain`);
    }
  }
  throw new Error(`Timed out waiting for transaction ${hash}`);
}

export function scAddress(addr) {
  return new Address(addr).toScVal();
}

export function scBytes(bytes) {
  return xdr.ScVal.scvBytes(Buffer.from(bytes));
}

export function scI128(val) {
  return nativeToScVal(BigInt(val), { type: 'i128' });
}

export function scU64(val) {
  return nativeToScVal(BigInt(val), { type: 'u64' });
}

export function scBool(val) {
  return nativeToScVal(Boolean(val), { type: 'bool' });
}

export function scSymbol(val) {
  return nativeToScVal(String(val), { type: 'symbol' });
}

export function formatXlm(stroops) {
  const bi = BigInt(stroops ?? 0);
  const whole = bi / STROOPS_PER_XLM;
  const frac = (bi < 0n ? -bi : bi) % STROOPS_PER_XLM;
  return `${whole}.${frac.toString().padStart(7, '0').replace(/0+$/, '') || '0'}`;
}
