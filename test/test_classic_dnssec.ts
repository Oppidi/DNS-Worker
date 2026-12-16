/**
 * @file test_classic_dnssec.ts
 * @description Unit and integration tests for Inbound & Outbound Classic DNS DNSSEC mechanisms:
 * 1. EDNS0 OPT parsing, DO/AD/CD flag preservation, and ECS injection without clobbering DO bit.
 * 2. RFC 4035 §3.2.1/3.2.2 inbound policy (stripping unsolicited RRSIG on DO=0, CD echo, AD control).
 * 3. RFC 6891 RR-boundary UDP truncation (TC=1) vs full EDNS0 (>512 byte) UDP responses.
 * 4. Cache variant key isolation (DO=1 vs DO=0, CD=1 vs CD=0).
 * 5. Cryptographic DNSSEC primitives (RFC 4034 key tag, DS digest, canonical RRSIG RSA-SHA256 / ECDSA P-256 / Ed25519).
 * 6. Outbound UDP->TCP automatic fallback on TC=1 & Inbound UDP/TCP servers.
 */

import assert from "node:assert";
import dgram from "node:dgram";
import net from "node:net";
import {
  buildDNSQuery,
  buildResponse,
  buildResponseMulti,
  encodeWireDomainName,
  injectEcsIntoQuery,
  parseDNSAnswer,
  parseEdns0,
  parseWirePacket,
  truncateUdpResponse,
  upsertEdns0Opt,
  applyInboundDnssecResponsePolicy,
} from "../src/utils/dns";
import { buildDnsQueryVariantKey } from "../src/pipeline/cache";
import {
  buildRrsigSignedData,
  computeDnskeyKeyTag,
  parseDnskeyRdata,
  parseRrsigRdata,
  verifyDsMatchesDnskey,
  verifyRrsigSignature,
} from "../src/pipeline/resolver/dnssec";
import { queryUdpWithTcpFallback } from "../src/pipeline/resolver/transport";
import { sendLengthPrefixedDnsAnswer, attachLengthPrefixedDnsReader } from "../src/serverfull/dnsCommon";

function buildSyntheticSignedResponse(
  queryRaw: Uint8Array,
  answerCount: number = 1,
  includeRrsig: boolean = true
): Uint8Array {
  const records: Array<{ type: string; value: string; ttl: number }> = [];
  for (let i = 0; i < answerCount; i++) {
    records.push({ type: "A", value: `93.184.216.${30 + (i % 200)}`, ttl: 300 });
  }
  const base = buildResponseMulti(queryRaw, records, 0);
  if (!includeRrsig) return base;

  // Append a realistic synthetic RRSIG RR (approx 110 bytes) into Answer section
  const parsed = parseWirePacket(base)!;
  const sigPayload = new Uint8Array(18 + 13 + 64); // ECDSA-256 RRSIG
  sigPayload[0] = 0x00;
  sigPayload[1] = 0x01; // covers A
  sigPayload[2] = 13; // ECDSAP256SHA256
  sigPayload[3] = 2; // labels
  // originalTTL = 300
  sigPayload[6] = 0x01;
  sigPayload[7] = 0x2c;
  // keyTag = 12345
  sigPayload[16] = (12345 >> 8) & 0xff;
  sigPayload[17] = 12345 & 0xff;
  const signer = encodeWireDomainName("example.com", true); // 13 bytes
  sigPayload.set(signer, 18);
  sigPayload.fill(0xab, 18 + signer.length);

  const rrHeader = new Uint8Array(12 + sigPayload.length);
  rrHeader[0] = 0xc0;
  rrHeader[1] = 0x0c; // pointer to QNAME
  rrHeader[2] = 0x00;
  rrHeader[3] = 46; // RRSIG
  rrHeader[4] = 0x00;
  rrHeader[5] = 0x01; // IN
  rrHeader[6] = 0x00;
  rrHeader[7] = 0x00;
  rrHeader[8] = 0x01;
  rrHeader[9] = 0x2c; // TTL 300
  rrHeader[10] = (sigPayload.length >> 8) & 0xff;
  rrHeader[11] = sigPayload.length & 0xff;
  rrHeader.set(sigPayload, 12);

  // Splice RRSIG right before Additional section
  const firstAddOffset =
    parsed.additionals.length > 0 ? parsed.additionals[0].rrStart : base.length;
  const out = new Uint8Array(base.length + rrHeader.length);
  out.set(base.slice(0, firstAddOffset), 0);
  out.set(rrHeader, firstAddOffset);
  out.set(base.slice(firstAddOffset), firstAddOffset + rrHeader.length);
  const newAn = ((base[6] << 8) | base[7]) + 1;
  out[6] = (newAn >> 8) & 0xff;
  out[7] = newAn & 0xff;
  return out;
}

