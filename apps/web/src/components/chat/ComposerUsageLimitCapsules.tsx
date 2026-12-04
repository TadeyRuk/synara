// FILE: ComposerUsageLimitCapsules.tsx
// Purpose: Provider usage limits above the composer. A reached limit opens a card on its
// own (like Claude Code's limit prompt and the cache-review card): reset time, usage
// windows, auto-resume switches, and Change model. When the chat can go somewhere else
// (another account with room, the load balancer pool's fallback, any signed-in provider)
// the card asks where to continue. Collapsing it leaves a capsule that reopens it;
// resuming and approaching-limit states stay compact capsules.
// The clock only re-renders labels; it never dispatches work.
// Layer: Chat composer UI
// Exports: ComposerUsageLimitCapsules, ComposerUsageLimitCard, usageLimitCardKey

import {
  PROVIDER_DISPLAY_NAMES,
  type ModelSelection,
  type OrchestrationThread,
  type ProviderInstanceId,
  type ProviderKind,
} from "@synara/contracts";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useMemo, useState } from "react";

import { getProviderInstanceOptions, useAppSettings } from "~/appSettings";
import { useComposerDraftStore } from "~/composerDraftStore";
import { useProviderStatusesForLocalConfig } from "~/hooks/useProviderStatusesForLocalConfig";
import { readExecutionContext } from "~/lib/hosts/executionContext";
import { resolveThreadHandoffModelSelection } from "~/lib/threadHandoff";
import { formatThreadModelSummaryLabel, resolveThreadModelSummary } from "~/lib/threadModelSummary";
import { useStore } from "~/store";
import type { Thread } from "~/types";
import { useNowMs } from "~/hooks/useNowMs";
import {
  type UsageLimitRecoverySettingState,
  useUsageLimitRecoverySetting,
} from "~/hooks/useUsageLimitRecoverySetting";
import { useTranslation } from "~/i18n";
import {
  CheckIcon,
  ChevronDownIcon,
  ClockIcon,
  InfoIcon,
  PlusIcon,
  UsageGaugeIcon,
} from "~/lib/icons";
import type { RateLimitStatus } from "~/lib/rateLimitStatus";
import { formatRateLimitResetCountdown, formatRateLimitResetTime } from "~/lib/rateLimits";
import { serverAllProviderUsageQueryOptions } from "~/lib/serverReactQuery";
import { cn } from "~/lib/utils";
import { useProviderUsageMenuModel } from "../ProviderUsageMenuControl";
import { ProviderUsageLimitRows } from "../ProviderUsageLimitRows";
import { useLoadBalancerAccounts } from "../settings/loadBalancer/useLoadBalancerAccounts";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { DisclosureRegion } from "../ui/DisclosureRegion";
import { IconButton } from "../ui/icon-button";
import { LiveStatusSpinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { COMPOSER_CAPSULE_ACTION_CLASS_NAME, ComposerCapsule } from "./ComposerCapsule";
import { ComposerChoiceRow } from "./ComposerChoiceRow";
import { ComposerTipRow } from "./ComposerTipRow";
import { COMPOSER_INPUT_SURFACE_CLASS_NAME } from "./composerPickerStyles";
import { COMPOSER_STACKED_PANEL_ICON_CLASS_NAME } from "./composerStackedPanelStyles";
import {
  deriveLimitPromptModel,
  type LimitPromptModel,
  type LimitPromptOption,
  type LimitPromptOptionKind,
} from "./limitPrompt.logic";

type UsageLimitRecovery = NonNullable<OrchestrationThread["usageLimitRecovery"]>;

const COUNTDOWN_REFRESH_MS = 15_000;
const WARNING_ICON_CLASS_NAME = "size-3.5 shrink-0 text-warning";

interface UsageLimitInputs {
  /** Current quota state after the "show rate-limit warnings" preference. */
  rateLimitStatus: RateLimitStatus | null;
  /** The owning computer's durable wait, when one is armed and no turn is running. */
  recovery: UsageLimitRecovery | null;
}

type UsageLimitView =
  | { kind: "none" }
  | { kind: "warning"; status: RateLimitStatus }
  | { kind: "resuming" }
  | { kind: "awaiting-host" }
  | {
      kind: "limited";
      resetAt: string | undefined;
      resetTime: string | null;
      countdown: string;
    };

function useUsageLimitView({ rateLimitStatus, recovery }: UsageLimitInputs): UsageLimitView {
  const { t, formatLocale } = useTranslation();
  const { settings } = useAppSettings();
  const limited = rateLimitStatus?.status === "rejected";
  const active = limited || rateLimitStatus !== null || recovery !== null;
  const nowMs = useNowMs(active, COUNTDOWN_REFRESH_MS);
  if (recovery?.state === "resuming") return { kind: "resuming" };
  if (!limited && recovery === null) {
    return rateLimitStatus?.status === "allowed_warning"
      ? { kind: "warning", status: rateLimitStatus }
      : { kind: "none" };
  }
  // The armed wait owns the deadline; otherwise the provider's reported reset does.
  const resetAt = recovery?.resetAt ?? rateLimitStatus?.resetsAt;
  const resetMs = resetAt ? Date.parse(resetAt) : Number.NaN;
  const resetPending = Number.isFinite(resetMs) && resetMs > nowMs;
  if (recovery && !resetPending) return { kind: "awaiting-host" };
  return {
    kind: "limited",
    resetAt,
    resetTime: resetPending
      ? formatRateLimitResetTime(resetMs, nowMs, formatLocale, settings.timestampFormat)
      : null,
    countdown: resetAt && resetPending ? formatRateLimitResetCountdown(resetAt, t) : "",
  };
}

/** Identity of one limit episode for the card's collapsed state: a new wait or a new
 *  reported reset reopens the card. */
export function usageLimitCardKey(
  threadId: string,
  { rateLimitStatus, recovery }: UsageLimitInputs,
): string | null {
  if (recovery === null && rateLimitStatus?.status !== "rejected") return null;
  return [threadId, recovery?.id ?? "", rateLimitStatus?.resetsAt ?? recovery?.resetAt ?? ""].join(
    "\u001f",
  );
}

function providerDisplayName(provider: ProviderKind | undefined): string | null {
  return provider ? PROVIDER_DISPLAY_NAMES[provider] : null;
}

interface ComposerUsageLimitCapsulesProps extends UsageLimitInputs {
  /** The approaching-limit tip is not dismissed and not shown elsewhere (Environment). */
  showWarning: boolean;
  /** The limit card is showing, so the capsule row stays quiet. */
  cardOpen: boolean;
  onOpenCard: () => void;
  onDismissWarning: () => void;
  onCancelRecovery: () => void;
}

/** Capsule-row presence: the approaching tip, live resume progress, or the collapsed card. */
const wholePercentFormatters = new Map<string, Intl.NumberFormat>();

/** Formats a 0–1 ratio as a whole percent; formatters are cached per locale. */
function formatWholePercent(locale: string, value: number): string {
  let formatter = wholePercentFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 0 });
    wholePercentFormatters.set(locale, formatter);
  }
  return formatter.format(value);
}

