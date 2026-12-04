// FILE: LoadBalancerPoolCard.tsx
// Purpose: One load balancer pool in Settings: strategy, cap, what a running chat does at a
//          limit, where work falls back once every account is full, and the pool's accounts
//          (drag or arrows to reorder, per-account cap and pause, remove, add).
// Layer: Settings UI
// Exports: LoadBalancerPoolCard

import { closestCenter, DndContext, PointerSensor, type DragEndEvent } from "@dnd-kit/core";
import { useSensor, useSensors } from "@dnd-kit/core";
import { restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  PROVIDER_DISPLAY_NAMES,
  type LoadBalancerPool,
  type ProviderInstanceId,
  type ProviderKind,
} from "@synara/contracts";
import { isPoolAccountPaused } from "@synara/shared/loadBalancer";

import type { LoadBalancerSettingsState } from "~/hooks/useLoadBalancerSettings";
import { useTranslation } from "~/i18n";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  DragHandleIcon,
  EllipsisIcon,
  PlusIcon,
  TrashCanIcon,
  TriangleAlertIcon,
  XIcon,
} from "~/lib/icons";
import { providerAccountIdentityLabel } from "~/lib/providerInstancePresentation";
import { providerAccountStatusSummary } from "~/lib/providerSetupStatus";
import { cn } from "~/lib/utils";
import {
  SETTINGS_CARD_ROW_CLASS_NAME,
  SETTINGS_CARD_ROW_DESCRIPTION_CLASS_NAME,
  SETTINGS_CARD_ROW_TITLE_CLASS_NAME,
  SETTINGS_INSET_RADIUS_CLASS_NAME,
} from "~/settingsPanelStyles";
import { ELEVATED_HOVER_SURFACE_RAISED_TEXT_CLASS_NAME } from "~/surfaceStyles";
import { FOCUS_RING_CLASS_NAME } from "~/touchTargetStyles";

import {
  ComposerPickerMenuPopup,
  ComposerPickerMenuSubPopup,
} from "../../chat/ComposerPickerMenuPopup";
import { ProviderAccountAvatar } from "../../ProviderAccountMark";
import { ProviderIcon, ProviderOptionLabel } from "../../ProviderIcon";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { IconButton } from "../../ui/icon-button";
import {
  Menu,
  MenuItem,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSub,
  MenuSubTrigger,
  MenuTrigger,
} from "../../ui/menu";
import { SelectItem } from "../../ui/select";
import { Slider } from "../../ui/slider";
import {
  ProviderAccountUsageSummary,
  ProviderInstanceStatusLine,
} from "../accounts/ProviderAccountsList";
import { SettingsSegmentedControl, SettingsSelectControl } from "../SettingControls";
import { SettingsCard, SettingsListRow, SettingsRow } from "../SettingsPanelPrimitives";
import {
  addLoadBalancerAccount,
  LOAD_BALANCER_ACCOUNT_CAP_CHOICES,
  LOAD_BALANCER_CAP_RANGE,
  listFallbackProviders,
  listPoolAccountChoices,
  MAX_LOAD_BALANCER_POOL_ACCOUNTS,
  moveLoadBalancerAccount,
  poolNeedsAccountsOrFallback,
  removeLoadBalancerAccount,
  removeLoadBalancerPool,
  reorderLoadBalancerAccount,
  setLoadBalancerAccountOverride,
  updateLoadBalancerPool,
} from "./loadBalancerPools";
import type { LoadBalancerAccounts } from "./useLoadBalancerAccounts";

type Edit = LoadBalancerSettingsState["edit"];

const FALLBACK_NONE = "none";
const FALLBACK_ASK = "ask";
const FALLBACK_PROVIDER_PREFIX = "provider:";
const FALLBACK_ACCOUNT_DEFAULT = "default";
const ACCOUNT_CAP_POOL = "pool";

function fallbackSelectValue(pool: LoadBalancerPool): string {
  if (pool.fallback === "ask") return FALLBACK_ASK;
  if (pool.fallback === "provider" && pool.fallbackProvider !== undefined) {
    return `${FALLBACK_PROVIDER_PREFIX}${pool.fallbackProvider}`;
  }
  return FALLBACK_NONE;
}

