import {
  MNEMONIC_WORD_COUNT,
  LEGACY_RECOVERY_GROUP_COUNT,
  LEGACY_RECOVERY_GROUP_LENGTH,
} from "../../utils/auth";

export function parseWordSlots(val: string): string[] {
  const normalized = val.replace(/\r?\n/g, " ").toLowerCase();
  const rawTokens = normalized ? normalized.split(/[\s-]+/) : [];
  const slots: string[] = [];
  for (let i = 0; i < MNEMONIC_WORD_COUNT; i++) {
    slots.push((rawTokens[i] || "").replace(/[^a-z]/g, ""));
  }
  return slots;
}

export function parseLegacyGroups(val: string): string[] {
  const digits = val.replace(/\D/g, "").slice(0, LEGACY_RECOVERY_GROUP_COUNT * LEGACY_RECOVERY_GROUP_LENGTH);
  const groups: string[] = [];
  for (let i = 0; i < LEGACY_RECOVERY_GROUP_COUNT; i++) {
    groups.push(digits.slice(i * LEGACY_RECOVERY_GROUP_LENGTH, (i + 1) * LEGACY_RECOVERY_GROUP_LENGTH));
  }
  return groups;
}

export function serializeWordSlots(slots: string[]): string {
  const trimmed = [...slots];
  while (trimmed.length > 0 && trimmed[trimmed.length - 1] === "") {
    trimmed.pop();
  }
  return trimmed.join(" ");
}
