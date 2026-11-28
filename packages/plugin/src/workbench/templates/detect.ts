/**
 * The kind of a file that the space template import accepts.
 * Only share archives (`.dshspace`) are accepted; anything else is unknown.
 */

/** What a dropped file turned out to be. */
export type TemplateFileKind = "share-archive" | "unknown";

const SHARE_SUFFIX = ".dshspace";
const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];

function isZip(bytes: Uint8Array): boolean {
  if (bytes.length < ZIP_MAGIC.length) return false;
  return ZIP_MAGIC.every((byte, index) => bytes[index] === byte);
}

export function detectTemplateFile(fileName: string, bytes: Uint8Array): TemplateFileKind {
  if (isZip(bytes)) return "share-archive";
  if (fileName.toLowerCase().endsWith(SHARE_SUFFIX)) return "share-archive";
  return "unknown";
}

/** A readable size for the file the user picked. */
export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
