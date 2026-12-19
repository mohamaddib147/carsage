import { createContext, useContext } from "react";

export const CurrencyContext = createContext(undefined);

/**
 * The current primary currency and its setter. Must be used within a <CurrencyProvider>
 * (main.jsx), like useAuth within an AuthProvider.
 * @returns {{ currency: "USD" | "LBP", setCurrency: (next: "USD" | "LBP") => void }}
 */
export function useCurrency() {
  const context = useContext(CurrencyContext);
  if (context === undefined) {
    throw new Error("useCurrency must be used within a CurrencyProvider");
  }
  return context;
}