export function LoadBalancerPoolCard({
  pool,
  pools,
  data,
  ready,
  edit,
}: {
  pool: LoadBalancerPool;
  pools: ReadonlyArray<LoadBalancerPool>;
  data: LoadBalancerAccounts;
  ready: boolean;
  edit: Edit;
}) {
  const { t } = useTranslation();
  const providerName = PROVIDER_DISPLAY_NAMES[pool.provider];
  const addChoices = listPoolAccountChoices(data.candidates, pools, pool.provider);
  const canAdd = addChoices.length > 0 && pool.instanceIds.length < MAX_LOAD_BALANCER_POOL_ACCOUNTS;
  const fallbackProviders = listFallbackProviders(data.candidates, pool);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    edit((current) =>
      reorderLoadBalancerAccount(
        current,
        pool.id,
        active.id as ProviderInstanceId,
        over.id as ProviderInstanceId,
      ),
    );
  };

  return (
    <SettingsCard>
      <SettingsListRow
        leading={<ProviderIcon provider={pool.provider} className="size-4" />}
        title={t("settings:loadBalancer_poolName", { provider: providerName })}
        description={
          poolNeedsAccountsOrFallback(pool)
            ? t("settings:loadBalancer_needsAccountsOrFallback")
            : undefined
        }
        actions={
          <IconButton
            label={t("settings:loadBalancer_deletePool", { provider: providerName })}
            tooltip={t("settings:loadBalancer_deletePoolTooltip")}
            className="text-muted-foreground"
            disabled={!ready}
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
          <SettingsSegmentedControl
            value={pool.strategy}
            ariaLabel={t("settings:loadBalancer_strategy")}
            options={[
              { value: "fill", label: "settings:loadBalancer_strategyFill" },
              { value: "spread", label: "settings:loadBalancer_strategySpread" },
              { value: "adaptive", label: "settings:loadBalancer_strategyAdaptive" },
            ]}
            onValueChange={(strategy) =>
              edit((current) => updateLoadBalancerPool(current, pool.id, { strategy }))
            }
          />
        }
      />
      {pool.strategy !== "spread" ? (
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
      <FallbackRows
        pool={pool}
        providers={fallbackProviders}
        data={data}
        disabled={!ready}
        edit={edit}
      />
      <div className={SETTINGS_CARD_ROW_CLASS_NAME}>
        <h4 className={SETTINGS_CARD_ROW_TITLE_CLASS_NAME}>
          {t("settings:loadBalancer_accountsInPool")}
        </h4>
        <p className={SETTINGS_CARD_ROW_DESCRIPTION_CLASS_NAME}>
          {t("settings:loadBalancer_accountsInPoolDescription")}
        </p>
      </div>
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        modifiers={[restrictToVerticalAxis]}
        onDragEnd={handleDragEnd}
      >
        <SortableContext items={[...pool.instanceIds]} strategy={verticalListSortingStrategy}>
          {pool.instanceIds.map((instanceId, index) => (
            <PoolAccountRow
              key={instanceId}
              pool={pool}
              instanceId={instanceId}
              index={index}
              data={data}
              edit={edit}
            />
          ))}
        </SortableContext>
      </DndContext>
      {canAdd ? (
        <div className={SETTINGS_CARD_ROW_CLASS_NAME}>
          <Menu modal={false}>
            <MenuTrigger
              render={
                <Button size="xs" variant="outline" disabled={!ready}>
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
                    label={data.accounts.get(choice.instanceId)?.label ?? choice.instanceId}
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

function FallbackRows({
  pool,
  providers,
  data,
  disabled,
  edit,
}: {
  pool: LoadBalancerPool;
  providers: ReadonlyArray<ProviderKind>;
  data: LoadBalancerAccounts;
  disabled: boolean;
  edit: Edit;
}) {
  const { t } = useTranslation();
  const value = fallbackSelectValue(pool);
  const fallbackProvider = pool.fallback === "provider" ? pool.fallbackProvider : undefined;
  const fallbackAccounts =
    fallbackProvider === undefined
      ? []
      : data.candidates.filter(
          (candidate) =>
            candidate.driver === fallbackProvider &&
            (candidate.enabled || candidate.instanceId === pool.fallbackInstanceId),
        );
  const valueContent =
    value === FALLBACK_ASK ? (
      t("settings:loadBalancer_fallbackAsk")
    ) : fallbackProvider !== undefined ? (
      <ProviderOptionLabel
        provider={fallbackProvider}
        label={PROVIDER_DISPLAY_NAMES[fallbackProvider]}
      />
    ) : (
      t("settings:loadBalancer_fallbackNone")
    );

  return (
    <>
      <SettingsRow
        title="settings:loadBalancer_fallback"
        description="settings:loadBalancer_fallbackDescription"
        control={
          <SettingsSelectControl
            value={value}
            disabled={disabled}
            triggerClassName="w-full sm:w-60"
            ariaLabel={t("settings:loadBalancer_fallback")}
            valueContent={valueContent}
            onValueChange={(next) =>
              edit((current) =>
                updateLoadBalancerPool(
                  current,
                  pool.id,
                  next.startsWith(FALLBACK_PROVIDER_PREFIX)
                    ? {
                        fallback: "provider",
                        fallbackProvider: next.slice(
                          FALLBACK_PROVIDER_PREFIX.length,
                        ) as ProviderKind,
                        fallbackInstanceId: undefined,
                      }
                    : { fallback: next === FALLBACK_ASK ? "ask" : "none" },
                ),
              )
            }
          >
            <SelectItem hideIndicator value={FALLBACK_NONE}>
              {t("settings:loadBalancer_fallbackNone")}
            </SelectItem>
            {providers.map((provider) => (
              <SelectItem
                hideIndicator
                key={provider}
                value={`${FALLBACK_PROVIDER_PREFIX}${provider}`}
              >
                <ProviderOptionLabel provider={provider} label={PROVIDER_DISPLAY_NAMES[provider]} />
              </SelectItem>
            ))}
            <SelectItem hideIndicator value={FALLBACK_ASK}>
              {t("settings:loadBalancer_fallbackAsk")}
            </SelectItem>
          </SettingsSelectControl>
        }
      />
      {fallbackProvider !== undefined ? (
        <SettingsRow
          title="settings:loadBalancer_fallbackAccount"
          description={t("settings:loadBalancer_fallbackAccountDescription", {
            provider: PROVIDER_DISPLAY_NAMES[fallbackProvider],
          })}
          status={
            <span className="inline-flex items-center gap-1.5 text-warning">
              <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0" />
              {t("settings:loadBalancer_fallbackModelChanges")}
            </span>
          }
          control={
            <SettingsSelectControl
              value={pool.fallbackInstanceId ?? FALLBACK_ACCOUNT_DEFAULT}
              disabled={disabled}
              triggerClassName="w-full sm:w-60"
              ariaLabel={t("settings:loadBalancer_fallbackAccount")}
              valueContent={
                pool.fallbackInstanceId !== undefined
                  ? (data.accounts.get(pool.fallbackInstanceId)?.label ?? pool.fallbackInstanceId)
                  : t("settings:loadBalancer_fallbackAccountDefault")
              }
              onValueChange={(next) =>
                edit((current) =>
                  updateLoadBalancerPool(current, pool.id, {
                    fallbackInstanceId:
                      next === FALLBACK_ACCOUNT_DEFAULT ? undefined : (next as ProviderInstanceId),
                  }),
                )
              }
            >
              <SelectItem hideIndicator value={FALLBACK_ACCOUNT_DEFAULT}>
                {t("settings:loadBalancer_fallbackAccountDefault")}
              </SelectItem>
              {fallbackAccounts.map((account) => (
                <SelectItem hideIndicator key={account.instanceId} value={account.instanceId}>
                  <ProviderOptionLabel provider={fallbackProvider} label={account.label} />
                </SelectItem>
              ))}
            </SettingsSelectControl>
          }
        />
      ) : null}
    </>
  );
}

function PoolAccountRow({
  pool,
  instanceId,
  index,
  data,
  edit,
}: {
  pool: LoadBalancerPool;
  instanceId: ProviderInstanceId;
  index: number;
  data: LoadBalancerAccounts;
  edit: Edit;
}) {
  const { t } = useTranslation();
  const {
    attributes,
    listeners,
    setActivatorNodeRef,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: instanceId });
  const account = data.accounts.get(instanceId);
  const liveStatus = data.statusByInstance.get(instanceId);
  const usageSnapshot = data.usageByInstance.get(instanceId);
  const label = account?.label ?? t("settings:missingAccount");
  const identity = providerAccountIdentityLabel(liveStatus);
  const status = providerAccountStatusSummary(
    { status: liveStatus, enabled: account?.enabled === true, usageSnapshot },
    t,
  );
  const override = pool.accountOverrides?.[instanceId];
  const paused = isPoolAccountPaused(pool, instanceId);
  const capOverride = pool.strategy === "fill" ? override?.capPercent : undefined;

  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      data-slot="settings-row"
      className={cn(
        SETTINGS_CARD_ROW_CLASS_NAME,
        "relative",
        isDragging && "z-10 bg-background opacity-80 shadow-lg",
      )}
    >
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <button
            type="button"
            ref={setActivatorNodeRef}
            className={cn(
              "inline-flex size-6 shrink-0 cursor-grab touch-none items-center justify-center text-muted-foreground active:cursor-grabbing",
              FOCUS_RING_CLASS_NAME,
              ELEVATED_HOVER_SURFACE_RAISED_TEXT_CLASS_NAME,
              SETTINGS_INSET_RADIUS_CLASS_NAME,
            )}
            aria-label={t("settings:loadBalancer_reorder", { account: label })}
            {...attributes}
            {...listeners}
          >
            <DragHandleIcon className="size-4" />
          </button>
          <ProviderAccountAvatar provider={pool.provider} accentColor={account?.accentColor} />
          <div className="min-w-0 flex-1 space-y-0.5">
            <div
              className={cn(SETTINGS_CARD_ROW_TITLE_CLASS_NAME, "flex min-w-0 items-center gap-2")}
            >
              <span className="w-4 shrink-0 text-muted-foreground tabular-nums">{index + 1}</span>
              <span className="truncate">{label}</span>
              {capOverride !== undefined ? (
                <Badge variant="outline" size="sm">
                  {t("settings:loadBalancer_chipCap", { percent: capOverride })}
                </Badge>
              ) : null}
              {paused ? (
                <Badge variant="warning" size="sm">
                  {t("settings:loadBalancer_chipPaused")}
                </Badge>
              ) : null}
            </div>
            <span className="flex min-w-0 flex-col gap-0.5 text-ui-sm text-muted-foreground">
              <ProviderInstanceStatusLine status={status} />
              {identity ? <span className="truncate">{identity}</span> : null}
              {usageSnapshot ? <ProviderAccountUsageSummary snapshot={usageSnapshot} /> : null}
            </span>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1 sm:justify-end">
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
          <PoolAccountOptionsMenu
            pool={pool}
            instanceId={instanceId}
            label={label}
            capOverride={override?.capPercent}
            paused={paused}
            edit={edit}
          />
          <IconButton
            label={t("settings:loadBalancer_removeAccount", { account: label })}
            onClick={() =>
              edit((current) => removeLoadBalancerAccount(current, pool.id, instanceId))
            }
          >
            <XIcon className="size-3.5" />
          </IconButton>
        </div>
      </div>
    </div>
  );
}

/** Per-account overrides: cap (fill only) as one submenu, and pause. */
function PoolAccountOptionsMenu({
  pool,
  instanceId,
  label,
  capOverride,
  paused,
  edit,
}: {
  pool: LoadBalancerPool;
  instanceId: ProviderInstanceId;
  label: string;
  capOverride: number | undefined;
  paused: boolean;
  edit: Edit;
}) {
  const { t } = useTranslation();
  const capChoices: number[] = [...LOAD_BALANCER_ACCOUNT_CAP_CHOICES];
  if (capOverride !== undefined && !capChoices.includes(capOverride)) {
    capChoices.push(capOverride);
    capChoices.sort((left, right) => left - right);
  }
  return (
    <Menu modal={false}>
      <MenuTrigger
        render={
          <IconButton label={t("settings:loadBalancer_accountOptions", { account: label })}>
            <EllipsisIcon className="size-3.5" />
          </IconButton>
        }
      />
      <ComposerPickerMenuPopup align="end" className="w-52 min-w-52">
        {pool.strategy !== "spread" ? (
          <MenuSub>
            <MenuSubTrigger>{t("settings:loadBalancer_accountCap")}</MenuSubTrigger>
            <ComposerPickerMenuSubPopup className="min-w-44">
              <MenuRadioGroup
                value={capOverride === undefined ? ACCOUNT_CAP_POOL : String(capOverride)}
                onValueChange={(value) =>
                  edit((current) =>
                    setLoadBalancerAccountOverride(current, pool.id, instanceId, {
                      capPercent: value === ACCOUNT_CAP_POOL ? null : Number(value),
                    }),
                  )
                }
              >
                <MenuRadioItem value={ACCOUNT_CAP_POOL}>
                  {t("settings:loadBalancer_accountCapPool", { percent: pool.capPercent })}
                </MenuRadioItem>
                {capChoices.map((percent) => (
                  <MenuRadioItem key={percent} value={String(percent)}>
                    {t("settings:loadBalancer_capValue", { percent })}
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            </ComposerPickerMenuSubPopup>
          </MenuSub>
        ) : null}
        <MenuItem
          onClick={() =>
            edit((current) =>
              setLoadBalancerAccountOverride(current, pool.id, instanceId, { paused: !paused }),
            )
          }
        >
          {paused
            ? t("settings:loadBalancer_accountResume")
            : t("settings:loadBalancer_accountPause")}
        </MenuItem>
      </ComposerPickerMenuPopup>
    </Menu>
  );
}
