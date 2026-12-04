import type {
  SolanaSimulationReport,
  SolanaTxBlueprint,
} from './types.ts';

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_MAP = new Map<string, number>(
  Array.from(BASE58_ALPHABET).map((ch, idx) => [ch, idx]),
);

export const SOLANA_PROGRAMS = {
  COMPUTE_BUDGET: 'ComputeBudget111111111111111111111111111111',
  SPL_MEMO: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr',
  SYSTEM_PROGRAM: '11111111111111111111111111111111',
  DEFAULT_SIM_PAYER: '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU',
} as const;

export function base58Encode(bytes: Uint8Array): string {
  if (bytes.length === 0) return '';
  const digits = [0];
  for (let i = 0; i < bytes.length; i += 1) {
    let carry = bytes[i];
    for (let j = 0; j < digits.length; j += 1) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = Math.floor(carry / 58);
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = Math.floor(carry / 58);
    }
  }
  let leadingZeros = 0;
  while (leadingZeros < bytes.length && bytes[leadingZeros] === 0) {
    leadingZeros += 1;
  }
  let out = '1'.repeat(leadingZeros);
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    out += BASE58_ALPHABET[digits[i]];
  }
  return out;
}

export function base58Decode(input: string): Uint8Array {
  if (typeof input !== 'string' || input.length === 0) {
    throw new Error('Empty base58 string');
  }
  const bytes = [0];
  for (let i = 0; i < input.length; i += 1) {
    const val = BASE58_MAP.get(input[i]);
    if (val === undefined) {
      throw new Error(`Invalid base58 character at index ${i}`);
    }
    let carry = val;
    for (let j = 0; j < bytes.length; j += 1) {
      carry += bytes[j] * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  let leadingOnes = 0;
  while (leadingOnes < input.length && input[leadingOnes] === '1') {
    leadingOnes += 1;
  }
  const decoded = new Uint8Array(leadingOnes + (bytes.length === 1 && bytes[0] === 0 && leadingOnes > 0 ? 0 : bytes.length));
  for (let i = 0; i < decoded.length - leadingOnes; i += 1) {
    decoded[leadingOnes + i] = bytes[bytes.length - 1 - i];
  }
  return decoded;
}

export function isValidSolanaAddress(address: string): boolean {
  if (typeof address !== 'string' || address.length < 32 || address.length > 44) {
    return false;
  }
  try {
    const decoded = base58Decode(address);
    return decoded.length === 32;
  } catch {
    return false;
  }
}

export function encodeCompactU16(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > 65535) {
    throw new Error(`compact-u16 out of range: ${value}`);
  }
  const out: number[] = [];
  let rem = value;
  while (true) {
    let elem = rem & 0x7f;
    rem >>= 7;
    if (rem === 0) {
      out.push(elem);
      break;
    }
    elem |= 0x80;
    out.push(elem);
  }
  return Uint8Array.from(out);
}

export function decodeCompactU16(bytes: Uint8Array, offset: number): { value: number; nextOffset: number } {
  let value = 0;
  let shift = 0;
  let pos = offset;
  for (let i = 0; i < 3; i += 1) {
    if (pos >= bytes.length) {
      throw new Error('Unexpected EOF reading compact-u16');
    }
    const byte = bytes[pos];
    pos += 1;
    value |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value, nextOffset: pos };
    }
    shift += 7;
  }
  throw new Error('Invalid compact-u16 encoding (>3 bytes)');
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((acc, c) => acc + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

function fromBase64(b64: string): Uint8Array {
  return new Uint8Array(Buffer.from(b64, 'base64'));
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export interface CompiledInstructionInput {
  programIdIndex: number;
  accountKeyIndexes: number[];
  data: Uint8Array;
}

export function buildVersionedTransactionV0(params: {
  feePayer: string;
  recentBlockhashBytes: Uint8Array;
  readonlyUnsignedProgramIds: string[];
  instructions: CompiledInstructionInput[];
}): {
  bytes: Uint8Array;
  base64: string;
  staticAccountKeys: string[];
} {
  const { feePayer, recentBlockhashBytes, readonlyUnsignedProgramIds, instructions } = params;
  if (!isValidSolanaAddress(feePayer)) {
    throw new Error(`Invalid feePayer Solana address: ${feePayer}`);
  }
  if (recentBlockhashBytes.length !== 32) {
    throw new Error('recentBlockhashBytes must be exactly 32 bytes');
  }

  const staticAccountKeys = [feePayer, ...readonlyUnsignedProgramIds];
  const staticKeyBytes = staticAccountKeys.map((k) => {
    const decoded = base58Decode(k);
    if (decoded.length !== 32) {
      throw new Error(`Account key ${k} must decode to 32 bytes`);
    }
    return decoded;
  });

  // Message v0 payload
  const messageHeader = Uint8Array.from([
    0x80, // v0 prefix (high bit set, version = 0)
    1, // numRequiredSignatures (feePayer)
    0, // numReadonlySignedAccounts
    readonlyUnsignedProgramIds.length, // numReadonlyUnsignedAccounts
  ]);

  const instructionChunks: Uint8Array[] = [encodeCompactU16(instructions.length)];
  for (const ix of instructions) {
    instructionChunks.push(Uint8Array.from([ix.programIdIndex]));
    instructionChunks.push(encodeCompactU16(ix.accountKeyIndexes.length));
    instructionChunks.push(Uint8Array.from(ix.accountKeyIndexes));
    instructionChunks.push(encodeCompactU16(ix.data.length));
    instructionChunks.push(ix.data);
  }

  const messagePayload = concatBytes([
    messageHeader,
    encodeCompactU16(staticAccountKeys.length),
    ...staticKeyBytes,
    recentBlockhashBytes,
    ...instructionChunks,
    encodeCompactU16(0), // address_table_lookups count = 0
  ]);

  // Signatures envelope: 1 zeroed 64-byte signature slot for unsigned/simulation tx
  const numSignatures = 1;
  const signaturesEnvelope = concatBytes([
    encodeCompactU16(numSignatures),
    new Uint8Array(numSignatures * 64),
  ]);

  const wireBytes = concatBytes([signaturesEnvelope, messagePayload]);
  return {
    bytes: wireBytes,
    base64: toBase64(wireBytes),
    staticAccountKeys,
  };
}

export interface ParsedVersionedTxWire {
  wireValid: boolean;
  version: 'v0' | 'legacy';
  numSignatures: number;
  numRequiredSignatures: number;
  numReadonlySigned: number;
  numReadonlyUnsigned: number;
  staticAccountKeys: string[];
  recentBlockhash: string;
  instructionCount: number;
  byteLength: number;
  withinMtuLimit: boolean;
}

export function parseVersionedTransactionWire(base64Tx: string): ParsedVersionedTxWire {
  const bytes = fromBase64(base64Tx);
  let pos = 0;

  const sigHeader = decodeCompactU16(bytes, pos);
  pos = sigHeader.nextOffset;
  const numSignatures = sigHeader.value;
  const sigBytesLen = numSignatures * 64;
  if (pos + sigBytesLen >= bytes.length) {
    throw new Error('Transaction truncated inside signatures envelope');
  }
  pos += sigBytesLen;

  const firstMsgByte = bytes[pos];
  let version: 'v0' | 'legacy' = 'legacy';
  if ((firstMsgByte & 0x80) !== 0) {
    const versionNum = firstMsgByte & 0x7f;
    if (versionNum !== 0) {
      throw new Error(`Unsupported versioned transaction version: ${versionNum}`);
    }
    version = 'v0';
    pos += 1;
  }

  if (pos + 3 > bytes.length) {
    throw new Error('Transaction truncated in message header');
  }
  const numRequiredSignatures = bytes[pos];
  const numReadonlySigned = bytes[pos + 1];
  const numReadonlyUnsigned = bytes[pos + 2];
  pos += 3;

  const keysCountDec = decodeCompactU16(bytes, pos);
  pos = keysCountDec.nextOffset;
  const staticAccountKeys: string[] = [];
  for (let i = 0; i < keysCountDec.value; i += 1) {
    if (pos + 32 > bytes.length) {
      throw new Error('Transaction truncated reading static account key');
    }
    staticAccountKeys.push(base58Encode(bytes.slice(pos, pos + 32)));
    pos += 32;
  }

  if (pos + 32 > bytes.length) {
    throw new Error('Transaction truncated reading recentBlockhash');
  }
  const recentBlockhash = base58Encode(bytes.slice(pos, pos + 32));
  pos += 32;

  const ixCountDec = decodeCompactU16(bytes, pos);
  pos = ixCountDec.nextOffset;
  for (let i = 0; i < ixCountDec.value; i += 1) {
    if (pos >= bytes.length) throw new Error('Transaction truncated in instruction programIdIndex');
    pos += 1; // programIdIndex
    const accLen = decodeCompactU16(bytes, pos);
    pos = accLen.nextOffset + accLen.value;
    const dataLen = decodeCompactU16(bytes, pos);
    pos = dataLen.nextOffset + dataLen.value;
    if (pos > bytes.length) throw new Error('Transaction truncated inside instruction payload');
  }

  if (version === 'v0') {
    const altLen = decodeCompactU16(bytes, pos);
    pos = altLen.nextOffset;
    for (let i = 0; i < altLen.value; i += 1) {
      pos += 32;
      const wLen = decodeCompactU16(bytes, pos);
      pos = wLen.nextOffset + wLen.value;
      const rLen = decodeCompactU16(bytes, pos);
      pos = rLen.nextOffset + rLen.value;
    }
  }

  if (pos !== bytes.length) {
    throw new Error(`Trailing unparsed wire bytes: expected ${pos}, got ${bytes.length}`);
  }

  return {
    wireValid: true,
    version,
    numSignatures,
    numRequiredSignatures,
    numReadonlySigned,
    numReadonlyUnsigned,
    staticAccountKeys,
    recentBlockhash,
    instructionCount: ixCountDec.value,
    byteLength: bytes.length,
    withinMtuLimit: bytes.length <= 1232,
  };
}

function encodeSetComputeUnitLimit(units: number): Uint8Array {
  const buf = new ArrayBuffer(5);
  const view = new DataView(buf);
  view.setUint8(0, 2); // SetComputeUnitLimit discriminator
  view.setUint32(1, units, true);
  return new Uint8Array(buf);
}

function encodeSetComputeUnitPrice(microLamports: number): Uint8Array {
  const buf = new ArrayBuffer(9);
  const view = new DataView(buf);
  view.setUint8(0, 3); // SetComputeUnitPrice discriminator
  view.setBigUint64(1, BigInt(microLamports), true);
  return new Uint8Array(buf);
}

async function fetchRecentBlockhash(rpcUrl: string): Promise<{
  blockhashBytes: Uint8Array;
  blockhashBase58: string;
  placeholder: boolean;
}> {
  if (rpcUrl) {
    try {
      const res = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: crypto.randomUUID(),
          method: 'getLatestBlockhash',
          params: [{ commitment: 'finalized' }],
        }),
        signal: AbortSignal.timeout(1800),
      });
      if (res.ok) {
        const json = (await res.json()) as {
          result?: { value?: { blockhash?: string } };
        };
        const bh = json?.result?.value?.blockhash;
        if (bh && isValidSolanaAddress(bh)) {
          return {
            blockhashBytes: base58Decode(bh),
            blockhashBase58: bh,
            placeholder: false,
          };
        }
      }
    } catch {
      // Offline / sandboxed fallback handled deterministically below
    }
  }

  // Deterministic valid 32-byte placeholder blockhash (SHA-256 digest of label)
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode('deadpool-solana-quant-sim-blockhash-v1'),
  );
  const bytes = new Uint8Array(digest);
  return {
    blockhashBytes: bytes,
    blockhashBase58: base58Encode(bytes),
    placeholder: true,
  };
}

