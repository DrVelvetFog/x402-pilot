import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const pluginRoot = resolve(process.cwd(), '../..'); // x402-pilot/
const transport = new StdioClientTransport({
  command: 'node',
  args: ['dist/index.js'],
  env: { ...process.env, CLAUDE_PLUGIN_ROOT: pluginRoot },
});
const client = new Client({ name: 'smoke', version: '0' }, { capabilities: {} });
await client.connect(transport);

const parse = (r) => JSON.parse(r.content[0].text);
let failures = 0;
const check = (label, cond, extra = '') => {
  console.log(`  ${cond ? '✓' : '✗ FAIL'} ${label}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
};

// 0. tools/list
const { tools } = await client.listTools();
console.log(`\n[tools] ${tools.map((t) => t.name).join(', ')}`);
check('6 tools registered', tools.length === 6, `${tools.length}`);

// 1. decode_402 — human-decimal amount must be flagged critical
console.log('\n[decode_402] PaymentRequired with a human-decimal amount');
const d = parse(
  await client.callTool({
    name: 'decode_402',
    arguments: { json: { x402Version: 1, accepts: [{ scheme: 'exact', network: 'sui:testnet', asset: '0x2::sui::SUI', payTo: '0xabc', maxAmountRequired: '0.001' }] } },
  }),
);
check('flags human-decimal amount as critical', d.findings.some((f) => f.severity === 'critical' && /human decimal/i.test(f.message)));

// 1b. decode_402 — clean atomic amount passes
const d2 = parse(
  await client.callTool({
    name: 'decode_402',
    arguments: { json: { x402Version: 1, accepts: [{ scheme: 'exact', network: 'sui:testnet', asset: '0x2::sui::SUI', payTo: '0xabc', maxAmountRequired: '1000000', extra: { decimals: 9 } }] } },
  }),
);
check('clean atomic PaymentRequired passes', d2.findings.some((f) => f.severity === 'pass'));

// 2. inspect_payment_response — the live #2648 settlement, recomputed from on-chain balanceChanges
console.log('\n[inspect_payment_response] live #2648 settlement + on-chain balanceChanges');
const ip = parse(
  await client.callTool({
    name: 'inspect_payment_response',
    arguments: {
      json: { success: true, payer: '0x614a0c94465bcec8d053cfe5252d3435df4eaff391e1e423c6a24acd67793916', transaction: '7eGzqT3xijsWJKw5aJRA8c6EtmB8ZbfXuDfMe4LJsGEW', network: 'sui:testnet', amount: '1000000' },
      observedBalanceChanges: [
        { owner: { AddressOwner: '0x614a0c94465bcec8d053cfe5252d3435df4eaff391e1e423c6a24acd67793916' }, coinType: '0x2::sui::SUI', amount: '-2997880' },
        { owner: { AddressOwner: '0xf0dab0dbd3011967b8a986abe16d0a7e580e408e972b6dc8473532815b898d86' }, coinType: '0x2::sui::SUI', amount: '1000000' },
      ],
      expectedPayTo: '0xf0dab0dbd3011967b8a986abe16d0a7e580e408e972b6dc8473532815b898d86',
      expectedAsset: '0x2::sui::SUI',
      expectedAmount: '1000000',
    },
  }),
);
check('on-chain net-to-payTo matches advertised amount', ip.onChain && ip.onChain.match === true, `net=${ip.onChain?.netToPayTo}`);
check('surfaces settlement id', ip.settlementId === '7eGzqT3xijsWJKw5aJRA8c6EtmB8ZbfXuDfMe4LJsGEW');

// 3. check_compliance — fixture with hardcoded decimals + human-decimal amount
console.log('\n[check_compliance] fixture with hardcoded decimals + float amount');
const dir = mkdtempSync(join(tmpdir(), 'x402c-'));
writeFileSync(join(dir, 'bad.ts'), ['const decimals = 6;', 'const amount = "42.00";', 'const scaled = price * 1e6;', 'const chainId = 8453;'].join('\n'));
const cc = parse(await client.callTool({ name: 'check_compliance', arguments: { path: dir } }));
check('finds hardcoded/float issues', (cc.counts.critical ?? 0) + (cc.counts.high ?? 0) >= 3, JSON.stringify(cc.counts));

// 4. lint_scheme_spec — a real corpus scheme should pass against the template
console.log('\n[lint_scheme_spec] real corpus scheme_exact_sui.md vs template');
const ls = parse(await client.callTool({ name: 'lint_scheme_spec', arguments: { path: join(pluginRoot, '.x402-specs/schemes/exact/scheme_exact_sui.md') } }));
check('lints a real scheme without throwing', Array.isArray(ls.findings), JSON.stringify({ templateSections: ls.templateSections, draftSections: ls.draftSections }));

// 5. validate_extension — offer-and-receipt missing signature → high
console.log('\n[validate_extension] offer-and-receipt missing signature');
const ve = parse(await client.callTool({ name: 'validate_extension', arguments: { name: 'offer-and-receipt', payload: { info: { foo: 'bar' } } } }));
check('flags missing signature field', ve.findings.some((f) => f.severity === 'high' && /signature/i.test(f.message)));

// 6. v2 over HTTP — local seller + strict facilitator, shaped after the bundled spec's own examples
const httpSpec = readFileSync(join(pluginRoot, '.x402-specs/transports-v2/http.md'), 'utf8');
const specHeader = (name) => httpSpec.match(new RegExp(`^${name}: (\\S+)$`, 'm'))[1];
const requiredHeader = specHeader('PAYMENT-REQUIRED');
const signedPayload = JSON.parse(Buffer.from(specHeader('PAYMENT-SIGNATURE'), 'base64').toString('utf8'));
const v1Body = { x402Version: 1, accepts: [{ scheme: 'exact', network: 'sui:testnet', asset: '0x2::sui::SUI', payTo: '0xabc', maxAmountRequired: '1000000' }] };

// The facilitator below plays a correct one: it compares signature BYTES (so an edit that
// only touches base64 padding is no edit at all) and ignores the resource URL.
let goodSignature = '';
const sigBytes = (s) => (s.startsWith('0x') ? s.slice(2).toLowerCase() : Buffer.from(s, 'base64').toString('hex'));
const facilitatorCalls = [];
const http = createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };
    if (req.url === '/v2') return send(402, {}, { 'PAYMENT-REQUIRED': requiredHeader });
    if (req.url === '/v1') return send(402, v1Body);
    if (req.url === '/bad-header') return send(402, v1Body, { 'PAYMENT-REQUIRED': 'not-a-payment' });
    if (req.url === '/empty') return send(402, {});
    if (req.url === '/supported') return send(200, { kinds: [] });
    const body = JSON.parse(raw);
    facilitatorCalls.push({ url: req.url, body });
    if (body.x402Version !== 2) return send(400, { isValid: false, invalidReason: 'invalid_x402_version' });
    const sig = body.paymentPayload?.payload?.signature;
    const isValid = typeof sig === 'string' && sigBytes(sig) === sigBytes(goodSignature);
    if (req.url === '/verify') return send(200, isValid ? { isValid } : { isValid, invalidReason: 'invalid_signature' });
    return send(200, isValid ? { success: true, transaction: '0xsettled', network: 'eip155:84532' } : { success: false, transaction: '', network: 'eip155:84532' });
  });
});
await new Promise((r) => http.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${http.address().port}`;
const call = async (name, args) => parse(await client.callTool({ name, arguments: args }));
const step = (r, name) => r.steps.find((s) => s.name === name);
const blockers = (r) => r.findings.filter((f) => f.severity === 'critical' || f.severity === 'high');

console.log('\n[decode_402] over HTTP');
const h2 = await call('decode_402', { url: `${base}/v2` });
check('v2 seller with a header-only 402 passes', h2.version === 2 && h2.offerCount === 1 && blockers(h2).length === 0, JSON.stringify(blockers(h2).map((f) => f.message)));
const h1 = await call('decode_402', { url: `${base}/v1` });
check('v1 seller with a body 402 still passes', h1.version === 1 && blockers(h1).length === 0);
const hb = await call('decode_402', { url: `${base}/bad-header` });
check('unreadable PAYMENT-REQUIRED header is flagged', hb.findings.some((f) => f.severity === 'high' && /PAYMENT-REQUIRED/.test(f.message)));
const he = await call('decode_402', { url: `${base}/empty` });
check('402 with no payment details still fails', blockers(he).length > 0);

console.log('\n[run_conformance] correct v2 seller + strict v2 facilitator');
goodSignature = signedPayload.payload.signature;
const rc = await call('run_conformance', { facilitatorUrl: base, resourceUrl: `${base}/v2`, paymentPayload: signedPayload, paymentRequirements: signedPayload.accepted, allowSettle: true });
check('every step passes', rc.overallPass === true && rc.summary.skip === 0, JSON.stringify(rc.steps.filter((s) => s.status !== 'pass')));
check('every call carries the top-level x402Version', facilitatorCalls.length === 5 && facilitatorCalls.every((c) => c.body.x402Version === 2), `${facilitatorCalls.length} calls`);
const tampered = facilitatorCalls.map((c) => c.body.paymentPayload).find((p) => p.payload && p.payload.signature !== goodSignature);
check('tamper step changes the signature and nothing else', !!tampered && JSON.stringify({ ...tampered, payload: { ...tampered.payload, signature: goodSignature } }) === JSON.stringify(signedPayload));

const suiPayload = { ...signedPayload, payload: { signature: '99X8xzbQkOBY3yUnaeCvDslpGdMfB81aqEf7QQC8RhXJ6rripVz2Z21Vboc/CAmodHZkcDjiraFbJlzqQJKkBQ==', transaction: 'AAAIAQDi1HwjSnS6M+WGvD73iEyUY2FRKNj0MlRp7+3SHZM3xCvMdB0A' } };
goodSignature = suiPayload.payload.signature;
const rs = await call('run_conformance', { facilitatorUrl: base, paymentPayload: suiPayload, paymentRequirements: signedPayload.accepted });
check('base64 signature: tamper changes real bytes, not padding', step(rs, 'tampered_verify_rejected').status === 'pass', step(rs, 'tampered_verify_rejected').detail);

const blobPayload = { ...signedPayload, payload: { transaction: suiPayload.payload.transaction } };
facilitatorCalls.length = 0;
await call('run_conformance', { facilitatorUrl: base, paymentPayload: blobPayload, paymentRequirements: signedPayload.accepted });
check('chain with no signature field: the signed transaction is changed instead', facilitatorCalls.some((c) => c.body.paymentPayload?.payload && c.body.paymentPayload.payload.transaction !== blobPayload.payload.transaction) && facilitatorCalls.every((c) => !c.body.paymentPayload?.resource || c.body.paymentPayload.resource.url === signedPayload.resource.url));
http.close();

await client.close();
console.log(`\n${failures === 0 ? 'ALL SMOKE CHECKS PASSED' : failures + ' CHECK(S) FAILED'}`);
process.exit(failures === 0 ? 0 : 1);
