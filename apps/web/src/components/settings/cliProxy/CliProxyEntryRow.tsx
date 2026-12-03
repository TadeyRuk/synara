// FILE: CliProxyEntryRow.tsx
// Purpose: The "CLI Proxy" row at the top of Settings → Accounts; it shows the proxy's status
//          and opens its detail view.
// Layer: Settings UI
// Exports: CliProxyEntryRow

import { useTranslation } from "~/i18n";
import { ChevronRightIcon, ChipIcon } from "~/lib/icons";
import { cn } from "~/lib/utils";
import {
  SETTINGS_CARD_CLASS_NAME,
  SETTINGS_STACKED_ROWS_DIVIDER_CLASS_NAME,
} from "~/settingsPanelStyles";

import { IconButton } from "../../ui/icon-button";
import { SettingsListRow } from "../SettingsPanelPrimitives";
import { CliProxyStatusLine } from "./CliProxySettingsView";
import { useCliProxy } from "./useCliProxy";

export function CliProxyEntryRow({ active, onOpen }: { active: boolean; onOpen: () => void }) {
  const { t } = useTranslation();
  const proxy = useCliProxy({ enabled: active });
  return (
    <div className={cn(SETTINGS_CARD_CLASS_NAME, SETTINGS_STACKED_ROWS_DIVIDER_CLASS_NAME)}>
      <SettingsListRow
        leading={<ChipIcon className="size-4" aria-hidden />}
        title={
          <button
            type="button"
            aria-label={t("settings:cliProxy_open")}
            className="flex min-w-0 cursor-pointer items-center gap-2 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--color-border-focus)]"
            onClick={onOpen}
          >
            <span className="truncate">{t("settings:cliProxy_title")}</span>
          </button>
        }
        description={<CliProxyStatusLine proxy={proxy} />}
        actions={
          <IconButton label={t("settings:cliProxy_open")} onClick={onOpen}>
            <ChevronRightIcon className="size-4" />
          </IconButton>
        }
      />
    </div>
  );
}