export function ComposerUsageLimitCapsules({
  rateLimitStatus,
  recovery,
  showWarning,
  cardOpen,
  onOpenCard,
  onDismissWarning,
  onCancelRecovery,
}: ComposerUsageLimitCapsulesProps) {
  const { t, formatLocale } = useTranslation();
  const recoverySetting = useUsageLimitRecoverySetting();
  const view = useUsageLimitView({ rateLimitStatus, recovery });

  switch (view.kind) {
    case "none":
      return null;
    case "warning": {
      if (!showWarning) return null;
      const usage =
        typeof view.status.utilization === "number"
          ? formatWholePercent(formatLocale, view.status.utilization)
          : null;
      const countdown = view.status.resetsAt
        ? formatRateLimitResetCountdown(view.status.resetsAt, t)
        : "";
      return (
        <ComposerTipRow
          icon={<UsageGaugeIcon aria-hidden className={COMPOSER_STACKED_PANEL_ICON_CLASS_NAME} />}
          message={
            <>
              {usage ? t("chat:usageLimit_used", { usage }) : t("chat:usageLimit_approaching")}
              {countdown ? <span className="text-muted-foreground"> · {countdown}</span> : null}
            </>
          }
          onDismiss={onDismissWarning}
          dismissLabel={t("chat:rateLimit_dismissStatus")}
          testId="composer-usage-limit-warning"
        />
      );
    }
    case "resuming":
      return (
        <ComposerCapsule
          icon={<LiveStatusSpinner className={COMPOSER_STACKED_PANEL_ICON_CLASS_NAME} />}
          testId="composer-usage-limit-capsule"
        >
          {t("chat:usageLimitResuming")}
        </ComposerCapsule>
      );
    case "awaiting-host":
      return (
        <ComposerCapsule
          icon={<ClockIcon aria-hidden className={COMPOSER_STACKED_PANEL_ICON_CLASS_NAME} />}
          testId="composer-usage-limit-capsule"
          actions={
            recoverySetting.supported ? (
              <CancelRecoveryAction onCancelRecovery={onCancelRecovery} />
            ) : undefined
          }
        >
          {t("chat:usageLimitAwaitingHost")}
        </ComposerCapsule>
      );
    case "limited":
      if (cardOpen) return null;
      return (
        <>
          <ComposerCapsule
            icon={<UsageGaugeIcon aria-hidden className={WARNING_ICON_CLASS_NAME} />}
            title={t("chat:usageLimit_showDetails")}
            ariaLabel={t("chat:usageLimit_showDetails")}
            testId="composer-usage-limit-capsule"
            onClick={onOpenCard}
          >
            {t("chat:usageLimit_reached")}
            {view.countdown ? (
              <span className="text-muted-foreground"> · {view.countdown}</span>
            ) : null}
          </ComposerCapsule>
          <AutoResumeChip
            recovery={recovery}
            resetTime={view.resetTime}
            recoverySetting={recoverySetting}
            onCancelRecovery={onCancelRecovery}
          />
        </>
      );
  }
}

