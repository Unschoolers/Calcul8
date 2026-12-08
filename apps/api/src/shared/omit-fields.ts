/** Shallow projection that excludes explicit fields without mutating the source. */
export function omitFields<T extends object, K extends keyof T>(source: T, keys: readonly K[]): T extends unknown ? Omit<T, K> : never;
export function omitFields<T extends object, K extends keyof T>(source: T, keys: readonly K[]): Omit<T, K> {
  const result = { ...source };
  for (const key of keys) Reflect.deleteProperty(result, key);
  return result;
}
