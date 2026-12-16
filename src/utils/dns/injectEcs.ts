/**
 * injectEcs.ts — RFC 7871 EDNS Client Subnet 注入工具
 *
 * 将 ECS OPT 记录直接写入 DNS 查询的线格式（wire format），确保所有
 * 支持 EDNS0 的上游（包括 ControlD、NextDNS 等非 Google DoH 服务）
 * 均能正确读取到 ECS 信息。
 *
 * OPT RR 结构（RFC 6891 §6.1）:
 *   NAME     : 0x00               (root)
 *   TYPE     : 0x0029             (OPT = 41)
 *   CLASS    : 0x1000             (UDP payload size = 4096)
 *   TTL      : 0x00000000         (extended RCODE + flags)
 *   RDLENGTH : variable
 *   RDATA    : option list
 *
 * ECS Option（RFC 7871 §6）:
 *   OPTION-CODE   : 0x0008        (ECS = 8)
 *   OPTION-LENGTH : variable
 *   FAMILY        : 0x0001 (IPv4) | 0x0002 (IPv6)
 *   SOURCE PREFIX : prefix length (e.g. 24)
 *   SCOPE PREFIX  : 0x00          (client must send 0)
 *   ADDRESS       : network address, truncated to ⌈SOURCE_PREFIX/8⌉ bytes
 */

import { upsertEdns0Opt } from "./edns";

/** ECS OPTION-CODE（RFC 7871） */
const ECS_OPTION_CODE = 8;

/**
 * 解析 CIDR 字符串，返回地址族、前缀长度和网络字节。
 * 对地址按前缀长度截断，保证不发送超出前缀的主机位。
 *
 * @param cidr - 形如 "159.223.80.0/20" 或 "2400:6180::/48" 的字符串
 * @returns 解析结果，或 null（格式非法时）
 */
function parseCidr(cidr: string): { family: 1 | 2; prefixLen: number; addrBytes: Uint8Array } | null {
  const slashIdx = cidr.lastIndexOf('/');
  if (slashIdx === -1) return null;

  const addr = cidr.slice(0, slashIdx);
  const prefixLen = parseInt(cidr.slice(slashIdx + 1), 10);
  if (isNaN(prefixLen)) return null;

  if (addr.includes(':')) {
    // IPv6
    const bytes = ipv6ToBytes(addr);
    if (!bytes) return null;
    if (prefixLen < 0 || prefixLen > 128) return null;
    const addrBytes = maskBytes(bytes, prefixLen);
    return { family: 2, prefixLen, addrBytes };
  } else {
    // IPv4
    const parts = addr.split('.').map(Number);
    if (parts.length !== 4 || parts.some(p => isNaN(p) || p < 0 || p > 255)) return null;
    if (prefixLen < 0 || prefixLen > 32) return null;
    const bytes = new Uint8Array(parts);
    const addrBytes = maskBytes(bytes, prefixLen);
    return { family: 1, prefixLen, addrBytes };
  }
}

/** 将字节数组截断到 ⌈prefixLen/8⌉ 字节，余量主机位清零。 */
function maskBytes(bytes: Uint8Array, prefixLen: number): Uint8Array {
  const byteLen = Math.ceil(prefixLen / 8);
  const masked = new Uint8Array(byteLen);
  for (let i = 0; i < byteLen; i++) {
    masked[i] = bytes[i] ?? 0;
  }
  // 最后一个字节中，超出 prefixLen 的位清零
  const lastByteBits = prefixLen % 8;
  if (lastByteBits !== 0 && byteLen > 0) {
    masked[byteLen - 1] &= (0xff << (8 - lastByteBits)) & 0xff;
  }
  return masked;
}

/** 将 IPv6 地址（含 ::）展开为 16 字节 Uint8Array。 */
function ipv6ToBytes(addr: string): Uint8Array | null {
  try {
    // 处理 :: 展开
    const parts = addr.split('::');
    if (parts.length > 2) return null;

    const left = parts[0] ? parts[0].split(':') : [];
    const right = parts[1] ? parts[1].split(':') : [];
    const missing = 8 - left.length - right.length;
    const groups = [...left, ...Array(missing).fill('0'), ...right];

    if (groups.length !== 8) return null;

    const bytes = new Uint8Array(16);
    for (let i = 0; i < 8; i++) {
      const val = parseInt(groups[i], 16);
      if (isNaN(val)) return null;
      bytes[i * 2]     = (val >> 8) & 0xff;
      bytes[i * 2 + 1] = val & 0xff;
    }
    return bytes;
  } catch {
    return null;
  }
}

/**
 * 构建单个 ECS EDNS0 option 的二进制编码（不含外层 OPT RR 头部）。
 *
 * @param cidr - 要注入的 CIDR 字符串
 * @returns ECS option data Uint8Array，或 null（cidr 非法时）
 */
function buildEcsOptionData(cidr: string): Uint8Array | null {
  const parsed = parseCidr(cidr);
  if (!parsed) return null;

  const { family, prefixLen, addrBytes } = parsed;
  const ecsData = new Uint8Array(4 + addrBytes.length);
  ecsData[0] = (family >> 8) & 0xff;
  ecsData[1] = family & 0xff;
  ecsData[2] = prefixLen;
  ecsData[3] = 0x00; // SCOPE PREFIX-LENGTH (always 0 in queries)
  ecsData.set(addrBytes, 4);
  return ecsData;
}

/**
 * 将 ECS OPT RR 注入到现有的 DNS 查询报文中，返回修改后的新报文。
 *
 * 策略：
 * - 若报文已包含 OPT RR（ARCOUNT > 0 且存在 TYPE=41 记录），保留其 UDP payload size、
 *   extended RCODE、DNSSEC-OK (DO) 位以及所有非 ECS 选项，仅替换/追加 ECS option。
 * - 若报文没有 OPT RR，在 Additional 区末尾附加一个新的 OPT RR 并将 ARCOUNT +1。
 *
 * @param raw - 原始 DNS 查询的线格式字节
 * @param cidr - 要注入的 ECS 网络前缀，格式 "a.b.c.d/N" 或 "::x/N"
 * @returns 注入 ECS 后的新 DNS 查询字节，或原始字节（cidr 非法时回退）
 */
export function injectEcsIntoQuery(raw: Uint8Array, cidr: string): Uint8Array {
  const ecsData = buildEcsOptionData(cidr);
  if (!ecsData) {
    console.warn(`[ECS] Invalid CIDR "${cidr}", skipping injection.`);
    return raw;
  }

  if (raw.length < 12) return raw;

  return upsertEdns0Opt(raw, {
    replaceOption: {
      code: ECS_OPTION_CODE,
      data: ecsData,
    },
  });
}
