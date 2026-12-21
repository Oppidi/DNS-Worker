/**
 * @file handshake.ts
 * @description Single-shot raw TLS 1.3 ClientHello ECH probe over `node:net` and `node:crypto`.
 */

import { isForcePqcEnabled } from "../../tlsConfig";
import type { SingleProbeOutcome } from "./types";
import {
  buildSniExtension,
  buildTlsExtension,
  concatBytes,
  extractRetryConfigsFromPlaintext,
  intToBytes,
  parseFirstDraft13EchConfig,
  readUint16BE,
} from "./wire";

/**
 * Performs a single lightweight TLS 1.3 ClientHello ECH probe directly against `targetIp:443`
 * using Node's `node:net` and `node:crypto`. Inspects `ServerHello.random[24..31]` for RFC draft-13
 * `ech accept confirmation` and decrypts `EncryptedExtensions` to detect `retry_configs`.
 *
 * @param targetIp - Edge IP address to connect to on port 443.
 * @param innerHostname - Inner ECH target hostname.
 * @param echConfigBase64 - Base64-encoded ECHConfigList used to seal the inner ClientHello.
 * @param timeoutMs - Socket idle timeout in milliseconds.
 * @param forcePqc - When `true`, skips raw classical/ECH-HPKE TLS probing.
 * @returns Probe outcome, or `null` if inconclusive / skipped / failed.
 */
