import { statSync } from "node:fs";

/**
 * Exact stat fingerprint using BigInt so 64-bit NTFS ino values and
 * nanosecond mtime/ctime never suffer IEEE-754 precision truncation.
 */
export function statFingerprint(path: string): string | null {
  try {
    const st = statSync(path, { bigint: true });
    return `${st.mtimeNs}:${st.ctimeNs}:${st.size}:${st.ino}`;
  } catch {
    return null;
  }
}
