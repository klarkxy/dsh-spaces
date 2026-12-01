/**
 * Converts an immutable avatar asset into the persisted data URL format.
 * The fetch reads the host environment's asset URL; a non-OK response, a
 * network failure or a read failure throws — there is no fallback or retry.
 */
import { staticAssetUrl } from "./static-asset-url";

export async function avatarDataUrl(file: string): Promise<string> {
  const response = await fetch(staticAssetUrl(file));
  if (!response.ok) throw new Error(`avatar asset ${file} answered ${response.status}`);
  const blob = await response.blob();
  return await new Promise<string>((resolvePromise, rejectPromise) => {
    const reader = new FileReader();
    reader.onerror = () => rejectPromise(reader.error ?? new Error("avatar asset read failed"));
    reader.onload = () => resolvePromise(String(reader.result));
    reader.readAsDataURL(blob);
  });
}