export async function probeEchHandshakeOnce(
  targetIp: string,
  innerHostname: string,
  echConfigBase64: string,
  timeoutMs: number,
  forcePqc: boolean = isForcePqcEnabled()
): Promise<SingleProbeOutcome | null> {
  if (forcePqc) {
    // Under FORCE_PQC=true, never initiate a raw classical/ECH-HPKE TLS probe over node:net
    return null;
  }
  const cfg = parseFirstDraft13EchConfig(echConfigBase64);
  if (!cfg) return null;

  const net = await import("node:net");
  const crypto = await import("node:crypto");

  const asciiBytes = (s: string): Uint8Array => Buffer.from(s, "ascii");
  const hkdfExpandLabel = (secret: Uint8Array, label: string, ctx: Uint8Array, len: number): Uint8Array => {
    const fullLabel = asciiBytes(`tls13 ${label}`);
    const info = concatBytes(
      intToBytes(len, 2),
      new Uint8Array([fullLabel.length]),
      fullLabel,
      new Uint8Array([ctx.length]),
      ctx
    );
    const out = crypto.createHmac("sha256", secret).update(concatBytes(info, new Uint8Array([1]))).digest();
    return new Uint8Array(out.subarray(0, len));
  };
  const labeledExtract = (salt: Uint8Array, suiteId: Uint8Array, label: string, ikm: Uint8Array): Uint8Array => {
    const labeledIkm = concatBytes(asciiBytes("HPKE-v1"), suiteId, asciiBytes(label), ikm);
    const key = salt.length > 0 ? salt : new Uint8Array(32);
    return new Uint8Array(crypto.createHmac("sha256", key).update(labeledIkm).digest());
  };
  const labeledExpand = (prk: Uint8Array, suiteId: Uint8Array, label: string, info: Uint8Array, len: number): Uint8Array => {
    const labeledInfo = concatBytes(intToBytes(len, 2), asciiBytes("HPKE-v1"), suiteId, asciiBytes(label), info);
    const out = crypto.createHmac("sha256", prk).update(concatBytes(labeledInfo, new Uint8Array([1]))).digest();
    return new Uint8Array(out.subarray(0, len));
  };

  // Ephemeral X25519 key_share for TLS 1.3 handshake
  const tlsKp = crypto.generateKeyPairSync("x25519");
  const tlsPubSpki = tlsKp.publicKey.export({ format: "der", type: "spki" });
  const tlsPub = new Uint8Array(tlsPubSpki.subarray(tlsPubSpki.length - 32));

  const baseExts: Uint8Array[] = [
    // Prefer hybrid PQC group (0x11ec = X25519MLKEM768) with classical X25519 (0x001d) fallback
    buildTlsExtension(0x000a, Buffer.from("000411ec001d", "hex")),
    buildTlsExtension(0x000d, Buffer.from("00080403080404010503", "hex")),
    buildTlsExtension(0x002b, Buffer.from("020304", "hex")),
    buildTlsExtension(0x002d, Buffer.from("0101", "hex")),
    buildTlsExtension(0x0033, concatBytes(intToBytes(36, 2), intToBytes(0x001d, 2), intToBytes(32, 2), tlsPub)),
    buildTlsExtension(0x0010, Buffer.from("0003026832", "hex")),
  ];

  const innerRand = new Uint8Array(crypto.randomBytes(32));
  const outerRand = new Uint8Array(crypto.randomBytes(32));
  const sid = new Uint8Array(crypto.randomBytes(32));
  const tlsHdrSuffix = concatBytes(Buffer.from("00021301", "hex"), Buffer.from("0100", "hex"));

  const innerExts = concatBytes(buildSniExtension(innerHostname), ...baseExts, buildTlsExtension(0xfe0d, new Uint8Array([0x01])));
  const encodedInner = concatBytes(Buffer.from("0303", "hex"), innerRand, new Uint8Array([0x00]), tlsHdrSuffix, intToBytes(innerExts.length, 2), innerExts);

  const chInnerBody = concatBytes(Buffer.from("0303", "hex"), innerRand, new Uint8Array([sid.length]), sid, tlsHdrSuffix, intToBytes(innerExts.length, 2), innerExts);
  const chInnerMsg = concatBytes(new Uint8Array([0x01]), intToBytes(chInnerBody.length, 3), chInnerBody);

  // HPKE SetupBaseS: DHKEM(X25519, HKDF-SHA256), KDF=HKDF-SHA256 (0x0001), AEAD=AES-128-GCM (0x0001)
  const hpkeKp = crypto.generateKeyPairSync("x25519");
  const pkESpki = hpkeKp.publicKey.export({ format: "der", type: "spki" });
  const pkE = new Uint8Array(pkESpki.subarray(pkESpki.length - 32));
  const pkRSpki = concatBytes(Buffer.from("302a300506032b656e032100", "hex"), cfg.pk);
  const dh = new Uint8Array(crypto.diffieHellman({
    privateKey: hpkeKp.privateKey,
    publicKey: crypto.createPublicKey({ key: Buffer.from(pkRSpki), format: "der", type: "spki" }),
  }));

  const kemSuite = concatBytes(asciiBytes("KEM"), intToBytes(0x0020, 2));
  const eaePrk = labeledExtract(new Uint8Array(0), kemSuite, "eae_prk", dh);
  const sharedSecret = labeledExpand(eaePrk, kemSuite, "shared_secret", concatBytes(pkE, cfg.pk), 32);

  const hpkeInfo = concatBytes(asciiBytes("tls ech\0"), cfg.echConfig);
  const hpkeSuite = concatBytes(asciiBytes("HPKE"), intToBytes(0x0020, 2), intToBytes(0x0001, 2), intToBytes(0x0001, 2));
  const pskIdHash = labeledExtract(new Uint8Array(0), hpkeSuite, "psk_id_hash", new Uint8Array(0));
  const infoHash = labeledExtract(new Uint8Array(0), hpkeSuite, "info_hash", hpkeInfo);
  const ksContext = concatBytes(new Uint8Array([0x00]), pskIdHash, infoHash);
  const secret = labeledExtract(sharedSecret, hpkeSuite, "secret", new Uint8Array(0));
  const hpkeKey = labeledExpand(secret, hpkeSuite, "key", ksContext, 16);
  const hpkeNonce = labeledExpand(secret, hpkeSuite, "base_nonce", ksContext, 12);

  const makeOuterBody = (echPayload: Uint8Array): Uint8Array => {
    const outerExts = concatBytes(buildSniExtension(cfg.publicName), ...baseExts, buildTlsExtension(0xfe0d, echPayload));
    return concatBytes(Buffer.from("0303", "hex"), outerRand, new Uint8Array([sid.length]), sid, tlsHdrSuffix, intToBytes(outerExts.length, 2), outerExts);
  };

  const ctLen = encodedInner.length + 16;
  const zeroPayload = concatBytes(
    new Uint8Array([0x00]),
    intToBytes(0x0001, 2),
    intToBytes(0x0001, 2),
    new Uint8Array([cfg.configId]),
    intToBytes(pkE.length, 2),
    pkE,
    intToBytes(ctLen, 2),
    new Uint8Array(ctLen)
  );
  const aad = makeOuterBody(zeroPayload);
  const seal = crypto.createCipheriv("aes-128-gcm", hpkeKey, hpkeNonce);
  seal.setAAD(aad);
  const ct = concatBytes(new Uint8Array(seal.update(encodedInner)), new Uint8Array(seal.final()), new Uint8Array(seal.getAuthTag()));

  const realPayload = concatBytes(
    new Uint8Array([0x00]),
    intToBytes(0x0001, 2),
    intToBytes(0x0001, 2),
    new Uint8Array([cfg.configId]),
    intToBytes(pkE.length, 2),
    pkE,
    intToBytes(ct.length, 2),
    ct
  );
  const outerBody = makeOuterBody(realPayload);
  const chOuterMsg = concatBytes(new Uint8Array([0x01]), intToBytes(outerBody.length, 3), outerBody);
  const wireRecord = concatBytes(Buffer.from("160301", "hex"), intToBytes(chOuterMsg.length, 2), chOuterMsg);

  return new Promise<SingleProbeOutcome | null>((resolve) => {
    let settled = false;
    const socket = net.connect(443, targetIp, () => {
      socket.write(wireRecord);
    });
    const chunks: Uint8Array[] = [];
    const finish = (result: SingleProbeOutcome | null): void => {
      if (!settled) {
        settled = true;
        socket.destroy();
        resolve(result);
      }
    };

    socket.setTimeout(timeoutMs, () => finish(null));
    socket.on("error", () => finish(null));

    socket.on("data", (chunk: Buffer) => {
      chunks.push(new Uint8Array(chunk));
      const all = concatBytes(...chunks);
      if (all.length < 5) return;

      if (all[0] === 0x15) {
        // Immediate TLS fatal alert before ServerHello
        finish(null);
        return;
      }

      if (all[0] !== 0x16) return;
      const shLen = readUint16BE(all, 3);
      if (all.length < 5 + shLen) return;

      const evaluateServerRecords = (): void => {
        const full = concatBytes(...chunks);
        try {
          const shMsg = full.subarray(5, 5 + shLen);
          if (shMsg.length < 40) {
            finish(null);
            return;
          }

          const shZeroed = new Uint8Array(shMsg);
          shZeroed.fill(0, 4 + 2 + 24, 4 + 2 + 32);
          const srvRandLast8 = shMsg.subarray(4 + 2 + 24, 4 + 2 + 32);
          const confirmHash = new Uint8Array(crypto.createHash("sha256").update(chInnerMsg).update(shZeroed).digest());
          const echSecret = new Uint8Array(crypto.createHmac("sha256", new Uint8Array(32)).update(innerRand).digest());
          const expectedAccept = hkdfExpandLabel(echSecret, "ech accept confirmation", confirmHash, 8);
          const echAccepted = Buffer.from(srvRandLast8).equals(Buffer.from(expectedAccept));

          if (echAccepted) {
            finish({ accepted: true });
            return;
          }

          // Locate ServerHello key_share to decrypt EncryptedExtensions and look for retry_configs
          let off = 4 + 2 + 32;
          off += 1 + shMsg[off];
          off += 2 + 1;
          if (off + 2 > shMsg.length) {
            finish({ accepted: false });
            return;
          }
          const shExtsLen = readUint16BE(shMsg, off);
          off += 2;
          const end = Math.min(shMsg.length, off + shExtsLen);
          let srvPub: Uint8Array | null = null;
          while (off + 4 <= end) {
            const extType = readUint16BE(shMsg, off);
            const extLen = readUint16BE(shMsg, off + 2);
            if (extType === 0x0033 && extLen >= 36 && off + 8 + 32 <= end) {
              srvPub = shMsg.subarray(off + 8, off + 8 + 32);
              break;
            }
            off += 4 + extLen;
          }

          if (!srvPub) {
            finish({ accepted: false });
            return;
          }

          const srvSpki = concatBytes(Buffer.from("302a300506032b656e032100", "hex"), srvPub);
          const shared = new Uint8Array(crypto.diffieHellman({
            privateKey: tlsKp.privateKey,
            publicKey: crypto.createPublicKey({ key: Buffer.from(srvSpki), format: "der", type: "spki" }),
          }));
          const earlySecret = new Uint8Array(crypto.createHmac("sha256", new Uint8Array(32)).update(new Uint8Array(32)).digest());
          const emptyHash = new Uint8Array(crypto.createHash("sha256").update("").digest());
          const derived = hkdfExpandLabel(earlySecret, "derived", emptyHash, 32);
          const hsSecret = new Uint8Array(crypto.createHmac("sha256", derived).update(shared).digest());
          const trHash = new Uint8Array(crypto.createHash("sha256").update(chOuterMsg).update(shMsg).digest());
          const sHsTraffic = hkdfExpandLabel(hsSecret, "s hs traffic", trHash, 32);
          const hsKey = hkdfExpandLabel(sHsTraffic, "key", new Uint8Array(0), 16);
          const hsIv = hkdfExpandLabel(sHsTraffic, "iv", new Uint8Array(0), 12);

          let recOff = 5 + shLen;
          let retryConfigBase64: string | undefined;
          while (recOff + 5 <= full.length) {
            const recType = full[recOff];
            const recLen = readUint16BE(full, recOff + 3);
            if (recOff + 5 + recLen > full.length) break;
            if (recType === 0x17 && recLen > 16) {
              const ctRec = full.subarray(recOff + 5, recOff + 5 + recLen);
              const aadRec = full.subarray(recOff, recOff + 5);
              const dec = crypto.createDecipheriv("aes-128-gcm", hsKey, hsIv);
              dec.setAAD(aadRec);
              dec.setAuthTag(ctRec.subarray(ctRec.length - 16));
              const pt = concatBytes(new Uint8Array(dec.update(ctRec.subarray(0, ctRec.length - 16))), new Uint8Array(dec.final()));
              retryConfigBase64 = extractRetryConfigsFromPlaintext(pt);
              break;
            }
            recOff += 5 + recLen;
          }

          finish({ accepted: false, retryConfigBase64 });
        } catch {
          finish(null);
        }
      };

      // Check immediately if encrypted handshake record already arrived in the first TCP segment, otherwise wait briefly
      if (all.length > 5 + shLen + 20) {
        let off = 5 + shLen;
        let hasAppData = false;
        while (off + 5 <= all.length) {
          const rt = all[off];
          const rl = readUint16BE(all, off + 3);
          if (rt === 0x17 && off + 5 + rl <= all.length) {
            hasAppData = true;
            break;
          }
          off += 5 + rl;
        }
        if (hasAppData) {
          evaluateServerRecords();
          return;
        }
      }
      setTimeout(evaluateServerRecords, 250);
    });
  });
}
