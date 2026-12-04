// FILE: LoadBalancerSettingsView.tsx
// Purpose: Settings › Load balancer: the on/off switch, then (while on) the live routing map,
//          one card per pool, and Add pool.
// Layer: Settings UI
// Exports: LoadBalancerSettingsView

import { PROVIDER_DISPLAY_NAMES } from "@synara/contracts";

import { useLoadBalancerSettings } from "~/hooks/useLoadBalancerSettings";
import { useTranslation } from "~/i18n";
import { PlusIcon } from "~/lib/icons";

import { ComposerPickerMenuPopup } from "../../chat/ComposerPickerMenuPopup";
import { ProviderOptionLabel } from "../../ProviderIcon";
import { Button } from "../../ui/button";
import { DisclosureRegion } from "../../ui/DisclosureRegion";
import { Menu, MenuItem, MenuTrigger } from "../../ui/menu";
import { Switch } from "../../ui/switch";
import { SettingsCard, SettingsRow } from "../SettingsPanelPrimitives";
import { LoadBalancerPoolCard } from "./LoadBalancerPoolCard";
import { createLoadBalancerPool, findPoolableProviders } from "./loadBalancerPools";
import { LoadBalancerRoutingMap } from "./LoadBalancerRoutingMap";
import { useLoadBalancerAccounts } from "./useLoadBalancerAccounts";

export function LoadBalancerSettingsView() {
  const { t } = useTranslation();
  const { value, ready, edit } = useLoadBalancerSettings();
  const data = useLoadBalancerAccounts();
  const poolableProviders = findPoolableProviders(data.candidates, value.pools);

  return (
    <div className="flex flex-col gap-4">
      <SettingsCard>
        <SettingsRow
          id="setting-load-balancer"
          title="settings:loadBalancer_enable"
          description="settings:loadBalancer_enableDescription"
          control={
            <Switch
              checked={value.enabled}
              disabled={!ready}
              onCheckedChange={(checked) =>
                edit((current) => ({ ...current, enabled: Boolean(checked) }))
              }
              aria-label={t("settings:loadBalancer_title")}
            />
          }
        />
      </SettingsCard>
      <DisclosureRegion open={value.enabled}>
        <div className="flex flex-col gap-4 pt-0.5">
          {value.pools.length > 0 ? (
            <LoadBalancerRoutingMap pools={value.pools} data={data} />
          ) : null}
          {value.pools.map((pool) => (
            <LoadBalancerPoolCard
              key={pool.id}
              pool={pool}
              pools={value.pools}
              data={data}
              ready={ready}
              edit={edit}
            />
          ))}
          <div className="flex items-center justify-between gap-3 px-1">
            <p className="min-w-0 text-ui-sm text-muted-foreground">
              {poolableProviders.length === 0 && value.pools.length === 0
                ? t("settings:loadBalancer_noPoolsHint")
                : null}
            </p>
            <Menu modal={false}>
              <MenuTrigger
                render={
                  <Button
                    size="xs"
                    variant="outline"
                    className="shrink-0"
                    disabled={!ready || poolableProviders.length === 0}
                  >
                    <PlusIcon className="size-3.5" />
                    {t("settings:loadBalancer_addPool")}
                  </Button>
                }
              />
              <ComposerPickerMenuPopup align="end" className="w-52 min-w-52">
                {poolableProviders.map((provider) => (
                  <MenuItem
                    key={provider}
                    onClick={() =>
                      edit((current) => ({
                        ...current,
                        pools: [
                          ...current.pools,
                          createLoadBalancerPool(data.candidates, current.pools, provider),
                        ],
                      }))
                    }
                  >
                    <ProviderOptionLabel
                      provider={provider}
                      label={PROVIDER_DISPLAY_NAMES[provider]}
                    />
                  </MenuItem>
                ))}
              </ComposerPickerMenuPopup>
            </Menu>
          </div>
        </div>
      </DisclosureRegion>
    </div>
  );
}