function CancelRecoveryAction({ onCancelRecovery }: { onCancelRecovery: () => void }) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      className={COMPOSER_CAPSULE_ACTION_CLASS_NAME}
      aria-label={t("chat:cancelUsageLimitResume")}
      onClick={onCancelRecovery}
    >
      {t("common:form_cancel")}
    </button>
  );
}

function enableAutoResume(
  recoverySetting: UsageLimitRecoverySettingState,
  translate: ReturnType<typeof useTranslation>["t"],
) {
  if (!recoverySetting.ready) return;
  void recoverySetting.setEnabled(true).then((updated) => {
    if (!updated) return;
    toastManager.add({
      type: "success",
      title: translate("chat:usageLimit_autoResumeOnToast"),
      description: translate("chat:usageLimit_autoResumeOnToastDescription"),
    });
  });
}

function AutoResumeChip({
  recovery,
  resetTime,
  recoverySetting,
  onCancelRecovery,
}: {
  recovery: UsageLimitRecovery | null;
  resetTime: string | null;
  recoverySetting: UsageLimitRecoverySettingState;
  onCancelRecovery: () => void;
}) {
  const { t } = useTranslation();
  if (!recoverySetting.supported) return null;

  if (recovery) {
    return (
      <ComposerCapsule
        icon={
          <CheckIcon aria-hidden className="size-3.5 shrink-0 text-[var(--color-text-accent)]" />
        }
        testId="composer-usage-limit-auto-resume"
        actions={<CancelRecoveryAction onCancelRecovery={onCancelRecovery} />}
      >
        {resetTime
          ? t("chat:usageLimit_autoResumeAt", { time: resetTime })
          : t("chat:usageLimit_autoResume")}
      </ComposerCapsule>
    );
  }

  if (!recoverySetting.enabled) {
    return (
      <ComposerCapsule
        icon={<PlusIcon aria-hidden className={COMPOSER_STACKED_PANEL_ICON_CLASS_NAME} />}
        className="border-dashed"
        title={t("chat:usageLimit_enableAutoResumeTitle")}
        testId="composer-usage-limit-auto-resume"
        onClick={() => enableAutoResume(recoverySetting, t)}
      >
        {t("chat:usageLimit_autoResume")}
      </ComposerCapsule>
    );
  }

  return (
    <ComposerCapsule
      icon={<InfoIcon aria-hidden className="size-3.5 shrink-0" />}
      className="text-muted-foreground"
      title={t("chat:usageLimit_autoResumeUnavailableTitle")}
      testId="composer-usage-limit-auto-resume"
    >
      {t("chat:usageLimit_autoResumeUnavailable")}
    </ComposerCapsule>
  );
}

