import React from "react";
import { Section, SectionCard, Tag, Intent } from "@blueprintjs/core";
import { Activity, Lock } from "lucide-react";
import { clsx } from "clsx";
import { useTranslation } from "react-i18next";
import { formatDateTime } from "../../../../utils/date";
import type { LogEntry } from "../../types";
import { DetailItem } from "./DetailItem";
import { RequestProtocolBadge, deriveUpstreamProtocol } from "../RequestProtocolBadge";
import { DomainIcon } from "../../../../components/DomainIcon";
import { Skeleton } from "../../../../components/skeletons";

export interface BasicInfoSectionProps {
  selectedLog: LogEntry;
  detailedLog: LogEntry | null;
  loading: boolean;
}

export const BasicInfoSection: React.FC<BasicInfoSectionProps> = ({
  selectedLog,
  detailedLog,
  loading,
}) => {
  const { t } = useTranslation();
  const effectiveEncryptVersion =
    detailedLog?.encrypt_version ??
    selectedLog.encrypt_version ??
    (detailedLog?.kem_key_id || selectedLog.kem_key_id ? 2 : 0);
  const isEncrypted =
    effectiveEncryptVersion > 0 ||
    Boolean(selectedLog.kem_key_id || selectedLog.encrypted_payload || detailedLog?.kem_key_id || detailedLog?.encrypted_payload);
  const isPqc =
    effectiveEncryptVersion >= 2 ||
    Boolean(selectedLog.kem_key_id || detailedLog?.kem_key_id);
  const isEncryptedLocked = isEncrypted && (!selectedLog.domain || selectedLog.domain === "[Encrypted]");

  return (
    <Section title={t("logs.basicInfo")} icon={<Activity size={16} />} className="shadow-none! rounded-lg!">
      <SectionCard>
        <div className="space-y-3">
          <DetailItem
            label={t("logs.detailDomain")}
            value={
              <div className="flex items-center gap-2 justify-end font-bold">
                {isEncryptedLocked ? (
                  <Lock size={14} className="text-amber-500" />
                ) : (
                  <DomainIcon domain={selectedLog.domain} fallbackMode="none" />
                )}
                <span className={clsx({ "italic text-gray-400 dark:text-gray-500": isEncryptedLocked })}>
                  {isEncryptedLocked ? t("logs.encryptedRecord", "[加密记录]") : selectedLog.domain}
                </span>
              </div>
            }
            bold
          />
          <DetailItem label={t("logs.detailType")} value={selectedLog.record_type} />
          <DetailItem
            label={t("logs.detailProtocol", "请求类型")}
            value={detailedLog?.protocol || selectedLog.protocol || "-"}
          />
          <DetailItem
            label={t("logs.detailLatency")}
            value={selectedLog.latency ? `${selectedLog.latency} ms` : "-"}
          />
          <DetailItem
            label={t("logs.detailTtl", "TTL")}
            value={(() => {
              const ttlVal = detailedLog?.ttl ?? selectedLog.ttl;
              if (ttlVal !== undefined && ttlVal !== null) {
                return `${ttlVal} s`;
              }
              return loading ? <Skeleton className="h-3.5 w-12 inline-block" /> : "-";
            })()}
          />
          <DetailItem
            label={t("logs.detailAccessPoint")}
            value={
              (() => {
                const apName = detailedLog?.access_point_name || selectedLog.access_point_name;
                const apId = detailedLog?.access_point_id || selectedLog.access_point_id;

                if (apName) {
                  return apId && apId !== apName ? (
                    <span title={apId} className="cursor-help">
                      {apName}
                    </span>
                  ) : (
                    apName
                  );
                }
                if (apId) {
                  return <span className="font-mono text-xs">{apId}</span>;
                }
                if (loading) {
                  return <Skeleton className="h-3.5 w-20 inline-block" />;
                }
                return "-";
              })()
            }
          />
          <DetailItem
            label={t("logs.detailProfile")}
            value={
              detailedLog?.profile_name || detailedLog?.client_ip || selectedLog.client_ip || (loading ? <Skeleton className="h-3.5 w-20 inline-block" /> : "-")
            }
          />
          <DetailItem
            label={t("logs.detailTime")}
            value={formatDateTime(new Date(selectedLog.timestamp * 1000))}
          />
          <DetailItem
            label={t("logs.detailStatus")}
            value={
              <Tag
                minimal
                intent={
                  selectedLog.action === "PASS"
                    ? Intent.SUCCESS
                    : selectedLog.action === "BLOCK"
                    ? Intent.DANGER
                    : Intent.WARNING
                }
              >
                {selectedLog.action}
              </Tag>
            }
          />
          <DetailItem
            label={t("logs.detailUpstream")}
            value={(() => {
              const upstreamVal = detailedLog?.upstream || selectedLog.upstream;
              const upstreamProtoVal =
                detailedLog?.upstream_protocol || selectedLog.upstream_protocol;
              if (!upstreamVal) {
                return loading ? <Skeleton className="h-3.5 w-28 inline-block" /> : "-";
              }
              const upstreamProtocol = upstreamProtoVal || deriveUpstreamProtocol(upstreamVal);
              return (
                <div className="flex items-center justify-end gap-1.5">
                  {upstreamProtocol && <RequestProtocolBadge protocol={upstreamProtocol} />}
                  <span className="break-all">{upstreamVal}</span>
                </div>
              );
            })()}
          />
          <DetailItem
            label={t("logs.detailReason")}
            value={selectedLog.reason || t("logs.detailNoReason")}
            italic
          />
          <DetailItem
            label={t("logs.detailECS")}
            value={detailedLog?.ecs || selectedLog.ecs || (loading ? <Skeleton className="h-3.5 w-24 inline-block" /> : "-")}
            italic
          />
          <DetailItem
            label={t("logs.detailIsClientEncrypted", "是否用户端加密")}
            value={
              isEncrypted ? (
                <div className="flex items-center gap-1.5 justify-end">
                  <Lock size={13} className={isEncryptedLocked ? "text-amber-500" : "text-emerald-500"} />
                  <span
                    className={clsx(
                      "text-xs font-medium",
                      isEncryptedLocked ? "text-amber-600 dark:text-amber-400" : "text-emerald-600 dark:text-emerald-400"
                    )}
                  >
                    {isEncryptedLocked
                      ? t("logs.encryptedLocked", "是 (未解锁)")
                      : t("logs.encryptedYes", "是")}
                    {isPqc ? " (PQC)" : ""}
                  </span>
                </div>
              ) : (
                <span className="text-xs text-gray-400 dark:text-gray-500">
                  {t("logs.notEncrypted", "否")}
                </span>
              )
            }
          />
        </div>
      </SectionCard>
    </Section>
  );
};
