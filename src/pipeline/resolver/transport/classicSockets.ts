import { connectUniversal } from "../../../utils/sockets";
import { isNodeRuntime } from "../../../utils/tlsConfig";
import { safeNodeDnsLookup } from "../../../utils/validator";

/**
 * Reads a 2-byte framed DNS message from a ReadableStream reader (RFC 1035 / RFC 7858).
 * Handles TCP / TLS packet fragmentation and enforces a timeout.
 *
 * @param reader - ReadableStream reader for the upstream socket.
 * @param timeoutMs - Timeout duration in milliseconds.
 * @returns Complete wire-format DNS answer packet without 2-byte length header.
 */
export async function readFramedDnsResponse(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs = 5000
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let expectedBodyLength: number | null = null;

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Upstream Socket Timeout")), timeoutMs);
  });

  try {
    while (true) {
      const { value, done } = await Promise.race([reader.read(), timeoutPromise]);
      if (done || !value) {
        throw new Error("Socket closed before complete DNS response received");
      }

      chunks.push(value);
      totalBytes += value.length;

      // RFC 1035 Section 4.2.2: Max DNS TCP message is 65535 bytes + 2 bytes prefix
      if (totalBytes > 65537) {
        throw new Error("DNS upstream message exceeded maximum RFC frame length (65535 bytes)");
      }

      if (expectedBodyLength === null && totalBytes >= 2) {
        const b0 = chunks[0][0];
        const b1 = chunks[0].length > 1 ? chunks[0][1] : chunks[1][0];
        expectedBodyLength = (b0 << 8) | b1;
      }

      if (expectedBodyLength !== null && totalBytes >= 2 + expectedBodyLength) {
        const combined = new Uint8Array(totalBytes);
        let offset = 0;
        for (const chunk of chunks) {
          combined.set(chunk, offset);
          offset += chunk.length;
        }
        return combined.slice(2, 2 + expectedBodyLength);
      }
    }
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Queries an upstream DNS server over DNS over TLS (DoT - RFC 7858).
 *
 * @param host - Remote DoT hostname or IP address.
 * @param port - Remote port number (default 853).
 * @param queryRaw - Wire-format DNS query packet.
 * @param timeoutMs - Connection and read timeout in milliseconds (default 5000).
 * @returns Complete wire-format DNS answer packet.
 */
export async function queryDoT(
  host: string,
  port = 853,
  queryRaw: Uint8Array,
  timeoutMs = 5000,
  forcePqc?: boolean
): Promise<Uint8Array> {
  const socket = await connectUniversal({
    hostname: host,
    port,
    secureTransport: "on",
    forcePqc
  });

  try {
    const writer = socket.writable.getWriter();
    const reader = socket.readable.getReader();

    // RFC 7858 Section 3.3: 2-byte length prefix + DNS message
    if (queryRaw.length > 65535) {
      throw new Error(`DNS query exceeds 65535-byte DoT frame limit (${queryRaw.length} bytes)`);
    }
    const framedQuery = new Uint8Array(queryRaw.length + 2);
    framedQuery[0] = (queryRaw.length >> 8) & 0xff;
    framedQuery[1] = queryRaw.length & 0xff;
    framedQuery.set(queryRaw, 2);

    await writer.write(framedQuery);
    writer.releaseLock();

    return await readFramedDnsResponse(reader, timeoutMs);
  } finally {
    await socket.close().catch(() => {});
  }
}

/**
 * Queries an upstream DNS server over Classic TCP (RFC 1035).
 *
 * @param host - Remote TCP hostname or IP address.
 * @param port - Remote port number (default 53).
 * @param queryRaw - Wire-format DNS query packet.
 * @param timeoutMs - Connection and read timeout in milliseconds (default 5000).
 * @returns Complete wire-format DNS answer packet.
 */
export async function queryTcp(
  host: string,
  port = 53,
  queryRaw: Uint8Array,
  timeoutMs = 5000
): Promise<Uint8Array> {
  const socket = await connectUniversal({
    hostname: host,
    port,
    secureTransport: "off"
  });

  try {
    const writer = socket.writable.getWriter();
    const reader = socket.readable.getReader();

    if (queryRaw.length > 65535) {
      throw new Error(`DNS query exceeds 65535-byte TCP frame limit (${queryRaw.length} bytes)`);
    }
    const framedQuery = new Uint8Array(queryRaw.length + 2);
    framedQuery[0] = (queryRaw.length >> 8) & 0xff;
    framedQuery[1] = queryRaw.length & 0xff;
    framedQuery.set(queryRaw, 2);

    await writer.write(framedQuery);
    writer.releaseLock();

    return await readFramedDnsResponse(reader, timeoutMs);
  } finally {
    await socket.close().catch(() => {});
  }
}

/**
 * Queries an upstream DNS server over Classic UDP (RFC 1035 / RFC 6891),
 * automatically retrying over Classic TCP (RFC 7766) when the `TC` truncation bit is set
 * (e.g. for large DNSSEC-signed responses).
 *
 * Falls back to TCP directly on edge runtimes where raw UDP sockets are unavailable.
 */
export async function queryUdpWithTcpFallback(
  host: string,
  port = 53,
  queryRaw: Uint8Array,
  timeoutMs = 5000
): Promise<{ answer: Uint8Array; usedTcpFallback: boolean }> {
  if (!isNodeRuntime()) {
    const tcpAnswer = await queryTcp(host, port, queryRaw, timeoutMs);
    return { answer: tcpAnswer, usedTcpFallback: true };
  }

  const dgram = await import("node:dgram");
  const net = await import("node:net");

  let targetIp = host;
  let family = net.isIP(host);
  if (!family) {
    const resolved = await new Promise<{ address: string; family: number }>((resolve, reject) => {
      safeNodeDnsLookup(host, {}, (err: any, address: any, fam: any) => {
        if (err || !address) {
          reject(err || new Error(`DNS lookup failed for UDP upstream ${host}`));
          return;
        }
        resolve({ address: String(address), family: Number(fam) || (net.isIPv6(String(address)) ? 6 : 4) });
      });
    });
    targetIp = resolved.address;
    family = resolved.family;
  }

  const udpAnswer = await new Promise<Uint8Array>((resolve, reject) => {
    const socket = dgram.createSocket(family === 6 ? "udp6" : "udp4");
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // ignore close error
      }
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error("Upstream UDP Socket Timeout"));
    }, timeoutMs);

    socket.on("error", (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    socket.on("message", (msg: Uint8Array, rinfo: { address: string; port: number }) => {
      if (settled) return;
      const cleanRemote = rinfo.address.replace(/^::ffff:/, "");
      const cleanTarget = targetIp.replace(/^::ffff:/, "");
      if (cleanRemote !== cleanTarget || rinfo.port !== port) {
        return; // Ignore spoofed off-path packets from wrong source
      }
      if (msg.length < 12 || msg[0] !== queryRaw[0] || msg[1] !== queryRaw[1]) {
        return; // Ignore mismatched DNS transaction ID
      }
      settled = true;
      const copy = new Uint8Array(msg.length);
      copy.set(msg);
      cleanup();
      resolve(copy);
    });

    socket.send(queryRaw, port, targetIp, (err: Error | null) => {
      if (err && !settled) {
        settled = true;
        cleanup();
        reject(err);
      }
    });
  });

  // RFC 1035 / RFC 7766: if TC bit (byte 2 bit 1 = 0x02) is set, retry over TCP
  if (udpAnswer.length >= 3 && (udpAnswer[2] & 0x02) !== 0) {
    const tcpAnswer = await queryTcp(host, port, queryRaw, timeoutMs);
    return { answer: tcpAnswer, usedTcpFallback: true };
  }

  return { answer: udpAnswer, usedTcpFallback: false };
}