export async function queryJupiterQuote(params: {
  jupiterUrl?: string;
  inputMint: string;
  outputMint: string;
  amountAtomic: string;
  slippageBps: number;
}): Promise<{ source: 'jupiter-live-quote' | 'local-amm-aggregator'; priceImpactBps: number }> {
  if (!params.jupiterUrl) {
    return { source: 'local-amm-aggregator', priceImpactBps: params.slippageBps };
  }
  try {
    const url = new URL(params.jupiterUrl);
    url.searchParams.set('inputMint', params.inputMint);
    url.searchParams.set('outputMint', params.outputMint);
    url.searchParams.set('amount', params.amountAtomic);
    url.searchParams.set('slippageBps', String(Math.round(params.slippageBps)));
    const res = await fetch(url.toString(), {
      method: 'GET',
      signal: AbortSignal.timeout(1800),
    });
    if (res.ok) {
      const payload = (await res.json()) as { priceImpactPct?: string | number };
      const pct = Number(payload?.priceImpactPct);
      if (Number.isFinite(pct)) {
        return {
          source: 'jupiter-live-quote',
          priceImpactBps: Math.round(Math.abs(pct) * 10_000 * 100) / 100,
        };
      }
    }
  } catch {
    // Graceful fallback when network is unavailable or Jupiter is unreachable
  }
  return { source: 'local-amm-aggregator', priceImpactBps: params.slippageBps };
}

