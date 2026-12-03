// FILE: CliProxyTextField.tsx
// Purpose: A settings input that saves on blur or Enter, so a half-typed address or key is
//          never sent. In secret mode the saved value is never shown: the field says it is
//          saved, typing replaces it, and Remove clears it.
// Layer: Settings UI
// Exports: CliProxyTextField

import { useState } from "react";

import { useTranslation } from "~/i18n";

import { Button } from "../../ui/button";
import { Input } from "../../ui/input";

export function CliProxyTextField({
  id,
  label,
  value,
  secret = false,
  configured = false,
  placeholder,
  invalid = false,
  disabled = false,
  onCommit,
}: {
  id: string;
  label: string;
  /** Committed value; ignored for a secret, whose value is never sent to the page. */
  value?: string;
  secret?: boolean;
  /** Secret only: a key is already stored on the server. */
  configured?: boolean;
  placeholder?: string;
  invalid?: boolean;
  disabled?: boolean;
  onCommit: (next: string) => void | Promise<unknown>;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<string | null>(null);
  const shown = draft ?? (secret ? "" : (value ?? ""));

  const commit = () => {
    if (draft === null) return;
    const next = draft.trim();
    setDraft(null);
    // An untouched secret stays as stored; an unchanged value is not sent again.
    if (secret ? next.length === 0 : next === (value ?? "")) return;
    void onCommit(next);
  };

  return (
    <div className="flex w-full items-center gap-2 sm:w-72">
      <Input
        id={id}
        aria-label={label}
        aria-invalid={invalid || undefined}
        size="sm"
        variant="soft"
        className="min-w-0 flex-1 font-mono"
        type={secret ? "password" : "text"}
        autoComplete="off"
        spellCheck={false}
        disabled={disabled}
        value={shown}
        placeholder={secret && configured ? t("settings:cliProxy_keySaved") : placeholder}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.currentTarget.blur();
          if (event.key === "Escape") setDraft(null);
        }}
      />
      {secret && configured ? (
        <Button
          type="button"
          size="xs"
          variant="ghost"
          disabled={disabled}
          onClick={() => void onCommit("")}
        >
          {t("settings:cliProxy_removeKey")}
        </Button>
      ) : null}
    </div>
  );
}
