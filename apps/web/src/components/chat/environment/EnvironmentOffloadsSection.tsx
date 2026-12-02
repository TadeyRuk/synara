// FILE: EnvironmentOffloadsSection.tsx
// Purpose: Lists the agents this thread sent to the operator's other machines, each opening
//          its real chat on that machine.
// Layer: Environment panel UI
import { useState } from "react";

import { ServerIcon } from "~/lib/icons";

import { useThreadOffloads } from "../../MachineBadge";
import { OffloadChatDialog, type OffloadChatTarget } from "../../OffloadChatDialog";
import { StatusDot } from "../../ui/status-chip";
import {
  ENVIRONMENT_ROW_ICON_CLASS_NAME,
  EnvironmentRow,
  EnvironmentSectionDivider,
  EnvironmentSectionLabel,
} from "./EnvironmentRow";

export function EnvironmentOffloadsSection(props: {
  readonly threadId: string;
  readonly cwd: string | null;
  readonly onOpened: () => void;
}) {
  const { offloads } = useThreadOffloads(props.threadId, props.cwd);
  const [target, setTarget] = useState<OffloadChatTarget | null>(null);
  if (offloads.length === 0 && !target) return null;
  return (
    <>
      <EnvironmentSectionDivider />
      <div className="flex flex-col gap-0.5" data-testid="environment-offloads-section">
        <EnvironmentSectionLabel>Offloaded agents</EnvironmentSectionLabel>
        {offloads.map(({ job, host, target: chat, state, dot, running }) => (
          <EnvironmentRow
            key={job.id}
            icon={<ServerIcon className={ENVIRONMENT_ROW_ICON_CLASS_NAME} aria-hidden />}
            label={chat.title}
            trailing={
              <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                <StatusDot className={dot} pulse={running} />
                {host.label} · {state}
              </span>
            }
            aria-label={`${chat.title}, on ${host.label}: ${state}. Open conversation`}
            onClick={() => setTarget(chat)}
          />
        ))}
      </div>
      {target ? (
        <OffloadChatDialog
          key={`${target.hostId}:${target.threadId}`}
          target={target}
          onClose={() => {
            setTarget(null);
            props.onOpened();
          }}
        />
      ) : null}
    </>
  );
}