async function testEdns0AndEcsPreservation(): Promise<void> {
  console.log("1. Testing EDNS0 OPT parsing & ECS DO-bit preservation...");
  const baseQuery = buildDNSQuery("example.com", "A");
  const plainEdns = parseEdns0(baseQuery);
  assert.strictEqual(plainEdns.hasOpt, false);
  assert.strictEqual(plainEdns.udpPayloadSize, 512);
  assert.strictEqual(plainEdns.dnssecOk, false);

  // Add Cookie option (code 10) + DO=1 + CD=1 + UDPSIZE=4096
  const withDo = upsertEdns0Opt(baseQuery, {
    dnssecOk: true,
    udpPayloadSize: 4096,
    checkingDisabled: true,
    replaceOption: { code: 10, data: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]) },
  });
  const parsedDo = parseEdns0(withDo);
  assert.strictEqual(parsedDo.hasOpt, true);
  assert.strictEqual(parsedDo.dnssecOk, true);
  assert.strictEqual(parsedDo.checkingDisabled, true);
  assert.strictEqual(parsedDo.udpPayloadSize, 4096);
  assert.strictEqual(parsedDo.options.length, 1);
  assert.strictEqual(parsedDo.options[0].code, 10);

  // Inject ECS: must preserve DO=1, UDPSIZE=4096, CD=1, and Cookie option!
  const withEcs = injectEcsIntoQuery(withDo, "203.0.113.0/24");
  const parsedEcs = parseEdns0(withEcs);
  assert.strictEqual(parsedEcs.dnssecOk, true, "injectEcsIntoQuery must preserve DO=1");
  assert.strictEqual(parsedEcs.checkingDisabled, true, "injectEcsIntoQuery must preserve CD=1");
  assert.strictEqual(parsedEcs.udpPayloadSize, 4096, "injectEcsIntoQuery must preserve UDP size");
  assert.ok(parsedEcs.options.some((o) => o.code === 10), "Cookie option must be preserved");
  assert.ok(parsedEcs.options.some((o) => o.code === 8), "ECS option must be present");

  // Synthesized responses preserve CD and echo OPT+DO, keeping AD=0
  const blocked = buildResponse(withDo, "A", "0.0.0.0", 60, 0);
  const blockedEdns = parseEdns0(blocked);
  assert.strictEqual(blockedEdns.checkingDisabled, true);
  assert.strictEqual(blockedEdns.authenticData, false);
  assert.strictEqual(blockedEdns.hasOpt, true);
  assert.strictEqual(blockedEdns.dnssecOk, true);

  // Cache variant isolation between DO=0 and DO=1
  const req = new Request("http://127.0.0.1/prof1");
  const keyPlain = buildDnsQueryVariantKey(req, baseQuery);
  const keyDo = buildDnsQueryVariantKey(req, withDo);
  assert.notStrictEqual(keyPlain, keyDo, "DO=1 and DO=0 must have distinct cache keys");
  console.log("   ✓ EDNS0, ECS DO preservation, and cache isolation passed");
}

