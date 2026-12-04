import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SOLANA_PROGRAMS,
  base58Decode,
  base58Encode,
  buildAndSimulateClipTransaction,
  buildVersionedTransactionV0,
  decodeCompactU16,
  encodeCompactU16,
  isValidSolanaAddress,
  parseVersionedTransactionWire,
} from '../src/core/solana.ts';

test('Base58 encode/decode roundtrips 32-byte keys including leading zero bytes', () => {
  const pubkeyBytes = new Uint8Array(32);
  pubkeyBytes[0] = 0;
  pubkeyBytes[1] = 0;
  for (let i = 2; i < 32; i += 1) pubkeyBytes[i] = (i * 19) & 0xff;

  const encoded = base58Encode(pubkeyBytes);
  assert.ok(encoded.startsWith('11'));
  const decoded = base58Decode(encoded);
  assert.deepEqual(decoded, pubkeyBytes);
});

test('isValidSolanaAddress accepts genuine 32-byte pubkeys and rejects malformed inputs', () => {
  assert.equal(isValidSolanaAddress('So11111111111111111111111111111111111111112'), true);
  assert.equal(isValidSolanaAddress('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'), true);
  assert.equal(isValidSolanaAddress('7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU'), true);

  // Invalid characters (0, O, I, l) or wrong length
  assert.equal(isValidSolanaAddress('0OIlInvalidSolanaAddress11111111111111111'), false);
  assert.equal(isValidSolanaAddress('too-short'), false);
  assert.equal(isValidSolanaAddress(''), false);
});

test('compact-u16 encodes and decodes single-byte and multi-byte boundaries', () => {
  for (const n of [0, 1, 127, 128, 255, 16_383, 16_384, 65_535]) {
    const enc = encodeCompactU16(n);
    const dec = decodeCompactU16(enc, 0);
    assert.equal(dec.value, n);
    assert.equal(dec.nextOffset, enc.length);
  }
});

test('buildVersionedTransactionV0 emits valid 0x80 v0 wire bytes decodable within MTU', () => {
  const recentBlockhashBytes = new Uint8Array(32).fill(7);
  const memoBytes = new TextEncoder().encode('DeadPoolQuant|TEST_CLIP=1/3');

  const built = buildVersionedTransactionV0({
    feePayer: SOLANA_PROGRAMS.DEFAULT_SIM_PAYER,
    recentBlockhashBytes,
    readonlyUnsignedProgramIds: [SOLANA_PROGRAMS.SPL_MEMO],
    instructions: [
      {
        programIdIndex: 1,
        accountKeyIndexes: [0],
        data: memoBytes,
      },
    ],
  });

  // 1 sig count (0x01) + 64 zero sig bytes -> message starts at offset 65 with 0x80
  assert.equal(built.bytes[0], 1);
  assert.equal(built.bytes[65], 0x80);

  const parsed = parseVersionedTransactionWire(built.base64);
  assert.equal(parsed.wireValid, true);
  assert.equal(parsed.version, 'v0');
  assert.equal(parsed.numSignatures, 1);
  assert.equal(parsed.numRequiredSignatures, 1);
  assert.equal(parsed.instructionCount, 1);
  assert.equal(parsed.withinMtuLimit, true);
  assert.deepEqual(parsed.staticAccountKeys, [
    SOLANA_PROGRAMS.DEFAULT_SIM_PAYER,
    SOLANA_PROGRAMS.SPL_MEMO,
  ]);
});

test('buildAndSimulateClipTransaction falls back cleanly offline and uses live RPC when mocked', async () => {
  const originalFetch = globalThis.fetch;
  try {
    // 1. Offline / unreachable RPC fallback
    globalThis.fetch = async () => {
      throw new Error('Offline sandbox');
    };
    const offline = await buildAndSimulateClipTransaction({
      rpcUrl: 'https://offline.invalid',
      tokenSymbol: 'NVDAx',
      outputMint: 'So11111111111111111111111111111111111111112',
      clipVenue: 'Raydium CLMM',
      clipUsd: 2500,
      clipIndex: 1,
      totalClips: 3,
      maxSlippageBps: 35,
      expectedSlippageBps: 29.4,
    });
    assert.equal(offline.simulation.simulationSource, 'local-wire-verifier');
    assert.equal(offline.simulation.wireValid, true);
    assert.equal(offline.simulation.success, true);
    assert.equal(offline.blueprint.version, 'v0');

    // 2. Live RPC simulateTransaction mocked response
    globalThis.fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body || '{}'));
      if (body.method === 'getLatestBlockhash') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            result: { value: { blockhash: '5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1' } },
          }),
          { status: 200 },
        );
      }
      if (body.method === 'simulateTransaction') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            result: {
              value: {
                err: null,
                unitsConsumed: 4120,
                logs: ['Program MemoSq4g success'],
              },
            },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ priceImpactPct: '0.0021' }), { status: 200 });
    };

    const live = await buildAndSimulateClipTransaction({
      rpcUrl: 'https://rpc.example.com',
      jupiterQuoteUrl: 'https://quote.example.com/v6/quote',
      tokenSymbol: 'SOL',
      outputMint: 'So11111111111111111111111111111111111111112',
      clipVenue: 'Raydium CLMM',
      clipUsd: 5000,
      clipIndex: 1,
      totalClips: 2,
      maxSlippageBps: 35,
      expectedSlippageBps: 12.1,
    });
    assert.equal(live.simulation.simulationSource, 'solana-rpc-live');
    assert.equal(live.simulation.unitsConsumed, 4120);
    assert.equal(live.blueprint.placeholderBlockhash, false);
    assert.equal(live.blueprint.jupiterRouteSource, 'jupiter-live-quote');
    assert.equal(live.blueprint.jupiterPriceImpactBps, 21);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
