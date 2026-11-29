import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { lstatSync } from "../../../shared/node/filesystem";
import { atomicWrite } from "../atomic";
import { spaceDataRoot } from "../profile/space-data-root";

export const MODEL_SYNC_PROVENANCE_FILE = "model-sync-provenance.json";
const REF_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RECORD_KEY_RE = /^[a-z0-9][a-z0-9-]{0,199}\/[a-z0-9][a-z0-9-]{0,199}$/;
const MAX_LEDGER_BYTES = 512 * 1024;
const MAX_LEDGER_ENTRIES = 256;
const DIGEST_RE = /^[a-f0-9]{64}$/;
const DEFAULT_KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,199}$/;

/** Per-entry random salt prevents an offline dictionary over synced values. */
export function newModelSyncEntry(value: unknown): ModelSyncProvenanceEntry {
  const salt = randomBytes(32).toString("hex");
  return { digest: modelSyncEntryDigest(value, salt), salt };
}

function modelSyncEntryDigest(value: unknown, salt: string): string {
  if (!DIGEST_RE.test(salt)) invalid();
  return createHmac("sha256", salt).update(stableJson(value), "utf8").digest("hex");
}

export function modelSyncEntryMatches(entry: ModelSyncProvenanceEntry, value: unknown): boolean {
  const expected = Buffer.from(entry.digest, "hex");
  const actual = Buffer.from(modelSyncEntryDigest(value, entry.salt), "hex");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export interface ModelSyncProvenanceEntry {
  /** Salted digest of the exact value written by the preceding sync. */
  digest: string;
  /** Local random comparison salt; never a public field. */
  salt: string;
}

export interface ModelSyncProvenance {
  schemaVersion: 1;
  spaceId: string;
  mainProfile: string;
  routes: Record<string, ModelSyncProvenanceEntry>;
  deepseek: Record<string, ModelSyncProvenanceEntry>;
  defaultModel?: ModelSyncProvenanceEntry;
  refs: Record<string, ModelSyncProvenanceEntry>;
  records: Record<string, ModelSyncProvenanceEntry>;
}

function stableJson(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const row = value as Record<string, unknown>;
  return `{${Object.keys(row).sort().map(key => `${JSON.stringify(key)}:${stableJson(row[key])}`).join(",")}}`;
}

export function modelSyncProvenancePath(home: string, spaceId: string): string {
  return join(spaceDataRoot(home, spaceId), MODEL_SYNC_PROVENANCE_FILE);
}

function invalid(): never {
  throw new Error("The model sync provenance schema is invalid. Original bytes were left unchanged.");
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}

function exactKeys(row: Record<string, unknown>, allowed: readonly string[], required: readonly string[]): void {
  const keys = Object.keys(row);
  if (keys.some(key => !allowed.includes(key)) || required.some(key => !Object.hasOwn(row, key))) invalid();
}

function entry(value: unknown): ModelSyncProvenanceEntry {
  const row = record(value);
  exactKeys(row, ["digest", "salt"], ["digest", "salt"]);
  if (typeof row.digest !== "string" || !DIGEST_RE.test(row.digest)) invalid();
  if (typeof row.salt !== "string" || !DIGEST_RE.test(row.salt)) invalid();
  return value as ModelSyncProvenanceEntry;
}

function entries(value: unknown): Record<string, ModelSyncProvenanceEntry> {
  const row = record(value);
  const keys = Object.keys(row);
  if (keys.length > MAX_LEDGER_ENTRIES || keys.some(key => !key || key.length > 200 || key === "__proto__" || key === "prototype" || key === "constructor")) invalid();
  for (const key of keys) entry(row[key]);
  return value as Record<string, ModelSyncProvenanceEntry>;
}

export function validateModelSyncProvenance(value: unknown, spaceId: string): ModelSyncProvenance {
  const row = record(value);
  exactKeys(row, ["schemaVersion", "spaceId", "mainProfile", "routes", "deepseek", "defaultModel", "refs", "records"],
    ["schemaVersion", "spaceId", "mainProfile", "routes", "deepseek", "refs", "records"]);
  if (row.schemaVersion !== 1 || row.spaceId !== spaceId || typeof row.mainProfile !== "string" || !row.mainProfile || row.mainProfile.length > 200) invalid();
  entries(row.routes);
  const deepseek = entries(row.deepseek);
  if (Object.keys(deepseek).some(key => !DEFAULT_KEY_RE.test(key))) invalid();
  if (row.defaultModel !== undefined) entry(row.defaultModel);
  const refs = entries(row.refs);
  if (Object.keys(refs).some(key => !REF_RE.test(key))) invalid();
  const records = entries(row.records);
  if (Object.keys(records).some(key => !RECORD_KEY_RE.test(key))) invalid();
  return value as ModelSyncProvenance;
}

/** Missing means no prior synchronized ownership is known; damage is a loud failure. */
export function readModelSyncProvenance(home: string, spaceId: string): ModelSyncProvenance | undefined {
  const path = modelSyncProvenancePath(home, spaceId);
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error("The model sync provenance is not a regular file. Original bytes were left unchanged.");
  }
  if (stat.size > MAX_LEDGER_BYTES) {
    throw new Error("The model sync provenance is too large. Original bytes were left unchanged.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error("The model sync provenance JSON is invalid. Original bytes were left unchanged.");
  }
  return validateModelSyncProvenance(parsed, spaceId);
}

/** One atomic same-volume publication; existing files are never rewritten after a failure. */
export function writeModelSyncProvenance(home: string, spaceId: string, value: ModelSyncProvenance): void {
  validateModelSyncProvenance(value, spaceId);
  const root = spaceDataRoot(home, spaceId);
  let stat;
  try {
    stat = lstatSync(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // New targets may not have needed a credentials file yet. Create the
    // normal private data root once; existing aliases/damage are never fixed.
    mkdirSync(root, { recursive: true, mode: 0o700 });
    stat = lstatSync(root);
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error("The model sync provenance directory is not a real directory.");
  }
  const path = join(root, MODEL_SYNC_PROVENANCE_FILE);
  try {
    const current = lstatSync(path);
    if (!current.isFile() || current.isSymbolicLink()) {
      throw new Error("The model sync provenance destination is not a regular file.");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const body = `${JSON.stringify(value, null, 2)}\n`;
  if (Buffer.byteLength(body, "utf8") > MAX_LEDGER_BYTES) throw new Error("The model sync provenance is too large.");
  if (dirname(path) !== root) throw new Error("The model sync provenance path escaped the space data root.");
  atomicWrite(path, body);
}
