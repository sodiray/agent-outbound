import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';

export const assertSealedFiles = (files: Record<string,string>, binding: string) => {
  for (const [path,sha] of Object.entries(files)) {
    if (!isAbsolute(path)) throw new Error(`${binding} seal path is not absolute: ${path}`);
    const bytes = (() => {
      try { return readFileSync(path); }
      catch (error) { throw new Error(`${binding} sealed file is unreadable: ${path}`,{cause:error}); }
    })();
    if (createHash('sha256').update(bytes).digest('hex') !== sha) {
      throw new Error(`${binding} source or registry digest changed: ${path}`);
    }
  }
};