interface ComposerUsageLimitCardProps extends UsageLimitInputs {
  provider: ProviderKind | undefined;
  instanceId: string | undefined;
  onCollapse: () => void;
  onCancelRecovery: () => void;
  onChangeModel?: (() => void) | undefined;
  /** The limited chat; with `onContinueElsewhere` the card offers where to continue. */
  thread?: Thread | undefined;
  /** Hands the chat to `selection` in place and resumes the stopped turn. */
  onContinueElsewhere?: ((selection: ModelSelection) => Promise<boolean>) | undefined;
}

/** The reached-limit card: opens on its own, collapses into the capsule row. */
export function ComposerUsageLimitCard({
  provider,
  instanceId,
  rateLimitStatus,
  recovery,
  onCollapse,
  onCancelRecovery,
  onChangeModel,
  thread,
  onContinueElsewhere,
}: ComposerUsageLimitCardProps) {
  const { t } = useTranslation();
  const recoverySetting = useUsageLimitRecoverySetting();
  const view = useUsageLimitView({ rateLimitStatus, recovery });
  if (view.kind !== "limited") return null;
  if (thread && onContinueElsewhere) {
    return (
      <UsageLimitDestinationCard
        thread={thread}
        view={view}
        provider={provider}
        instanceId={instanceId}
        recovery={recovery}
        recoverySetting={recoverySetting}
        onCollapse={onCollapse}
        onCancelRecovery={onCancelRecovery}
        onChangeModel={onChangeModel}
        onContinueElsewhere={onContinueElsewhere}
      />
    );
  }

  const providerName = providerDisplayName(provider);
  const armed = recovery !== null;
  const title = providerName
    ? t("chat:usageLimit_cardTitle", { provider: providerName })
    : t("chat:usageLimit_cardTitleNoProvider");
  const resetLine = view.resetTime
    ? view.countdown
      ? t("chat:usageLimit_cardResets", { time: view.resetTime, countdown: view.countdown })
      : t("chat:usageLimit_cardResetsAt", { time: view.resetTime })
    : null;
  const body = armed
    ? t("chat:usageLimit_cardArmed")
    : recoverySetting.supported && recoverySetting.enabled
      ? t("chat:usageLimit_cardUnarmed")
      : t("chat:usageLimit_cardManual");

  return (
    <section
      aria-label={title}
      data-testid="composer-usage-limit-card"
      className={cn(COMPOSER_INPUT_SURFACE_CLASS_NAME, "overflow-hidden px-3.5 py-3")}
    >
      <div className="flex items-start gap-2.5">
        <UsageGaugeIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
        <div className="min-w-0 flex-1">
          <p className="text-ui-lg font-medium leading-snug text-foreground">{title}</p>
          <p className="mt-1 text-ui leading-relaxed text-muted-foreground">
            {resetLine ? <span className="text-muted-foreground">{resetLine} </span> : null}
            {body}
          </p>
        </div>
        <IconButton
          variant="ghost"
          size="icon-chip"
          label={t("chat:usageLimit_collapse")}
          onClick={onCollapse}
        >
          <ChevronDownIcon />
        </IconButton>
      </div>
      {provider ? <UsageLimitWindows provider={provider} instanceId={instanceId} /> : null}
      <div className="mt-2.5 space-y-0.5">
        <AutoResumeRows
          armed={armed}
          resetTime={view.resetTime}
          recoverySetting={recoverySetting}
          onCancelRecovery={onCancelRecovery}
        />
        {onChangeModel ? (
          <ComposerChoiceRow
            shortcut={null}
            layout="stacked"
            label={t("chat:providerModelPicker_changeModel")}
            description={t("chat:usageLimit_changeModelDescription")}
            onSelect={onChangeModel}
          />
        ) : null}
      </div>
    </section>
  );
}