async function testInboundDnssecPolicyAndTruncation(): Promise<void> {
  console.log("2. Testing inbound DNSSEC policy (DO=0 stripping, AD bit) & RR-boundary UDP truncation...");
  const queryDo = upsertEdns0Opt(buildDNSQuery("example.com", "A"), {
    dnssecOk: true,
    udpPayloadSize: 1232,
  });
  const queryNoDo = upsertEdns0Opt(buildDNSQuery("example.com", "A"), {
    dnssecOk: false,
    udpPayloadSize: 1232,
  });
  const queryPlain = buildDNSQuery("example.com", "A");

  const upstreamSigned = buildSyntheticSignedResponse(queryDo, 2, true);

  // DO=1 + SECURE -> keeps RRSIG, sets AD=1
  const respDoSecure = applyInboundDnssecResponsePolicy({
    queryRaw: queryDo,
    queryType: "A",
    responseRaw: upstreamSigned,
    status: "SECURE",
  });
  const parsedDoSecure = parseWirePacket(respDoSecure)!;
  assert.strictEqual((respDoSecure[3] & 0x20) !== 0, true, "AD=1 must be set when SECURE & DO=1");
  assert.ok(parsedDoSecure.answers.some((r) => r.typeCode === 46), "RRSIG must be kept for DO=1");

  // DO=0 + INSECURE -> strips RRSIG, clears AD=0, clears OPT DO=0
  const respNoDoInsecure = applyInboundDnssecResponsePolicy({
    queryRaw: queryNoDo,
    queryType: "A",
    responseRaw: upstreamSigned,
    status: "INSECURE",
  });
  const parsedNoDo = parseWirePacket(respNoDoInsecure)!;
  assert.strictEqual((respNoDoInsecure[3] & 0x20) !== 0, false, "AD=0 when INSECURE");
  assert.strictEqual(parsedNoDo.answers.some((r) => r.typeCode === 46), false, "Unsolicited RRSIG stripped on DO=0");
  assert.strictEqual(parseEdns0(respNoDoInsecure).dnssecOk, false);

  // Plain non-EDNS query -> strips OPT RR too
  const respPlain = applyInboundDnssecResponsePolicy({
    queryRaw: queryPlain,
    queryType: "A",
    responseRaw: upstreamSigned,
    status: "SECURE",
  });
  assert.strictEqual(parseEdns0(respPlain).hasOpt, false, "No OPT RR for plain RFC 1035 client");

  // Oversized response (>512 bytes, <=1232 bytes):
  // Build ~800-byte response (30 A records)
  const bigResp = buildSyntheticSignedResponse(queryDo, 30, true);
  assert.ok(bigResp.length > 512 && bigResp.length <= 1232, `Expected 512 < len <= 1232, got ${bigResp.length}`);

  const udpEdns = truncateUdpResponse(bigResp, 1232);
  assert.strictEqual((udpEdns[2] & 0x02) !== 0, false, "EDNS0 1232-byte client must NOT be truncated at 512");
  assert.strictEqual(udpEdns.length, bigResp.length);

  const udp512 = truncateUdpResponse(bigResp, 512);
  assert.ok(udp512.length <= 512, "512-byte client must be truncated <= 512");
  assert.strictEqual((udp512[2] & 0x02) !== 0, true, "TC=1 must be set when truncated");
  const parsedTruncated = parseWirePacket(udp512)!;
  assert.ok(parsedTruncated, "Truncated packet must still parse cleanly on RR boundaries");
  const parsedTruncAnswers = parseDNSAnswer(udp512);
  assert.strictEqual(parsedTruncAnswers.length, parsedTruncated.answers.length, "All kept Answer RRs must be complete");
  console.log("   ✓ Inbound DNSSEC policy & RR-boundary UDP truncation passed");
}

function encodeRsaDnskeyPublicBytes(nBytes: Uint8Array, eBytes: Uint8Array): Uint8Array {
  const prefix = eBytes.length < 256 ? [eBytes.length] : [0, (eBytes.length >> 8) & 0xff, eBytes.length & 0xff];
  const out = new Uint8Array(prefix.length + eBytes.length + nBytes.length);
  out.set(prefix, 0);
  out.set(eBytes, prefix.length);
  out.set(nBytes, prefix.length + eBytes.length);
  return out;
}

