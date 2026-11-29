import { CONTRACTS, type ContractName } from '@resolve/shared';

/** Fills `:param` segments of a contract path. Every endpoint URL comes from the shared contracts. */
export function endpoint(name: ContractName, params: Record<string, string> = {}): string {
  return CONTRACTS[name].path.replace(/:([A-Za-z]+)/g, (_m, key: string) => {
    const value = params[key];
    if (value === undefined) throw new Error(`Missing path parameter ${key} for ${name}`);
    return encodeURIComponent(value);
  });
}