/** "Resume this task at reset" and "Always resume after limits", when this computer can. */
function AutoResumeRows({
  armed,
  resetTime,
  recoverySetting,
  onCancelRecovery,
}: {
  armed: boolean;
  resetTime: string | null;
  recoverySetting: UsageLimitRecoverySettingState;
  onCancelRecovery: () => void;
}) {
  const { t } = useTranslation();
  if (!recoverySetting.supported) return null;
  return (
    <>
      <UsageLimitSwitchRow
        label={t("chat:usageLimit_resumeThisTask")}
        description={
          armed && resetTime
            ? t("chat:usageLimit_resumeThisTaskArmed", { time: resetTime })
            : armed
              ? t("chat:usageLimitAwaitingHost")
              : t("chat:usageLimit_resumeThisTaskUnavailable")
        }
        checked={armed}
        disabled={!armed}
        onCheckedChange={(checked) => {
          if (!checked) onCancelRecovery();
        }}
      />
      <UsageLimitSwitchRow
        label={t("chat:usageLimit_alwaysResume")}
        description={t("chat:usageLimit_alwaysResumeDescription")}
        checked={recoverySetting.enabled}
        disabled={!recoverySetting.ready}
        onCheckedChange={(checked) =>
          checked ? enableAutoResume(recoverySetting, t) : void recoverySetting.setEnabled(false)
        }
      />
    </>
  );
}

type LimitedUsageLimitView = Extract<UsageLimitView, { kind: "limited" }>;

/** The chat is somewhere a fresh model can pick it up: an account, provider and model. */
interface LimitPromptDestination {
  readonly label: string;
  readonly selection: ModelSelection | null;
}

/** Where a same-thread handoff to this account would land, model included. */
function useResolveDestinationSelection(thread: Thread) {
  const projectDefault = useStore(
    (store) =>
      store.projects.find((project) => project.id === thread.projectId)?.defaultModelSelection,
  );
  const sticky = useComposerDraftStore((store) => store.stickyModelSelectionByProvider);
  return (provider: ProviderKind, instanceId: ProviderInstanceId): ModelSelection | null => {
    // Another account of the same provider keeps the chat's own model.
    if (provider === thread.modelSelection.provider) {
      return { ...thread.modelSelection, instanceId };
    }
    try {
      return resolveThreadHandoffModelSelection({
        sourceThread: thread,
        targetProvider: provider,
        targetProviderInstanceId: instanceId,
        projectDefaultModelSelection: projectDefault,
        stickyModelSelectionByProvider: sticky,
      });
    } catch {
      // Pi has no default model: the user picks one with Change model first.
      return null;
    }
  };
}

/**
 * The reached-limit card when the chat could continue elsewhere: one row per destination,
 * the auto-resume switches under "wait", a provider/account picker under "pick", and a
 * button that waits or continues. With nowhere else to go it reads like the plain card.
 */
