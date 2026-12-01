// FILE: offloadMention.ts
// Purpose: Reads "@machine task" out of a composer prompt.

export interface OffloadMachine {
  readonly id: string;
  readonly label: string;
}

/** What the @ menu inserts. */
export function machineAlias(machine: OffloadMachine): string {
  return machine.id.toLowerCase();
}

/** The machine named at the start or end of a message, and the task without it. */
export function parseOffloadMention(
  prompt: string,
  machines: readonly OffloadMachine[],
): { machine: OffloadMachine; task: string } | null {
  const text = prompt.trim();
  const find = (token: string | undefined) =>
    machines.find(
      (machine) =>
        token?.toLowerCase() === machineAlias(machine) ||
        token?.toLowerCase() === machine.label.toLowerCase(),
    );
  const start = /^@([\w.-]+)(?=$|[\s,:])[\s,:]*/.exec(text);
  const first = find(start?.[1]);
  if (start && first) return { machine: first, task: text.slice(start[0].length).trim() };
  const end = /\s@([\w.-]+?)[.!?]?$/.exec(text);
  const last = find(end?.[1]);
  return end && last ? { machine: last, task: text.slice(0, end.index).trim() } : null;
}

/** Cheap check, so ordinary messages never wait for the machine list. */
export const mayMentionMachine = (prompt: string) =>
  /^\s*@[\w.-]+/.test(prompt) || /\s@[\w.-]+?[.!?]?\s*$/.test(prompt);
