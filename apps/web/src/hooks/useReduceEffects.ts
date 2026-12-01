// FILE: useReduceEffects.ts
// Purpose: Marks the app root when blurs and fades are turned off (see the end of index.css).
// Layer: Web appearance override hook
// Exports: useReduceEffects

import { useEffect } from "react";
import { useAppSettings } from "../appSettings";

export function useReduceEffects() {
  const { settings } = useAppSettings();
  useEffect(() => {
    if (!settings.reduceEffects) return;
    document.documentElement.dataset.reduceEffects = "true";
    return () => {
      delete document.documentElement.dataset.reduceEffects;
    };
  }, [settings.reduceEffects]);
}
