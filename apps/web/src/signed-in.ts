import { createContext, useContext } from "react";

/** The signed-in person's GitHub login (null when GitHub has not told us). App provides it around every page. */
export const SignedInLogin = createContext<string | null>(null);

/** The signed-in person's GitHub login, or null. */
export function useSignedInLogin(): string | null {
  return useContext(SignedInLogin);
}
