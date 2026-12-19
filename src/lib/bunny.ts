import "server-only";
import crypto from "node:crypto";
import type { _Object } from "@aws-sdk/client-s3";
import { HttpError } from "./api";
import { config, type BunnyZoneConfig } from "./config";
import { pool, type FileEntry, type FolderEntry } from "./s3";

const FOLDER_MARKER = ".brimfall-folder";

interface BunnyRawItem {
  Guid?: string;
  StorageZoneName?: string;
  Path?: string;
  ObjectName: string;
  Length?: number;
  LastChanged?: string;
  IsDirectory?: boolean;
  Checksum?: string;
}

export function bunnyMode(): boolean {
  return Object.keys(config.bunnyZones).length > 0;
}

export function getBunnyZone(bucket: string): BunnyZoneConfig {
  const z = config.bunnyZones[bucket];
  if (!z) throw new HttpError(400, "errors.invalidBucketName");
  return z;
}

function assertSafeKey(key: string): void {
  if (!key || key.startsWith("/")) throw new HttpError(400, "Invalid object key");
  const parts = key.split("/");
  if (parts.some((p) => p === "." || p === "..")) throw new HttpError(400, "Invalid object key");
}

function encodePath(key: string): string {
  return key
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

export function bunnyStorageUrl(zone: BunnyZoneConfig, key: string): string {
  if (key !== "") assertSafeKey(key);
  const encoded = key ? encodePath(key) : "";
  return `${zone.endpoint}/${encodeURIComponent(zone.name)}/${encoded}`;
}

function parseBunnyDate(raw?: string): Date | null {
  if (!raw) return null;
  const iso = raw.endsWith("Z") || /[+-]\d\d:\d\d$/.test(raw) ? raw : `${raw}Z`;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

// ── Signed stream URLs (browser <-> Brimfall <-> Bunny Storage) ─

function urlSigningKey(): Buffer {
  return crypto.createHash("sha256").update(`${config.sessionSecret ?? ""}\nbunny-object-v1`).digest();
}

export interface SignedBunnyParams {
  method: "GET" | "PUT";
  bucket: string;
  key: string;
  exp: number;
  download?: boolean;
  contentType?: string;
}

function signPayload(p: SignedBunnyParams): string {
  // JSON keeps field boundaries unambiguous even when a key contains newlines.
  const msg = JSON.stringify([p.method, p.bucket, p.key, p.exp, p.download ? 1 : 0, p.contentType ?? ""]);
  return crypto.createHmac("sha256", urlSigningKey()).update(msg).digest("base64url");
}

export function createSignedBunnyUrl(opts: {
  method: "GET" | "PUT";
  bucket: string;
  key: string;
  expiresIn: number;
  download?: boolean;
  contentType?: string;
}): string {
  getBunnyZone(opts.bucket);
  assertSafeKey(opts.key);
  const exp = Math.floor(Date.now() / 1000) + Math.max(1, Math.floor(opts.expiresIn));
  const sig = signPayload({
    method: opts.method,
    bucket: opts.bucket,
    key: opts.key,
    exp,
    download: opts.download,
    contentType: opts.contentType,
  });
  const q = new URLSearchParams({
    bucket: opts.bucket,
    key: opts.key,
    exp: String(exp),
    sig,
  });
  if (opts.download) q.set("dl", "1");
  if (opts.contentType) q.set("ct", opts.contentType);
  return `/api/bunny/object?${q.toString()}`;
}

export function verifySignedBunnyUrl(p: SignedBunnyParams, sig: string): boolean {
  if (!sig || !config.sessionSecret) return false;
  if (!Number.isInteger(p.exp) || Math.floor(Date.now() / 1000) > p.exp) return false;
  if (!config.bunnyZones[p.bucket]) return false;
  try {
    assertSafeKey(p.key);
  } catch {
    return false;
  }
  const expected = Buffer.from(signPayload(p));
  const actual = Buffer.from(sig);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

// ── Bunny Edge Storage HTTP calls ───────────────────────────────

async function bunnyFetch(zone: BunnyZoneConfig, key: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("AccessKey", zone.password);
  return fetch(bunnyStorageUrl(zone, key), {
    ...init,
    headers,
    cache: "no-store",
  });
}

async function listRawDirectory(zone: BunnyZoneConfig, dirPrefix: string): Promise<BunnyRawItem[]> {
  const normalized = dirPrefix ? (dirPrefix.endsWith("/") ? dirPrefix : `${dirPrefix}/`) : "";
  const res = await bunnyFetch(zone, normalized, {
    method: "GET",
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(30_000),
  });
  if (res.status === 404) return [];
  if (!res.ok) {
    throw new Error(`Bunny Storage ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
  }
  const data = (await res.json()) as unknown;
  return Array.isArray(data) ? (data as BunnyRawItem[]) : [];
}

export function listBunnyBuckets(): string[] {
  return Object.keys(config.bunnyZones).sort();
}

export async function listBunnyFolder(bucket: string, prefix: string) {
  const zone = getBunnyZone(bucket);
  const dir = prefix ? (prefix.endsWith("/") ? prefix : `${prefix}/`) : "";
  const items = await listRawDirectory(zone, dir);
  const folders: FolderEntry[] = [];
  const files: FileEntry[] = [];
  for (const item of items) {
    if (!item.ObjectName) continue;
    if (item.IsDirectory) {
      folders.push({ key: `${dir}${item.ObjectName}/`, name: item.ObjectName });
      continue;
    }
    if (item.ObjectName === FOLDER_MARKER && (item.Length ?? 0) === 0) continue;
    const d = parseBunnyDate(item.LastChanged);
    files.push({
      key: `${dir}${item.ObjectName}`,
      name: item.ObjectName,
      size: item.Length ?? 0,
      lastModified: d ? d.toISOString() : null,
      etag: item.Checksum ? item.Checksum.toLowerCase() : item.Guid ?? null,
    });
  }
  folders.sort((a, b) => a.name.localeCompare(b.name));
  files.sort((a, b) => a.name.localeCompare(b.name));
  return { folders, files, nextToken: null };
}

export async function* iterateBunnyObjects(
  bucket: string,
  prefix: string,
  opts: { markers?: boolean } = {},
): AsyncGenerator<_Object> {
  const zone = getBunnyZone(bucket);
  let startDir = "";
  if (prefix) {
    const idx = prefix.lastIndexOf("/");
    startDir = idx === -1 ? "" : prefix.slice(0, idx + 1);
  }
  const queue: string[] = [startDir];
  while (queue.length > 0) {
    const dir = queue.shift()!;
    const items = await listRawDirectory(zone, dir);
    for (const item of items) {
      if (!item.ObjectName) continue;
      if (item.IsDirectory) {
        const sub = `${dir}${item.ObjectName}/`;
        if (sub.startsWith(prefix) || prefix.startsWith(sub)) queue.push(sub);
        continue;
      }
      if (!opts.markers && item.ObjectName === FOLDER_MARKER && (item.Length ?? 0) === 0) continue;
      const fullKey = `${dir}${item.ObjectName}`;
      if (!fullKey.startsWith(prefix)) continue;
      yield {
        Key: fullKey,
        Size: item.Length ?? 0,
        LastModified: parseBunnyDate(item.LastChanged) ?? undefined,
        ETag: item.Checksum ? item.Checksum.toLowerCase() : item.Guid,
      };
    }
  }
}

export async function createBunnyFolder(bucket: string, key: string): Promise<void> {
  const zone = getBunnyZone(bucket);
  const dir = key.endsWith("/") ? key : `${key}/`;
  assertSafeKey(dir);
  const res = await bunnyFetch(zone, `${dir}${FOLDER_MARKER}`, {
    method: "PUT",
    headers: { "Content-Type": "application/octet-stream" },
    body: "",
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Bunny Storage ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
}

export async function deleteBunnyKeys(bucket: string, keys: string[]) {
  const zone = getBunnyZone(bucket);
  const errors: string[] = [];
  let deleted = 0;
  await pool(keys, 8, async (key) => {
    try {
      assertSafeKey(key);
      const res = await bunnyFetch(zone, key, { method: "DELETE", signal: AbortSignal.timeout(60_000) });
      if (res.ok || res.status === 404) deleted++;
      else errors.push(`${key}: HTTP ${res.status}`);
    } catch (e) {
      errors.push(`${key}: ${(e as Error).message}`);
    }
  });
  return { deleted, errors };
}

export async function headBunnyObject(bucket: string, key: string) {
  const zone = getBunnyZone(bucket);
  assertSafeKey(key);
  // Try a 0-byte Range or directory lookup + metadata headers so we never download the file body.
  const idx = key.lastIndexOf("/");
  const dir = idx === -1 ? "" : key.slice(0, idx + 1);
  const fileName = idx === -1 ? key : key.slice(idx + 1);
  const [items, probe] = await Promise.all([
    listRawDirectory(zone, dir),
    bunnyFetch(zone, key, {
      method: "GET",
      headers: { Range: "bytes=0-0" },
      signal: AbortSignal.timeout(15_000),
    }).catch(() => null),
  ]);
  if (probe?.body) probe.body.cancel().catch(() => {});
  const item = items.find((i) => !i.IsDirectory && i.ObjectName === fileName);
  if (!item && (!probe || probe.status === 404)) {
    const err = new Error("Not found") as Error & { $metadata?: { httpStatusCode: number } };
    err.$metadata = { httpStatusCode: 404 };
    throw err;
  }
  const cr = probe?.headers.get("content-range");
  const totalFromRange = cr?.includes("/") ? Number(cr.split("/")[1]) : NaN;
  const size = item?.Length ?? (Number.isFinite(totalFromRange) ? totalFromRange : Number(probe?.headers.get("content-length") ?? 0));
  const modified = parseBunnyDate(item?.LastChanged) ?? (probe?.headers.get("last-modified") ? new Date(probe.headers.get("last-modified")!) : null);
  return {
    key,
    size,
    contentType: probe?.headers.get("content-type") ?? null,
    lastModified: modified && !Number.isNaN(modified.getTime()) ? modified.toISOString() : null,
    etag: item?.Checksum ? item.Checksum.toLowerCase() : probe?.headers.get("etag")?.replace(/"/g, "") ?? item?.Guid ?? null,
    versionId: null as string | null,
    cacheControl: probe?.headers.get("cache-control") ?? null,
    metadata: {} as Record<string, string>,
  };
}

export async function readBunnyText(bucket: string, key: string, maxBytes: number) {
  const zone = getBunnyZone(bucket);
  assertSafeKey(key);
  const res = await bunnyFetch(zone, key, {
    method: "GET",
    headers: { Range: `bytes=0-${maxBytes - 1}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 416) return { text: "", truncated: false };
  if (!res.ok || !res.body) throw new Error(`Bunny Storage ${res.status}`);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size < maxBytes) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
  }
  reader.cancel().catch(() => {});
  const bytes = new Uint8Array(size);
  let off = 0;
  for (const c of chunks) {
    bytes.set(c, off);
    off += c.length;
  }
  const cr = res.headers.get("content-range");
  const total = Number(cr?.split("/")[1] ?? res.headers.get("content-length") ?? size);
  return {
    text: new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, maxBytes)),
    truncated: total > maxBytes || size > maxBytes,
  };
}