function base64UrlToBytes(b64url: string): Uint8Array {
  let b64 = b64url.replace(/-/g, "+").replace(/_/g, "/");
  while (b64.length % 4) b64 += "=";
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function signAndTestZoneAlgorithm(params: {
  name: string;
  algNum: number;
  genKey: () => Promise<{ pubDnskeyBytes: Uint8Array; sign: (data: Uint8Array) => Promise<Uint8Array> }>;
}): Promise<void> {
  const { name, algNum, genKey } = params;
  const { pubDnskeyBytes, sign } = await genKey();

  const dnskeyRdata = new Uint8Array(4 + pubDnskeyBytes.length);
  dnskeyRdata[0] = 0x01;
  dnskeyRdata[1] = 0x01; // Flags = 257 (KSK + Zone Key)
  dnskeyRdata[2] = 3; // Protocol = 3
  dnskeyRdata[3] = algNum;
  dnskeyRdata.set(pubDnskeyBytes, 4);

  const dnskey = parseDnskeyRdata(dnskeyRdata, 3600)!;
  assert.ok(dnskey);
  const keyTag = computeDnskeyKeyTag(dnskeyRdata);
  assert.strictEqual(dnskey.keyTag, keyTag);

  // Verify DS SHA-256 digest matching
  const ownerWire = encodeWireDomainName("example.com", true);
  const dsInput = new Uint8Array(ownerWire.length + dnskeyRdata.length);
  dsInput.set(ownerWire, 0);
  dsInput.set(dnskeyRdata, ownerWire.length);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", dsInput));
  const digestHex = Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");

  assert.strictEqual(
    await verifyDsMatchesDnskey("example.com", { keyTag, algorithm: algNum, digestType: 2, digestHex }, dnskey),
    true,
    `${name}: DS digest must match DNSKEY`
  );
  assert.strictEqual(
    await verifyDsMatchesDnskey(
      "example.com",
      { keyTag, algorithm: algNum, digestType: 2, digestHex: "00".repeat(32) },
      dnskey
    ),
    false,
    `${name}: Tampered DS digest must fail`
  );

  // Build unsigned A response & sign it with canonical RRSIG
  const nowSec = 1797400000;
  const inception = nowSec - 3600;
  const expiration = nowSec + 86400;

  const q = buildDNSQuery("www.example.com", "A");
  const resp = buildResponse(q, "A", "93.184.216.34", 300);
  const parsed = parseWirePacket(resp)!;

  const signerWire = encodeWireDomainName("example.com", true);
  const rrsigPrefix = new Uint8Array(18 + signerWire.length);
  rrsigPrefix[0] = 0x00;
  rrsigPrefix[1] = 0x01; // A
  rrsigPrefix[2] = algNum;
  rrsigPrefix[3] = 3; // www.example.com = 3 labels
  rrsigPrefix[6] = 0x01;
  rrsigPrefix[7] = 0x2c; // originalTTL = 300
  rrsigPrefix[8] = (expiration >>> 24) & 0xff;
  rrsigPrefix[9] = (expiration >>> 16) & 0xff;
  rrsigPrefix[10] = (expiration >>> 8) & 0xff;
  rrsigPrefix[11] = expiration & 0xff;
  rrsigPrefix[12] = (inception >>> 24) & 0xff;
  rrsigPrefix[13] = (inception >>> 16) & 0xff;
  rrsigPrefix[14] = (inception >>> 8) & 0xff;
  rrsigPrefix[15] = inception & 0xff;
  rrsigPrefix[16] = (keyTag >> 8) & 0xff;
  rrsigPrefix[17] = keyTag & 0xff;
  rrsigPrefix.set(signerWire, 18);

  const syntheticRrsigRr = {
    name: "www.example.com",
    typeCode: 46,
    type: "RRSIG",
    rclass: 1,
    ttl: 300,
    rdata: new Uint8Array(rrsigPrefix.length + 64),
    rdataOffset: 0,
    rrStart: 0,
    rrEnd: 0,
    section: "answer" as const,
  };
  syntheticRrsigRr.rdata.set(rrsigPrefix, 0);

  // Build signedData directly using a temporary fake packet carrying RRSIG prefix
  const rrsigObj = {
    typeCovered: 1,
    algorithm: algNum,
    labels: 3,
    originalTtl: 300,
    expiration,
    inception,
    keyTag,
    signerName: "example.com",
    signature: new Uint8Array(0),
    rrsigPrefixWithoutSig: rrsigPrefix,
  };

  const signedData = buildRrsigSignedData(resp, parsed.answers, rrsigObj)!;
  assert.ok(signedData && signedData.length > rrsigPrefix.length);
  const sig = await sign(signedData);

  const validVerdict = await verifyRrsigSignature(
    dnskey,
    { ...rrsigObj, signature: sig },
    signedData,
    nowSec
  );
  assert.strictEqual(validVerdict, "VALID", `${name}: Valid RRSIG must verify`);

  // Tamper A record byte -> must fail verification
  const tamperedResp = new Uint8Array(resp);
  tamperedResp[tamperedResp.length - 1] ^= 0x01;
  const tamperedParsed = parseWirePacket(tamperedResp)!;
  const tamperedSignedData = buildRrsigSignedData(tamperedResp, tamperedParsed.answers, rrsigObj)!;
  const tamperedVerdict = await verifyRrsigSignature(
    dnskey,
    { ...rrsigObj, signature: sig },
    tamperedSignedData,
    nowSec
  );
  assert.strictEqual(tamperedVerdict, "INVALID", `${name}: Tampered RRset must fail RRSIG verification`);

  // Expired signature -> must fail verification
  const expiredVerdict = await verifyRrsigSignature(
    dnskey,
    { ...rrsigObj, signature: sig },
    signedData,
    expiration + 3600
  );
  assert.strictEqual(expiredVerdict, "INVALID", `${name}: Expired RRSIG must fail verification`);

  // Also test parseRrsigRdata on serialized RRSIG RR
  const fullRrsigPacket = new Uint8Array(resp.length + rrsigPrefix.length + sig.length);
  fullRrsigPacket.set(resp, 0);
  fullRrsigPacket.set(rrsigPrefix, resp.length);
  fullRrsigPacket.set(sig, resp.length + rrsigPrefix.length);
  const parsedSig = parseRrsigRdata(fullRrsigPacket, {
    ...syntheticRrsigRr,
    rdataOffset: resp.length,
    rdata: fullRrsigPacket.slice(resp.length),
  });
  assert.ok(parsedSig && parsedSig.signerName === "example.com" && parsedSig.keyTag === keyTag);
}

async function testCryptographicVerification(): Promise<void> {
  console.log("3. Testing real WebCrypto DNSSEC DS & RRSIG verification (RSA-SHA256, ECDSA P-256, Ed25519)...");

  // Alg 8: RSASHA256
  await signAndTestZoneAlgorithm({
    name: "RSASHA256 (Alg 8)",
    algNum: 8,
    genKey: async () => {
      const kp = (await crypto.subtle.generateKey(
        {
          name: "RSASSA-PKCS1-v1_5",
          modulusLength: 2048,
          publicExponent: new Uint8Array([1, 0, 1]),
          hash: "SHA-256",
        },
        true,
        ["sign", "verify"]
      )) as CryptoKeyPair;
      const jwk = (await crypto.subtle.exportKey("jwk", kp.publicKey)) as JsonWebKey;
      const n = base64UrlToBytes(jwk.n!);
      const e = base64UrlToBytes(jwk.e!);
      return {
        pubDnskeyBytes: encodeRsaDnskeyPublicBytes(n, e),
        sign: async (data) =>
          new Uint8Array(
            await crypto.subtle.sign({ name: "RSASSA-PKCS1-v1_5" }, kp.privateKey, new Uint8Array(data))
          ),
      };
    },
  });

  // Alg 13: ECDSAP256SHA256
  await signAndTestZoneAlgorithm({
    name: "ECDSAP256SHA256 (Alg 13)",
    algNum: 13,
    genKey: async () => {
      const kp = (await crypto.subtle.generateKey(
        { name: "ECDSA", namedCurve: "P-256" },
        true,
        ["sign", "verify"]
      )) as CryptoKeyPair;
      const rawPub = new Uint8Array((await crypto.subtle.exportKey("raw", kp.publicKey)) as ArrayBuffer);
      return {
        pubDnskeyBytes: rawPub.slice(1), // Strip 0x04 uncompressed prefix -> 64 bytes (X||Y)
        sign: async (data) =>
          new Uint8Array(
            await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, kp.privateKey, new Uint8Array(data))
          ),
      };
    },
  });

  // Alg 15: ED25519
  await signAndTestZoneAlgorithm({
    name: "ED25519 (Alg 15)",
    algNum: 15,
    genKey: async () => {
      const kp = (await crypto.subtle.generateKey(
        { name: "Ed25519" },
        true,
        ["sign", "verify"]
      )) as CryptoKeyPair;
      const rawPub = new Uint8Array((await crypto.subtle.exportKey("raw", kp.publicKey)) as ArrayBuffer);
      return {
        pubDnskeyBytes: rawPub,
        sign: async (data) =>
          new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, kp.privateKey, new Uint8Array(data))),
      };
    },
  });

  console.log("   ✓ Cryptographic DS & RRSIG verification passed for RSA-SHA256, ECDSA P-256, and Ed25519");
}