function UsageLimitDestinationCard({
  thread,
  view,
  provider,
  instanceId,
  recovery,
  recoverySetting,
  onCollapse,
  onCancelRecovery,
  onChangeModel,
  onContinueElsewhere,
}: {
  thread: Thread;
  view: LimitedUsageLimitView;
  provider: ProviderKind | undefined;
  instanceId: string | undefined;
  recovery: UsageLimitRecovery | null;
  recoverySetting: UsageLimitRecoverySettingState;
  onCollapse: () => void;
  onCancelRecovery: () => void;
  onChangeModel: (() => void) | undefined;
  onContinueElsewhere: (selection: ModelSelection) => Promise<boolean>;
}) {
  const { t, formatLocale } = useTranslation();
  const { settings } = useAppSettings();
  const data = useLoadBalancerAccounts();
  const statuses = useProviderStatusesForLocalConfig();
  const providerInstances = useMemo(() => getProviderInstanceOptions(settings), [settings]);
  const nowMs = useNowMs(true, COUNTDOWN_REFRESH_MS);
  const executionContext = readExecutionContext();
  const remote = Boolean(executionContext?.remote || executionContext?.remoteHostId);
  const model: LimitPromptModel = useMemo(
    () =>
      deriveLimitPromptModel({
        thread,
        lbSettings: data.settings,
        usageByInstance: data.usagePercentByInstance,
        resetAtByInstance: data.resetAtByInstance,
        statuses,
        providerInstances,
        nowMs,
        remote,
      }),
    [data, nowMs, providerInstances, remote, statuses, thread],
  );
  const resolveSelection = useResolveDestinationSelection(thread);
  const [chosenKind, setChosenKind] = useState<LimitPromptOptionKind | null>(null);
  const [chosenTargetId, setChosenTargetId] = useState<ProviderInstanceId | null>(null);
  const [continuing, setContinuing] = useState(false);

  const armed = recovery !== null;
  const accountLabel = (id: string) =>
    providerInstances.find((instance) => instance.instanceId === id)?.label ?? id;
  const targetLabel = (targetProvider: ProviderKind, id: ProviderInstanceId) => {
    const providerName = PROVIDER_DISPLAY_NAMES[targetProvider];
    const label = accountLabel(id);
    return label === providerName ? providerName : `${providerName} · ${label}`;
  };
  const formatTime = (iso: string) => {
    const resetMs = Date.parse(iso);
    return formatRateLimitResetTime(resetMs, nowMs, formatLocale, settings.timestampFormat);
  };

  const kinds = new Set(model.options.map((option) => option.kind));
  const selectedKind: LimitPromptOptionKind =
    chosenKind !== null && kinds.has(chosenKind) ? chosenKind : model.preselected;
  const choosableTargets = model.pickTargets.filter((target) => !target.limited);
  const pickTarget =
    choosableTargets.find((target) => target.instanceId === chosenTargetId) ??
    choosableTargets[0] ??
    null;

  const destinationFor = (option: LimitPromptOption): LimitPromptDestination | null => {
    switch (option.kind) {
      case "wait":
        return null;
      case "account":
      case "fallback":
        return {
          label: targetLabel(option.provider, option.instanceId),
          selection: resolveSelection(option.provider, option.instanceId),
        };
      case "pick":
        return pickTarget
          ? {
              label: targetLabel(pickTarget.provider, pickTarget.instanceId),
              selection: resolveSelection(pickTarget.provider, pickTarget.instanceId),
            }
          : null;
    }
  };
  const selectedOption = model.options.find((option) => option.kind === selectedKind);
  const destination = selectedOption ? destinationFor(selectedOption) : null;

  const providerName = provider ? PROVIDER_DISPLAY_NAMES[provider] : null;
  const title = model.poolFull
    ? t("chat:usageLimit_poolFullTitle", {
        provider: PROVIDER_DISPLAY_NAMES[model.poolFull.provider],
      })
    : providerName
      ? t("chat:usageLimit_cardTitle", { provider: providerName })
      : t("chat:usageLimit_cardTitleNoProvider");
  const resetLine = view.resetTime
    ? view.countdown
      ? t("chat:usageLimit_cardResets", { time: view.resetTime, countdown: view.countdown })
      : t("chat:usageLimit_cardResetsAt", { time: view.resetTime })
    : null;
  const poolResets =
    model.poolFull && model.poolFull.resets.length > 0
      ? `${model.poolFull.resets
          .map((reset) =>
            t("chat:usageLimit_poolResets", {
              account: accountLabel(reset.instanceId),
              time: formatTime(reset.resetAt),
            }),
          )
          .join(", ")}.`
      : null;
  const prompting = model.options.length > 1;
  const body = prompting
    ? t("chat:usageLimit_pickWhere")
    : armed
      ? t("chat:usageLimit_cardArmed")
      : recoverySetting.supported && recoverySetting.enabled
        ? t("chat:usageLimit_cardUnarmed")
        : t("chat:usageLimit_cardManual");
  const currentAccount = targetLabel(model.provider, model.instanceId);

  const optionRow = (option: LimitPromptOption, index: number) => {
    const selected = option.kind === selectedKind;
    const select = () => setChosenKind(option.kind);
    switch (option.kind) {
      case "wait":
        return (
          <ComposerChoiceRow
            key="wait"
            shortcut={index + 1}
            layout="stacked"
            selected={selected}
            label={t("chat:usageLimit_optionWait")}
            description={
              armed && view.resetTime
                ? t("chat:usageLimit_optionWaitDescription", {
                    account: currentAccount,
                    time: view.resetTime,
                  })
                : t("chat:usageLimit_optionWaitDescriptionManual", { account: currentAccount })
            }
            badge={
              view.countdown ? (
                <Badge variant="outline" size="sm" className="font-normal">
                  {view.countdown}
                </Badge>
              ) : undefined
            }
            onSelect={select}
          />
        );
      case "account":
        return (
          <ComposerChoiceRow
            key="account"
            shortcut={index + 1}
            layout="stacked"
            selected={selected}
            label={t("chat:usageLimit_optionAccount", {
              account: targetLabel(option.provider, option.instanceId),
            })}
            description={t("chat:usageLimit_optionAccountDescription", {
              provider: PROVIDER_DISPLAY_NAMES[option.provider],
            })}
            badge={
              option.usage !== undefined ? (
                <Badge variant="outline" size="sm" className="font-normal">
                  {t("chat:usageLimit_pickerUsage", { percent: Math.round(option.usage) })}
                </Badge>
              ) : undefined
            }
            onSelect={select}
          />
        );
      case "fallback":
        return (
          <ComposerChoiceRow
            key="fallback"
            shortcut={index + 1}
            layout="stacked"
            selected={selected}
            label={t("chat:usageLimit_optionFallback", {
              target: targetLabel(option.provider, option.instanceId),
            })}
            description={t("chat:usageLimit_optionFallbackDescription", {
              pool: t("settings:loadBalancer_poolName", {
                provider: PROVIDER_DISPLAY_NAMES[model.provider],
              }),
            })}
            badge={
              <Badge variant="info" size="sm">
                {t("chat:usageLimit_optionFallbackTag")}
              </Badge>
            }
            onSelect={select}
          />
        );
      case "pick":
        return (
          <ComposerChoiceRow
            key="pick"
            shortcut={index + 1}
            layout="stacked"
            selected={selected}
            label={t("chat:usageLimit_optionPick")}
            description={t("chat:usageLimit_optionPickDescription")}
            onSelect={select}
          />
        );
    }
  };

  const continueElsewhere = () => {
    const selection = destination?.selection;
    if (!selection || continuing) return;
    setContinuing(true);
    void onContinueElsewhere(selection).then(
      () => setContinuing(false),
      () => setContinuing(false),
    );
  };

  const pickedSelection = pickTarget
    ? resolveSelection(pickTarget.provider, pickTarget.instanceId)
    : null;
  const pickedModelSummary = pickedSelection ? resolveThreadModelSummary(pickedSelection) : null;

  return (
    <section
      aria-label={title}
      data-testid="composer-usage-limit-card"
      className={cn(COMPOSER_INPUT_SURFACE_CLASS_NAME, "overflow-hidden px-3.5 py-3")}
    >
      <div className="flex items-start gap-2.5">
        <UsageGaugeIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
        <div className="min-w-0 flex-1">
          <p className="text-ui-lg font-medium leading-snug text-foreground/90">{title}</p>
          <p className="mt-1 text-ui leading-relaxed text-muted-foreground">
            {poolResets ? (
              <span className="text-foreground/80">{poolResets} </span>
            ) : resetLine ? (
              <span className="text-foreground/80">{resetLine} </span>
            ) : null}
            {body}
          </p>
        </div>
        <IconButton
          variant="ghost"
          size="icon-chip"
          label={t("chat:usageLimit_collapse")}
          onClick={onCollapse}
        >
          <ChevronDownIcon />
        </IconButton>
      </div>
      {provider ? <UsageLimitWindows provider={provider} instanceId={instanceId} /> : null}
      {prompting ? (
        <>
          <div
            role="group"
            aria-label={t("chat:usageLimit_optionsLabel")}
            className="mt-2.5 space-y-0.5"
            data-testid="composer-usage-limit-options"
          >
            {model.options.map(optionRow)}
          </div>
          <DisclosureRegion open={selectedKind === "wait"}>
            <div className="space-y-0.5 pt-0.5">
              <AutoResumeRows
                armed={armed}
                resetTime={view.resetTime}
                recoverySetting={recoverySetting}
                onCancelRecovery={onCancelRecovery}
              />
            </div>
          </DisclosureRegion>
          <DisclosureRegion open={selectedKind === "pick"}>
            <div
              className="mt-1.5 space-y-1.5 rounded-lg border border-border/60 bg-background/40 p-2"
              data-testid="composer-usage-limit-picker"
            >
              <p className="px-1 text-ui-sm text-muted-foreground">
                {t("chat:usageLimit_pickerTitle")}
              </p>
              <div
                role="group"
                aria-label={t("chat:usageLimit_pickerTitle")}
                className="grid gap-0.5 sm:grid-cols-2"
              >
                {model.pickTargets.map((target) => (
                  <ComposerChoiceRow
                    key={target.instanceId}
                    shortcut={null}
                    layout="stacked"
                    selected={pickTarget?.instanceId === target.instanceId}
                    disabled={target.limited}
                    label={targetLabel(target.provider, target.instanceId)}
                    description={
                      target.limited
                        ? t("chat:usageLimit_pickerLimited")
                        : target.usage !== undefined
                          ? t("chat:usageLimit_pickerUsage", { percent: Math.round(target.usage) })
                          : null
                    }
                    onSelect={() => setChosenTargetId(target.instanceId)}
                  />
                ))}
              </div>
              <p className="px-1 text-ui-sm text-muted-foreground">
                {pickedModelSummary ? (
                  <span className="text-foreground/80">
                    {t("chat:usageLimit_pickerModel", {
                      model: formatThreadModelSummaryLabel(pickedModelSummary),
                    })}{" "}
                  </span>
                ) : null}
                {t("chat:usageLimit_pickerHint")}
              </p>
              {onChangeModel ? (
                <ComposerChoiceRow
                  shortcut={null}
                  layout="stacked"
                  label={t("chat:providerModelPicker_changeModel")}
                  description={t("chat:usageLimit_changeModelDescription")}
                  onSelect={onChangeModel}
                />
              ) : null}
            </div>
          </DisclosureRegion>
          <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={onCollapse}>
              {t("chat:usageLimit_notNow")}
            </Button>
            {selectedKind === "wait" ? (
              <Button size="sm" variant="outline" onClick={onCollapse}>
                {armed && view.resetTime
                  ? t("chat:usageLimit_ctaWait", { time: view.resetTime })
                  : t("chat:usageLimit_ctaWaitNoTime")}
              </Button>
            ) : (
              <Button
                size="sm"
                disabled={continuing || !destination?.selection}
                onClick={continueElsewhere}
                data-testid="composer-usage-limit-continue"
              >
                {continuing ? <LiveStatusSpinner className="size-3.5" /> : null}
                {t("chat:usageLimit_ctaContinue", { target: destination?.label ?? "" })}
              </Button>
            )}
          </div>
        </>
      ) : (
        <div className="mt-2.5 space-y-0.5">
          <AutoResumeRows
            armed={armed}
            resetTime={view.resetTime}
            recoverySetting={recoverySetting}
            onCancelRecovery={onCancelRecovery}
          />
          {onChangeModel ? (
            <ComposerChoiceRow
              shortcut={null}
              layout="stacked"
              label={t("chat:providerModelPicker_changeModel")}
              description={t("chat:usageLimit_changeModelDescription")}
              onSelect={onChangeModel}
            />
          ) : null}
        </div>
      )}
    </section>
  );
}

