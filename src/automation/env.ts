export function getEnv(key: string): string | undefined {
  const netlifyGlobal = (
    globalThis as { Netlify?: { env?: { get(name: string): string | undefined } } }
  ).Netlify;
  const fromNetlify = netlifyGlobal?.env?.get(key);
  if (fromNetlify !== undefined && fromNetlify !== '') return fromNetlify;
  if (typeof process !== 'undefined' && process.env) {
    const value = process.env[key];
    if (value !== undefined && value !== '') return value;
  }
  return undefined;
}
