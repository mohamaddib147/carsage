import { createContext, useContext } from "react";
import { DEFAULT_THEME } from "./carBrandThemes.js";

export const ActiveCarContext = createContext(undefined);

/** What useActiveCar returns outside a provider: nothing active, the first car wins, no theming. */
const INERT = {
  cars: [],
  activeCarId: null,
  setActiveCarId: () => {},
  selectInitialCar: (list) => list[0]?.id ?? "",
  activeCar: null,
  theme: DEFAULT_THEME,
  lookupFailed: false,
};

/**
 * The active car, its brand theme, and a way to change it. Safe to call
 * without a surrounding <ActiveCarProvider> (see file header) — returns
 * inert defaults (no active car, "first car" selection, DEFAULT_THEME, a no-op setter) instead
 * of throwing.
 * @returns {{ cars: object[], activeCarId: string|null, setActiveCarId: (carId: string, make?: string) => void, selectInitialCar: (list: object[]) => string, activeCar: object|null, theme: typeof DEFAULT_THEME, lookupFailed: boolean }}
 */
export function useActiveCar() {
  return useContext(ActiveCarContext) ?? INERT;
}
