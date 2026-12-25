import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { useState } from "react";
import { Intent } from "@blueprintjs/core";
import { useTranslation } from "react-i18next";
import type { AccessPoint } from "../../../types/auth";
import { DEFAULT_ACCESS_POINT_DEVICE_TYPE } from "../../../constants/deviceTypes";
import { AP_NAME_REGEX } from "../../../utils/auth";
import {
  createAccessPoint,
  updateAccessPoint,
  rotateAccessPointToken,
  deleteAccessPoint,
} from "../../../services";

export interface UseAccessPointsProps {
  accessPoints: AccessPoint[];
  setAccessPoints?: Dispatch<SetStateAction<AccessPoint[]>>;
  onRefresh: () => void;
  toasterRef: MutableRefObject<any>;
  defaultProfileId?: string | null;
}

export function useAccessPoints({
  accessPoints,
  setAccessPoints,
  onRefresh,
  toasterRef,
  defaultProfileId = null,
}: UseAccessPointsProps) {
  const { t } = useTranslation();

  const [isAddDialogOpen, setIsAddDialogOpen] = useState(false);
  const [newApName, setNewApName] = useState("");
  const [newApProfileId, setNewApProfileId] = useState<string>(defaultProfileId || "");
  const [newApDeviceType, setNewApDeviceType] = useState<string>(DEFAULT_ACCESS_POINT_DEVICE_TYPE);
  const [isAdding, setIsAdding] = useState(false);

  const [renameApId, setRenameApId] = useState<string | null>(null);
  const [renameApName, setRenameApName] = useState("");
  const [isRenaming, setIsRenaming] = useState(false);

  const [updatingBindingApId, setUpdatingBindingApId] = useState<string | null>(null);
  const [updatingDeviceTypeApId, setUpdatingDeviceTypeApId] = useState<string | null>(null);
  const [rotatingApId, setRotatingApId] = useState<string | null>(null);
  const [deletingApId, setDeletingApId] = useState<string | null>(null);

  const [newApNameFocused, setNewApNameFocused] = useState(false);
  const [renameApNameFocused, setRenameApNameFocused] = useState(false);
  const [rotateConfirmApId, setRotateConfirmApId] = useState<string | null>(null);

  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [profileFilterId, setProfileFilterId] = useState<string>("__all__");

  const filteredAccessPoints = accessPoints.filter((ap) => {
    const matchesSearch =
      ap.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
      ap.token.toLowerCase().includes(searchQuery.toLowerCase());
    if (!matchesSearch) return false;
    if (profileFilterId === "__all__") return true;
    if (profileFilterId === "__unbound__") return !ap.profile_id;
    return ap.profile_id === profileFilterId;
  });

  const isValidApName = (name: string): boolean => AP_NAME_REGEX.test(name.trim());

  const openAddDialog = (preferredProfileId?: string | null) => {
    setNewApName("");
    setNewApProfileId(preferredProfileId ?? defaultProfileId ?? "");
    setNewApDeviceType(DEFAULT_ACCESS_POINT_DEVICE_TYPE);
    setIsAddDialogOpen(true);
  };

  const handleAdd = async () => {
    const trimmedName = newApName.trim();
    if (!trimmedName) return;

    if (accessPoints.some((ap) => ap.name.toLowerCase() === trimmedName.toLowerCase())) {
      toasterRef.current?.show({
        message: t("setup.accessPointNameExists", "Access Point name already exists"),
        intent: Intent.DANGER,
      });
      return;
    }

    setIsAdding(true);
    try {
      const created = await createAccessPoint(trimmedName, newApProfileId || null, newApDeviceType);
      if (setAccessPoints && created?.id) {
        setAccessPoints((prev) => [...prev, created]);
      } else {
        onRefresh();
      }
      toasterRef.current?.show({ message: t("setup.accessPointCreated"), intent: Intent.SUCCESS });
      setIsAddDialogOpen(false);
      setNewApName("");
    } catch (e: unknown) {
      const errMsg = e instanceof Error ? e.message : "Failed to create access point";
      let displayMsg = errMsg;
      if (errMsg.startsWith("Access point limit exceeded")) {
        const match = errMsg.match(/\(max (\d+)\)/);
        const maxVal = match ? match[1] : "100";
        displayMsg = t("setup.accessPointLimitExceeded", {
          max: maxVal,
          defaultValue: `Access Point limit exceeded (max ${maxVal})`,
        });
      }
      toasterRef.current?.show({ message: displayMsg, intent: Intent.DANGER });
    } finally {
      setIsAdding(false);
    }
  };

  const handleRename = async () => {
    const trimmedName = renameApName.trim();
    const targetId = renameApId;
    if (!trimmedName || !targetId) return;

    const targetAp = accessPoints.find((ap) => ap.id === targetId);
    const previousName = targetAp?.name;
    if (previousName === trimmedName) {
      setRenameApId(null);
      return;
    }

    if (
      accessPoints.some(
        (ap) => ap.id !== targetId && ap.name.toLowerCase() === trimmedName.toLowerCase()
      )
    ) {
      toasterRef.current?.show({
        message: t("setup.accessPointNameExists", "Access Point name already exists"),
        intent: Intent.DANGER,
      });
      return;
    }

    // Optimistically update the card title so successful edits never trigger a full-page reload.
    if (setAccessPoints && previousName !== undefined) {
      setAccessPoints((prev) =>
        prev.map((ap) => (ap.id === targetId ? { ...ap, name: trimmedName } : ap))
      );
    }
    setRenameApId(null);
    setIsRenaming(true);
    try {
      const updated = await updateAccessPoint(targetId, { name: trimmedName });
      if (setAccessPoints) {
        setAccessPoints((prev) =>
          prev.map((ap) =>
            ap.id === targetId ? { ...ap, ...(updated?.id ? updated : { name: trimmedName }) } : ap
          )
        );
      } else {
        onRefresh();
      }
      toasterRef.current?.show({ message: t("setup.accessPointRenamed"), intent: Intent.SUCCESS });
    } catch (e: unknown) {
      if (setAccessPoints && previousName !== undefined) {
        setAccessPoints((prev) =>
          prev.map((ap) => (ap.id === targetId ? { ...ap, name: previousName } : ap))
        );
      }
      const msg = e instanceof Error ? e.message : "Failed to rename access point";
      toasterRef.current?.show({ message: msg, intent: Intent.DANGER });
    } finally {
      setIsRenaming(false);
    }
  };

  const handleChangeBinding = async (apId: string, nextProfileId: string | null): Promise<boolean> => {
    const normalizedNext = nextProfileId || null;
    const targetAp = accessPoints.find((ap) => ap.id === apId);
    const previousProfileId = targetAp?.profile_id ?? null;
    if (targetAp && previousProfileId === normalizedNext) {
      return true;
    }

    if (setAccessPoints && targetAp) {
      setAccessPoints((prev) =>
        prev.map((ap) => (ap.id === apId ? { ...ap, profile_id: normalizedNext } : ap))
      );
    }
    setUpdatingBindingApId(apId);
    try {
      const updated = await updateAccessPoint(apId, { profile_id: normalizedNext });
      if (setAccessPoints) {
        setAccessPoints((prev) =>
          prev.map((ap) =>
            ap.id === apId
              ? { ...ap, ...(updated?.id ? updated : { profile_id: normalizedNext }) }
              : ap
          )
        );
      } else {
        onRefresh();
      }
      toasterRef.current?.show({
        message: t("setup.bindProfileUpdated", "Bound profile updated"),
        intent: Intent.SUCCESS,
      });
      return true;
    } catch (e: unknown) {
      if (setAccessPoints && targetAp) {
        setAccessPoints((prev) =>
          prev.map((ap) => (ap.id === apId ? { ...ap, profile_id: previousProfileId } : ap))
        );
      }
      const msg = e instanceof Error ? e.message : "Failed to update bound profile";
      toasterRef.current?.show({ message: msg, intent: Intent.DANGER });
      return false;
    } finally {
      setUpdatingBindingApId(null);
    }
  };

  const handleChangeDeviceType = async (apId: string, nextDeviceType: string): Promise<boolean> => {
    const targetAp = accessPoints.find((ap) => ap.id === apId);
    const previousDeviceType = targetAp?.device_type;
    if (targetAp && previousDeviceType === nextDeviceType) {
      return true;
    }

    if (setAccessPoints && targetAp) {
      setAccessPoints((prev) =>
        prev.map((ap) => (ap.id === apId ? { ...ap, device_type: nextDeviceType } : ap))
      );
    }
    setUpdatingDeviceTypeApId(apId);
    try {
      const updated = await updateAccessPoint(apId, { device_type: nextDeviceType });
      if (setAccessPoints) {
        setAccessPoints((prev) =>
          prev.map((ap) =>
            ap.id === apId
              ? { ...ap, ...(updated?.id ? updated : { device_type: nextDeviceType }) }
              : ap
          )
        );
      } else {
        onRefresh();
      }
      toasterRef.current?.show({
        message: t("setup.deviceTypeUpdated", "Device type updated"),
        intent: Intent.SUCCESS,
      });
      return true;
    } catch (e: unknown) {
      if (setAccessPoints && targetAp) {
        setAccessPoints((prev) =>
          prev.map((ap) => (ap.id === apId ? { ...ap, device_type: previousDeviceType } : ap))
        );
      }
      const msg = e instanceof Error ? e.message : "Failed to update device type";
      toasterRef.current?.show({ message: msg, intent: Intent.DANGER });
      return false;
    } finally {
      setUpdatingDeviceTypeApId(null);
    }
  };

  const handleRotate = async (apId: string) => {
    setRotatingApId(apId);
    try {
      const res = await rotateAccessPointToken(apId);
      if (setAccessPoints && res?.token) {
        setAccessPoints((prev) =>
          prev.map((ap) => (ap.id === apId ? { ...ap, token: res.token } : ap))
        );
      } else {
        onRefresh();
      }
      toasterRef.current?.show({ message: t("setup.tokenRotated"), intent: Intent.SUCCESS });
    } catch (e: unknown) {
      console.error(e);
      const msg = e instanceof Error ? e.message : "Failed to rotate token";
      toasterRef.current?.show({ message: msg, intent: Intent.DANGER });
    } finally {
      setRotatingApId(null);
    }
  };

  const handleDelete = async (apId: string) => {
    if (!confirm(t("setup.deleteAccessPointConfirm"))) return;
    setDeletingApId(apId);
    try {
      await deleteAccessPoint(apId);
      if (setAccessPoints) {
        setAccessPoints((prev) => prev.filter((ap) => ap.id !== apId));
      } else {
        onRefresh();
      }
      toasterRef.current?.show({ message: t("setup.accessPointDeleted"), intent: Intent.SUCCESS });
    } catch (e: unknown) {
      console.error(e);
      const msg = e instanceof Error ? e.message : "Failed to delete access point";
      toasterRef.current?.show({ message: msg, intent: Intent.DANGER });
    } finally {
      setDeletingApId(null);
    }
  };

  return {
    isAddDialogOpen,
    setIsAddDialogOpen,
    openAddDialog,
    newApName,
    setNewApName,
    newApProfileId,
    setNewApProfileId,
    newApDeviceType,
    setNewApDeviceType,
    isAdding,
    renameApId,
    setRenameApId,
    renameApName,
    setRenameApName,
    isRenaming,
    updatingBindingApId,
    updatingDeviceTypeApId,
    rotatingApId,
    deletingApId,
    newApNameFocused,
    setNewApNameFocused,
    renameApNameFocused,
    setRenameApNameFocused,
    rotateConfirmApId,
    setRotateConfirmApId,
    isSearchOpen,
    setIsSearchOpen,
    searchQuery,
    setSearchQuery,
    profileFilterId,
    setProfileFilterId,
    filteredAccessPoints,
    isValidApName,
    handleAdd,
    handleRename,
    handleChangeBinding,
    handleChangeDeviceType,
    handleRotate,
    handleDelete,
  };
}