export async function copyBunnyObject(bucket: string, from: string, to: string): Promise<void> {
  const zone = getBunnyZone(bucket);
  assertSafeKey(from);
  assertSafeKey(to);
  const src = await bunnyFetch(zone, from, { method: "GET" });
  if (!src.ok || !src.body) {
    throw new Error(`Bunny Storage GET ${src.status}`);
  }
  const ct = src.headers.get("content-type") || "application/octet-stream";
  const put = await fetch(bunnyStorageUrl(zone, to), {
    method: "PUT",
    headers: {
      AccessKey: zone.password,
      "Content-Type": ct,
    },
    body: src.body,
    // @ts-expect-error Node fetch streaming request body
    duplex: "half",
    cache: "no-store",
  });
  if (!put.ok) {
    throw new Error(`Bunny Storage PUT ${put.status}: ${(await put.text().catch(() => "")).slice(0, 200)}`);
  }
}

export async function moveBunnyKeys(
  bucket: string,
  items: { from: string; to: string }[],
  keepSource: boolean,
  overwrite = false,
) {
  type Job = { item: string; from: string; to: string };
  const jobs = new Map<string, Job>();
  const errors: string[] = [];
  const moving = items.filter((i) => i.from !== i.to);
  const emptyFolders: { from: string; to: string }[] = [];

  for (const { from, to } of moving) {
    const isFolder = from.endsWith("/");
    if (isFolder && to.startsWith(from)) throw new Error("errors.folderIntoItself");
    if (isFolder) {
      let count = 0;
      // Folder markers are copied too, so empty subfolders survive the move.
      for await (const o of iterateBunnyObjects(bucket, from, { markers: true })) {
        count++;
        jobs.set(o.Key!, { item: from, from: o.Key!, to: to + o.Key!.slice(from.length) });
      }
      if (count === 0) emptyFolders.push({ from, to });
    } else {
      jobs.set(from, { item: from, from, to });
    }
  }

  if (!overwrite && jobs.size > 0) {
    const existing = new Set<string>();
    for (const { to } of moving) {
      if (to.endsWith("/")) {
        for await (const o of iterateBunnyObjects(bucket, to)) existing.add(o.Key!);
      } else {
        try {
          await headBunnyObject(bucket, to);
          existing.add(to);
        } catch (e) {
          if ((e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode !== 404) throw e;
        }
      }
    }
    const conflicts = [...jobs.values()].map((j) => j.to).filter((k) => !k.endsWith("/") && existing.has(k));
    if (conflicts.length) {
      return { copied: 0, errors, conflicts: conflicts.slice(0, 100), conflictCount: conflicts.length };
    }
  }

  for (const { from, to } of emptyFolders) {
    try {
      await createBunnyFolder(bucket, to);
      if (!keepSource) errors.push(...(await deleteBunnyKeys(bucket, [from])).errors);
    } catch (e) {
      errors.push(`${from}: ${(e as Error).message}`);
    }
  }

  const done = new Set<string>();
  const failedItems = new Set<string>();
  await pool([...jobs.values()], 6, async (j) => {
    try {
      await copyBunnyObject(bucket, j.from, j.to);
      done.add(j.from);
    } catch (e) {
      failedItems.add(j.item);
      errors.push(`${j.from}: ${(e as Error).message}`);
    }
  });

  if (!keepSource && done.size > 0) {
    const toDelete: string[] = [];
    // Delete only the files that were copied: a recursive folder DELETE would also
    // remove files uploaded into the source while the move ran.
    for (const j of jobs.values()) if (done.has(j.from)) toDelete.push(j.from);
    const del = await deleteBunnyKeys(bucket, toDelete);
    errors.push(...del.errors);
    for (const { from } of moving) {
      if (!from.endsWith("/") || failedItems.has(from)) continue;
      // Bunny's folder DELETE is recursive, so it only runs once nothing is left
      // (a file uploaded between this listing and the DELETE is the remaining gap).
      let left = false;
      for await (const _ of iterateBunnyObjects(bucket, from, { markers: true })) {
        left = true;
        break;
      }
      if (!left) {
        const dir = await deleteBunnyKeys(bucket, [from]);
        errors.push(...dir.errors);
      }
    }
  }

  const copied = [...done].filter((k) => !k.endsWith(`/${FOLDER_MARKER}`) && k !== FOLDER_MARKER).length;
  return { copied, errors, conflicts: [] as string[], conflictCount: 0 };
}