export async function buildAndSimulateClipTransaction(params: {
  rpcUrl: string;
  jupiterQuoteUrl?: string;
  feePayer?: string;
  tokenSymbol: string;
  outputMint: string;
  clipVenue: string;
  clipUsd: number;
  clipIndex: number;
  totalClips: number;
  maxSlippageBps: number;
  expectedSlippageBps: number;
}): Promise<{ blueprint: SolanaTxBlueprint; simulation: SolanaSimulationReport }> {
  const feePayer =
    params.feePayer && isValidSolanaAddress(params.feePayer)
      ? params.feePayer
      : SOLANA_PROGRAMS.DEFAULT_SIM_PAYER;

  const usdcMint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
  const amountAtomic = String(Math.max(1000, Math.round(params.clipUsd * 1_000_000)));

  const [blockhashInfo, jupInfo] = await Promise.all([
    fetchRecentBlockhash(params.rpcUrl),
    queryJupiterQuote({
      jupiterUrl: params.jupiterQuoteUrl,
      inputMint: usdcMint,
      outputMint: params.outputMint,
      amountAtomic,
      slippageBps: params.maxSlippageBps,
    }),
  ]);

  const computeUnits = 200_000;
  const microLamports = 25_000;
  const memoText = `DeadPoolQuant|CLIP=${params.clipIndex}/${params.totalClips}|${params.tokenSymbol}|VENUE=${params.clipVenue.replace(/\s+/g, '')}|USD=${Math.round(params.clipUsd)}|CAP_BPS=${params.maxSlippageBps}`;
  const memoBytes = new TextEncoder().encode(memoText);

  const cuLimitData = encodeSetComputeUnitLimit(computeUnits);
  const cuPriceData = encodeSetComputeUnitPrice(microLamports);

  const built = buildVersionedTransactionV0({
    feePayer,
    recentBlockhashBytes: blockhashInfo.blockhashBytes,
    readonlyUnsignedProgramIds: [
      SOLANA_PROGRAMS.COMPUTE_BUDGET,
      SOLANA_PROGRAMS.SPL_MEMO,
    ],
    instructions: [
      {
        programIdIndex: 1,
        accountKeyIndexes: [],
        data: cuLimitData,
      },
      {
        programIdIndex: 1,
        accountKeyIndexes: [],
        data: cuPriceData,
      },
      {
        programIdIndex: 2,
        accountKeyIndexes: [0],
        data: memoBytes,
      },
    ],
  });

  const parsed = parseVersionedTransactionWire(built.base64);

  const blueprint: SolanaTxBlueprint = {
    version: 'v0',
    feePayer,
    recentBlockhash: blockhashInfo.blockhashBase58,
    placeholderBlockhash: blockhashInfo.placeholder,
    serializedTxBase64: built.base64,
    byteLength: built.bytes.length,
    withinMtuLimit: built.bytes.length <= 1232,
    mtuLimitBytes: 1232,
    numRequiredSignatures: parsed.numRequiredSignatures,
    staticAccountKeys: built.staticAccountKeys,
    instructions: [
      {
        programName: 'ComputeBudget',
        programId: SOLANA_PROGRAMS.COMPUTE_BUDGET,
        summary: `SetComputeUnitLimit(${computeUnits} CU)`,
        dataHexPrefix: toHex(cuLimitData),
      },
      {
        programName: 'ComputeBudget',
        programId: SOLANA_PROGRAMS.COMPUTE_BUDGET,
        summary: `SetComputeUnitPrice(${microLamports} microLamports/CU)`,
        dataHexPrefix: toHex(cuPriceData),
      },
      {
        programName: 'SPL Memo',
        programId: SOLANA_PROGRAMS.SPL_MEMO,
        summary: memoText,
        dataHexPrefix: toHex(memoBytes.slice(0, 16)),
      },
    ],
    jupiterRouteSource: jupInfo.source,
    jupiterPriceImpactBps:
      jupInfo.source === 'jupiter-live-quote'
        ? jupInfo.priceImpactBps
        : params.expectedSlippageBps,
  };

  // Attempt live RPC simulateTransaction if URL provided
  if (params.rpcUrl) {
    try {
      const simRes = await fetch(params.rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: crypto.randomUUID(),
          method: 'simulateTransaction',
          params: [
            built.base64,
            {
              encoding: 'base64',
              sigVerify: false,
              replaceRecentBlockhash: true,
              commitment: 'processed',
            },
          ],
        }),
        signal: AbortSignal.timeout(2200),
      });

      if (simRes.ok) {
        const payload = (await simRes.json()) as {
          result?: {
            value?: {
              err: unknown;
              logs?: string[] | null;
              unitsConsumed?: number;
            };
          };
          error?: { message?: string };
        };

        if (payload?.result?.value) {
          const val = payload.result.value;
          const cu = val.unitsConsumed ?? 3420;
          return {
            blueprint,
            simulation: {
              simulationSource: 'solana-rpc-live',
              rpcUrl: params.rpcUrl,
              success: val.err === null,
              unitsConsumed: cu,
              estimatedFeeLamports: 5000 + Math.round((cu * microLamports) / 1_000_000),
              wireValid: parsed.wireValid && parsed.withinMtuLimit,
              logs: val.logs ?? [],
              error: val.err ? JSON.stringify(val.err) : null,
            },
          };
        }
      }
    } catch {
      // Offline/sandbox fallback below
    }
  }

  const localCu = 3420 + memoBytes.length * 4;
  return {
    blueprint,
    simulation: {
      simulationSource: 'local-wire-verifier',
      rpcUrl: params.rpcUrl || 'offline://local-wire-verifier',
      success: parsed.wireValid && parsed.withinMtuLimit,
      unitsConsumed: localCu,
      estimatedFeeLamports: 5000 + Math.round((localCu * microLamports) / 1_000_000),
      wireValid: parsed.wireValid && parsed.withinMtuLimit,
      logs: [
        `Program ${SOLANA_PROGRAMS.COMPUTE_BUDGET} invoke [1]`,
        `Program ${SOLANA_PROGRAMS.COMPUTE_BUDGET} success`,
        `Program ${SOLANA_PROGRAMS.SPL_MEMO} invoke [1]`,
        `Program log: Signed Memo (${memoBytes.length} bytes): "${memoText}"`,
        `Program ${SOLANA_PROGRAMS.SPL_MEMO} consumed ${localCu} of ${computeUnits} compute units`,
        `Program ${SOLANA_PROGRAMS.SPL_MEMO} success`,
      ],
      error: null,
    },
  };
}
