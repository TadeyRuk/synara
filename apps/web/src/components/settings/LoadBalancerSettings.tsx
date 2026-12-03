// FILE: LoadBalancerSettings.tsx
// Purpose: Settings › Usage › "Load balancer": pools of interchangeable accounts of one agent,
//          so new agents spread across them instead of burning one account's limit.
// Layer: Settings UI
// Exports: LoadBalancerSettingsSection

import {
  DEFAULT_SERVER_SETTINGS_VIEW,
  PROVIDER_DISPLAY_NAMES,
  type LoadBalancerPool,
  type ProviderInstanceId,
  type ServerProviderStatus,
  type ServerProviderUsageSnapshot,
} from "@synara/contracts";
import { deriveProviderInstances } from "@synara/shared/providerInstances";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { useAppSettings } from "~/appSettings";
import { useLoadBalancerSettings } from "~/hooks/useLoadBalancerSettings";
import { useProviderStatusesForLocalConfig } from "~/hooks/useProviderStatusesForLocalConfig";
import { useTranslation } from "~/i18n";
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, TrashCanIcon, XIcon } from "~/lib/icons";
import { providerStatusesByInstance } from "~/lib/providerAvailability";
import { providerAccountIdentityLabel } from "~/lib/providerInstancePresentation";
import { providerAccountStatusSummary } from "~/lib/providerSetupStatus";
import {
  serverAllProviderUsageQueryOptions,
  serverSettingsQueryOptions,
} from "~/lib/serverReactQuery";
import { SETTINGS_CARD_ROW_CLASS_NAME } from "~/settingsPanelStyles";

import { ComposerPickerMenuPopup } from "../chat/ComposerPickerMenuPopup";
import { ProviderAccountAvatar } from "../ProviderAccountMark";
import { ProviderIcon, ProviderOptionLabel } from "../ProviderIcon";
import { Button } from "../ui/button";
import { DisclosureRegion } from "../ui/DisclosureRegion";
import { IconButton } from "../ui/icon-button";
import { Menu, MenuItem, MenuTrigger } from "../ui/menu";
import { SelectItem } from "../ui/select";
import { Slider } from "../ui/slider";
import { Switch } from "../ui/switch";
import {
  ProviderAccountUsageSummary,
  ProviderInstanceStatusLine,
} from "./accounts/ProviderAccountsList";
import {
  addLoadBalancerAccount,
  createLoadBalancerPool,
  findPoolableProviders,
  listPoolAccountChoices,
  LOAD_BALANCER_CAP_RANGE,
  MAX_LOAD_BALANCER_POOL_ACCOUNTS,
  moveLoadBalancerAccount,
  removeLoadBalancerAccount,
  removeLoadBalancerPool,
  updateLoadBalancerPool,
  type LoadBalancerCandidate,
} from "./loadBalancerPools";
import { SettingsSelectControl } from "./SettingControls";
import {
  SettingsCard,
  SettingsListRow,
  SettingsRow,
  SettingsSectionShell,
} from "./SettingsPanelPrimitives";

interface PoolAccount extends LoadBalancerCandidate {
  readonly label: string;
  readonly accentColor: string | undefined;
}

type PoolAccountMap = ReadonlyMap<ProviderInstanceId, PoolAccount>;