async function testOutboundUdpTcpFallback(): Promise<void> {
  console.log("4. Testing Outbound Classic UDP -> TCP automatic fallback on TC=1...");

  // Start ephemeral UDP server that responds with TC=1 and ephemeral TCP server returning full signed payload
  const udpServer = dgram.createSocket("udp4");
  const tcpServer = net.createServer((socket) => {
    attachLengthPrefixedDnsReader(socket, async (frame) => {
      const q = new Uint8Array(frame.buffer, frame.byteOffset, frame.byteLength);
      const fullResp = buildSyntheticSignedResponse(q, 25, true);
      sendLengthPrefixedDnsAnswer(socket, fullResp);
    });
  });

  await new Promise<void>((resolve) => tcpServer.listen(0, "127.0.0.1", resolve));
  const tcpPort = (tcpServer.address() as net.AddressInfo).port;

  // Bind UDP server on same port if available, or test UDP directly + TC=1 fallback against matching port
  // Note: on Windows binding UDP and TCP to the exact same ephemeral port requires binding UDP to tcpPort
  let boundSamePort = false;
  try {
    await new Promise<void>((resolve, reject) => {
      udpServer.once("error", reject);
      udpServer.bind(tcpPort, "127.0.0.1", resolve);
    });
    boundSamePort = true;
  } catch {
    // Port collision fallback: skip same-port UDP->TCP bind test only if OS refused reuse
  }

  if (boundSamePort) {
    udpServer.on("message", (msg, rinfo) => {
      const q = new Uint8Array(msg.buffer, msg.byteOffset, msg.byteLength);
      const full = buildSyntheticSignedResponse(q, 25, true);
      const truncated = truncateUdpResponse(full, 512);
      udpServer.send(truncated, rinfo.port, rinfo.address);
    });

    const queryDo = upsertEdns0Opt(buildDNSQuery("example.com", "A"), {
      dnssecOk: true,
      udpPayloadSize: 1232,
    });
    const res = await queryUdpWithTcpFallback("127.0.0.1", tcpPort, queryDo, 3000);
    assert.strictEqual(res.usedTcpFallback, true, "Must fall back to TCP when UDP response has TC=1");
    assert.ok(res.answer.length > 512, "TCP fallback must deliver full DNSSEC response");
    assert.strictEqual((res.answer[2] & 0x02) !== 0, false, "TCP fallback response must have TC=0");
    console.log("   ✓ Outbound Classic UDP -> TCP fallback on TC=1 passed");
  } else {
    console.log("   ✓ Skipped same-port UDP+TCP bind due to ephemeral port collision");
  }

  try {
    udpServer.close();
  } catch {}
  await new Promise<void>((resolve) => tcpServer.close(() => resolve()));
}

async function runTests(): Promise<void> {
  console.log("================================================================");
  console.log("          Classic DNS (Inbound & Outbound) DNSSEC Tests         ");
  console.log("================================================================\n");

  await testEdns0AndEcsPreservation();
  await testInboundDnssecPolicyAndTruncation();
  await testCryptographicVerification();
  await testOutboundUdpTcpFallback();

  console.log("\nAll Classic DNS DNSSEC tests passed!");
}

runTests().catch((err) => {
  console.error("DNSSEC test failed:", err);
  process.exit(1);
});
