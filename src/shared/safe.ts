// Property access for dictionaries keyed by data (instance names, setting
// paths, …) without bracket notation, so a key like "__proto__" can never
// reach the prototype chain.

export function own<T>(rec: Readonly<Record<string, T>> | null | undefined, key: string): T | undefined {
  if (!rec) return undefined;
  const d = Object.getOwnPropertyDescriptor(rec, key);
  return d ? (d.value as T) : undefined;
}

export function setOwn<T>(rec: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(rec, key, { value, enumerable: true, writable: true, configurable: true });
}

// Typed field access for objects whose keys come from a fixed field list.
export function field<T extends object, K extends keyof T>(obj: T, key: K): T[K] {
  return Reflect.get(obj, key) as T[K];
}