export function LoadBalancerSettingsSection() {
  const { t } = useTranslation();
  const { settings: appSettings } = useAppSettings();
  const balancer = useLoadBalancerSettings();
  const serverSettings = useQuery(serverSettingsQueryOptions());
  const statuses = useProviderStatusesForLocalConfig();
  const statusByInstance = useMemo(() => providerStatusesByInstance(statuses), [statuses]);
  const usageQuery = useQuery(serverAllProviderUsageQueryOptions());
  const usageByInstance = useMemo(
    () =>
      new Map<string, ServerProviderUsageSnapshot>(
        (usageQuery.data ?? []).map((snapshot) => [
          snapshot.instanceId ?? snapshot.provider,
          snapshot,
        ]),
      ),
    [usageQuery.data],
  );

  const accounts: PoolAccountMap = useMemo(
    () =>
      new Map(
        deriveProviderInstances(serverSettings.data ?? DEFAULT_SERVER_SETTINGS_VIEW).map(
          (instance) => [
            instance.instanceId,
            {
              instanceId: instance.instanceId,
              driver: instance.driver,
              enabled: instance.enabled && !appSettings.disabledProviders.includes(instance.driver),
              accentColor: instance.raw.accentColor,
              label:
                instance.isDefault && !instance.raw.displayName?.trim()
                  ? t("settings:defaultProviderAccount")
                  : instance.displayName,
            },
          ],
        ),
      ),
    [appSettings.disabledProviders, serverSettings.data, t],
  );
  const candidates = useMemo(() => [...accounts.values()], [accounts]);

  const { value, ready, edit } = balancer;
  const poolableProviders = findPoolableProviders(candidates, value.pools);

  return (
    <SettingsSectionShell title="settings:loadBalancer_title">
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
        <div className="flex flex-col gap-3 pt-0.5">
          {value.pools.map((pool) => (
            <LoadBalancerPoolCard
              key={pool.id}
              pool={pool}
              accounts={accounts}
              candidates={candidates}
              pools={value.pools}
              statusByInstance={statusByInstance}
              usageByInstance={usageByInstance}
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
                          createLoadBalancerPool(candidates, current.pools, provider),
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
    </SettingsSectionShell>
  );
}

function LoadBalancerPoolCard({
  pool,
  pools,
  accounts,
  candidates,
  statusByInstance,
  usageByInstance,
  edit,
}: {
  pool: LoadBalancerPool;
  pools: ReadonlyArray<LoadBalancerPool>;
  accounts: PoolAccountMap;
  candidates: ReadonlyArray<LoadBalancerCandidate>;
  statusByInstance: ReadonlyMap<string, ServerProviderStatus>;
  usageByInstance: ReadonlyMap<string, ServerProviderUsageSnapshot>;
  edit: ReturnType<typeof useLoadBalancerSettings>["edit"];
}) {
  const { t } = useTranslation();
  const providerName = PROVIDER_DISPLAY_NAMES[pool.provider];
  const addChoices = listPoolAccountChoices(candidates, pools, pool.provider);
  const canAdd = addChoices.length > 0 && pool.instanceIds.length < MAX_LOAD_BALANCER_POOL_ACCOUNTS;

  return (
    <SettingsCard>
      <SettingsListRow
        leading={<ProviderIcon provider={pool.provider} className="size-4" />}
        title={providerName}
        description={
          pool.instanceIds.length < 2 ? t("settings:loadBalancer_needsTwoAccounts") : undefined
        }
        actions={
          <IconButton
            label={t("settings:loadBalancer_deletePool", { provider: providerName })}
            tooltip={t("settings:loadBalancer_deletePoolTooltip")}
            className="text-muted-foreground"
            onClick={() => edit((current) => removeLoadBalancerPool(current, pool.id))}
          >
            <TrashCanIcon className="size-3.5" />
          </IconButton>
        }
      />
      <SettingsRow
        title="settings:loadBalancer_strategy"
        description="settings:loadBalancer_strategyDescription"
        control={
          <SettingsSelectControl
            value={pool.strategy}
            onValueChange={(strategy) =>
              edit((current) =>
                updateLoadBalancerPool(current, pool.id, {
                  strategy: strategy === "spread" ? "spread" : "fill",
                }),
              )
            }
            ariaLabel={t("settings:loadBalancer_strategy")}
            valueContent={
              pool.strategy === "spread"
                ? t("settings:loadBalancer_strategySpread")
                : t("settings:loadBalancer_strategyFill")
            }
          >
            <SelectItem hideIndicator value="fill">
              {t("settings:loadBalancer_strategyFill")}
            </SelectItem>
            <SelectItem hideIndicator value="spread">
              {t("settings:loadBalancer_strategySpread")}
            </SelectItem>
          </SettingsSelectControl>
        }
      />
      {pool.strategy === "fill" ? (
        <SettingsRow
          title="settings:loadBalancer_cap"
          description="settings:loadBalancer_capDescription"
          control={
            <div className="flex w-full items-center gap-3 sm:w-56">
              <Slider
                value={pool.capPercent}
                min={LOAD_BALANCER_CAP_RANGE.min}
                max={LOAD_BALANCER_CAP_RANGE.max}
                step={LOAD_BALANCER_CAP_RANGE.step}
                aria-label={t("settings:loadBalancer_cap")}
                getAriaValueText={(percent) => t("settings:loadBalancer_capValue", { percent })}
                onValueChange={(capPercent) =>
                  edit((current) => updateLoadBalancerPool(current, pool.id, { capPercent }))
                }
              />
              <span className="w-10 shrink-0 text-right text-ui tabular-nums text-foreground">
                {t("settings:loadBalancer_capValue", { percent: pool.capPercent })}
              </span>
            </div>
          }
        />
      ) : null}
      <SettingsRow
        title="settings:loadBalancer_onLimit"
        description="settings:loadBalancer_onLimitDescription"
        control={
          <SettingsSelectControl
            value={pool.onLimit}
            triggerClassName="w-full sm:w-60"
            onValueChange={(onLimit) =>
              edit((current) =>
                updateLoadBalancerPool(current, pool.id, {
                  onLimit: onLimit === "switch" ? "switch" : "wait",
                }),
              )
            }
            ariaLabel={t("settings:loadBalancer_onLimit")}
            valueContent={
              pool.onLimit === "switch"
                ? t("settings:loadBalancer_onLimitSwitch")
                : t("settings:loadBalancer_onLimitWait")
            }
          >
            <SelectItem hideIndicator value="wait">
              {t("settings:loadBalancer_onLimitWait")}
            </SelectItem>
            <SelectItem hideIndicator value="switch">
              {t("settings:loadBalancer_onLimitSwitch")}
            </SelectItem>
          </SettingsSelectControl>
        }
      />
      {pool.instanceIds.map((instanceId, index) => {
        const account = accounts.get(instanceId);
        const liveStatus = statusByInstance.get(instanceId);
        const usageSnapshot = usageByInstance.get(instanceId);
        const label = account?.label ?? t("settings:missingAccount");
        const identity = providerAccountIdentityLabel(liveStatus);
        const status = providerAccountStatusSummary(
          { status: liveStatus, enabled: account?.enabled === true, usageSnapshot },
          t,
        );
        return (
          <SettingsListRow
            key={instanceId}
            leading={
              <ProviderAccountAvatar provider={pool.provider} accentColor={account?.accentColor} />
            }
            title={
              <span className="flex min-w-0 items-center gap-2">
                <span className="w-4 shrink-0 text-muted-foreground tabular-nums">{index + 1}</span>
                <span className="truncate">{label}</span>
              </span>
            }
            description={
              <span className="flex min-w-0 flex-col gap-0.5 text-ui-sm">
                <ProviderInstanceStatusLine status={status} />
                {identity ? <span className="truncate">{identity}</span> : null}
                {usageSnapshot ? <ProviderAccountUsageSummary snapshot={usageSnapshot} /> : null}
              </span>
            }
            actions={
              <>
                <IconButton
                  label={t("settings:loadBalancer_moveUp", { account: label })}
                  disabled={index === 0}
                  onClick={() =>
                    edit((current) => moveLoadBalancerAccount(current, pool.id, instanceId, -1))
                  }
                >
                  <ArrowUpIcon className="size-3.5" />
                </IconButton>
                <IconButton
                  label={t("settings:loadBalancer_moveDown", { account: label })}
                  disabled={index === pool.instanceIds.length - 1}
                  onClick={() =>
                    edit((current) => moveLoadBalancerAccount(current, pool.id, instanceId, 1))
                  }
                >
                  <ArrowDownIcon className="size-3.5" />
                </IconButton>
                <IconButton
                  label={t("settings:loadBalancer_removeAccount", { account: label })}
                  onClick={() =>
                    edit((current) => removeLoadBalancerAccount(current, pool.id, instanceId))
                  }
                >
                  <XIcon className="size-3.5" />
                </IconButton>
              </>
            }
          />
        );
      })}
      {canAdd ? (
        <div className={SETTINGS_CARD_ROW_CLASS_NAME}>
          <Menu modal={false}>
            <MenuTrigger
              render={
                <Button size="xs" variant="outline">
                  <PlusIcon className="size-3.5" />
                  {t("settings:loadBalancer_addAccount")}
                </Button>
              }
            />
            <ComposerPickerMenuPopup align="start" className="w-56 min-w-56">
              {addChoices.map((choice) => (
                <MenuItem
                  key={choice.instanceId}
                  onClick={() =>
                    edit((current) => addLoadBalancerAccount(current, pool.id, choice.instanceId))
                  }
                >
                  <ProviderOptionLabel
                    provider={pool.provider}
                    label={accounts.get(choice.instanceId)?.label ?? choice.instanceId}
                  />
                </MenuItem>
              ))}
            </ComposerPickerMenuPopup>
          </Menu>
        </div>
      ) : null}
    </SettingsCard>
  );
}
