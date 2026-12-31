import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';

export const token = () => randomBytes(32).toString('hex');
export const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export const equal = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
export const hexToken = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
