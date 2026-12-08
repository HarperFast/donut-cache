import { createHash } from 'node:crypto';

export const shortHash = (text: string): string => createHash('sha1').update(text).digest('base64url').slice(0, 20);
