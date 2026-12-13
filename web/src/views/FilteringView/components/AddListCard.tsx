import React from "react";
import { Card, Elevation, InputGroup, Button, PopoverNext, Intent, Menu, MenuItem } from "@blueprintjs/core";
import { useTranslation } from "react-i18next";
import { usePresetLists } from "../hooks";
import type {  FilterList  } from "../types";

export interface AddListCardProps {
  newUrl: string;
  setNewUrl: (url: string) => void;
  onAddList: (url?: string) => void;
  syncing: boolean;
  loading: boolean;
  lists: FilterList[];
  systemListsOnly?: boolean;
  onDisabledClick?: () => void;
}

export const AddListCard: React.FC<AddListCardProps> = ({ newUrl, setNewUrl, onAddList, syncing, loading, lists, systemListsOnly = false, onDisabledClick }) => {
  const { t } = useTranslation();
  const PRESET_LISTS = usePresetLists();

  const presetMenu = (
    <Menu className="min-w-96">
      {PRESET_LISTS.map((preset, i) => (
        <MenuItem
          key={i}
          text={preset.label}
          onClick={() => onAddList(preset.url)}
          disabled={lists.some((l) => l.url === preset.url)}
          labelElement={
            <div className="flex flex-col items-end text-right">
              <span className="text-[9px] opacity-85 max-w-xl truncate" title={preset.url}>
                {preset.url}
              </span>
            </div>
          }
        />
      ))}
    </Menu>
  );

  return (
    <Card elevation={Elevation.ONE} className="mb-6">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (systemListsOnly) {
            onDisabledClick?.();
            return;
          }
          if (!syncing && !loading) {
            onAddList();
          }
        }}
      >
        <div
          className="flex gap-2 flex-col sm:flex-row"
          onClickCapture={(e) => {
            if (systemListsOnly) {
              e.preventDefault();
              e.stopPropagation();
              onDisabledClick?.();
            }
          }}
        >
          <InputGroup
            fill
            size="large"
            placeholder={t("filtering.urlPlaceholder")}
            value={newUrl}
            onChange={(e) => setNewUrl(e.target.value)}
            disabled={systemListsOnly}
            leftIcon="globe"
            rightElement={
              <PopoverNext content={presetMenu} placement="bottom-end" animation="minimal" arrow={false} usePortal={true} disabled={systemListsOnly}>
                <Button type="button" variant="minimal" icon="chevron-down" disabled={systemListsOnly} />
              </PopoverNext>
            }
          />
          <Button
            type="submit"
            intent={Intent.PRIMARY}
            size="large"
            icon="plus"
            className="shrink-0"
            loading={syncing || loading}
            disabled={syncing || loading || systemListsOnly}
          >
            {t("filtering.addSubscription")}
          </Button>
        </div>
      </form>
    </Card>
  );
};
