import React from "react";
import { Section, SectionCard, Tag } from "@blueprintjs/core";
import { User, MapPin } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { LogEntry } from "../../types";
import { getFlagEmoji } from "../../../../utils/getFlagEmoji";
import { extractDestGeoDetails, formatCountryTitle } from "../../utils/logDisplay";
import { Skeleton, SkeletonText } from "../../../../components/skeletons";

export interface NetworkDetailsSectionProps {
  selectedLog: LogEntry;
  detailedLog: LogEntry | null;
  loading: boolean;
}

export const NetworkDetailsSection: React.FC<NetworkDetailsSectionProps> = ({
  selectedLog,
  detailedLog,
  loading,
}) => {
  const { t, i18n } = useTranslation();

  const clientIp = detailedLog?.client_ip || selectedLog.client_ip;
  const clientCountry = detailedLog?.geo_country || selectedLog.geo_country;
  const clientCountryTitle = formatCountryTitle(clientCountry, undefined, i18n.language, t);

  const destGeo = extractDestGeoDetails(detailedLog, selectedLog);
  const destCountryCode = destGeo.countryCode;
  const destCountry = detailedLog?.dest_country || selectedLog.dest_country;
  const geoDetails =
    destGeo.locationTitle || destGeo.isp || destGeo.as
      ? {
          locationTitle: destGeo.locationTitle,
          isp: destGeo.isp,
          as: destGeo.as,
        }
      : null;

  return (
    <Section title={t("logs.networkDetails")} icon={<User size={16} />} className="shadow-none! rounded-lg!">
      <SectionCard>
        <div className="space-y-4">
          {/* Client (Source) */}
          <div>
            <div className="text-[10px] uppercase font-bold opacity-50 mb-1">
              {t("logs.clientSource")}
            </div>
            <div className="flex justify-between items-center">
              <span className="font-mono">
                {clientIp || (loading ? <Skeleton className="h-3.5 w-28 inline-block" /> : "-")}
              </span>
              {(clientCountry || loading) && (
                <Tag minimal title={clientCountryTitle}>
                  {clientCountry ? getFlagEmoji(clientCountry) : "-"}
                </Tag>
              )}
            </div>
          </div>

          {/* Destination */}
          <div>
            <div className="flex justify-between items-center mb-1">
              <div className="text-[10px] uppercase font-bold opacity-50">
                {t("logs.destination")}
              </div>
              {(destCountryCode || loading) && (
                <Tag minimal title={destCountry || destCountryCode || "Unknown"}>
                  {destCountryCode ? getFlagEmoji(destCountryCode) : "-"}
                </Tag>
              )}
            </div>

            {loading && !geoDetails ? (
              <div className="bg-gray-50 dark:bg-gray-800 p-3 rounded-lg mt-1">
                <SkeletonText lines={2} lastLineWidth="w-1/2" />
              </div>
            ) : geoDetails ? (
              <div className="bg-gray-50 dark:bg-gray-800 p-3 rounded-lg mt-1">
                <div className="flex items-start gap-3">
                  <MapPin size={16} className="oklch(60.9% 0.126 221.723) mt-1 shrink-0" />
                  <div>
                    {geoDetails.locationTitle && (
                      <div className="font-bold text-sm">
                        {geoDetails.locationTitle}
                      </div>
                    )}
                    {(geoDetails.isp || geoDetails.as) && (
                      <div className="text-xs opacity-70 mt-1">
                        {geoDetails.isp}
                        {geoDetails.as && <span className="opacity-60 block mt-0.5">{geoDetails.as}</span>}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            ) : (
              <div className="text-xs opacity-50 py-1">-</div>
            )}
          </div>
        </div>
      </SectionCard>
    </Section>
  );
};