/** Same lane and padding as ComposerChoiceRow (stacked), with a switch instead of a chip. */
function UsageLimitSwitchRow({
  label,
  description,
  checked,
  disabled,
  onCheckedChange,
}: {
  label: string;
  description: string;
  checked: boolean;
  disabled: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <label
      className={cn(
        "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 transition-colors duration-150",
        disabled
          ? "cursor-default"
          : "cursor-pointer hover:bg-[var(--color-background-button-secondary-hover)]",
      )}
    >
      <span className="min-w-0 flex-1">
        <span
          className={cn(
            "block text-ui font-medium leading-5",
            disabled ? "text-muted-foreground" : "text-foreground",
          )}
        >
          {label}
        </span>
        <span className="block text-ui-sm leading-snug text-muted-foreground">{description}</span>
      </span>
      <Switch
        checked={checked}
        disabled={disabled}
        onCheckedChange={(next) => onCheckedChange(Boolean(next))}
        aria-label={label}
      />
    </label>
  );
}

/** Live usage windows for the limited account, from the same snapshot as Environment → Usage. */
function UsageLimitWindows({
  provider,
  instanceId,
}: {
  provider: ProviderKind;
  instanceId: string | undefined;
}): ReactNode {
  const usageQuery = useQuery(serverAllProviderUsageQueryOptions());
  // The thread can outlive its settings entry. Keep its quota scoped to the
  // original account while settings load or after an account is removed.
  const usageInstanceId = instanceId ?? provider;
  const snapshot = usageQuery.data?.find(
    (entry) =>
      entry.provider === provider && (entry.instanceId ?? entry.provider) === usageInstanceId,
  );
  const model = useProviderUsageMenuModel(provider, {
    instanceId: usageInstanceId,
    providerSnapshot: snapshot,
  });
  if (model.rows.length === 0) return null;
  return (
    <div className="mt-3 pl-[26px]">
      <ProviderUsageLimitRows rows={model.rows} surface="popover" />
    </div>
  );
}
