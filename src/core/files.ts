import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function safeId(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && value !== "." && value !== ".." &&
    !/[\\/\x00-\x1f:]/.test(value) && !Object.hasOwn(Object.prototype, value) && value !== "prototype";
}

/** Resolve trusted ancestors only. The storage directory itself must stay visible to lstat. */
export function storageRoot(dir: string): string {
  const absolute = path.resolve(dir);
  let parent = path.dirname(absolute);
  while (true) {
    try {
      return path.join(fs.realpathSync.native(parent), path.relative(parent, absolute));
    } catch (error) {
      // A first run may have multiple missing directories under a linked home.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === path.dirname(parent)) throw error;
      parent = path.dirname(parent);
    }
  }
}

function inside(root: string, file: string): boolean {
  const rel = path.relative(root, file);
  return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

/** Match either spelling of a trusted parent, never realpath a descendant of the storage root. */
function storagePath(root: string, file: string): { base: string; relative: string } {
  if (file.split(path.sep).includes("..")) throw new Error("Unexpected parent path in storage");
  if (inside(root, file)) return { base: path.resolve(root), relative: path.relative(root, file) };
  const base = storageRoot(root);
  const full = path.resolve(file);
  let prefix = path.parse(full).root;
  for (const part of path.relative(prefix, full).split(path.sep)) {
    prefix = path.join(prefix, part);
    if (part === path.basename(base) && storageRoot(prefix) === base) {
      return { base, relative: path.relative(prefix, full) };
    }
  }
  throw new Error("Path outside storage directory");
}

export function checkPath(root: string, file: string): void {
  const { base, relative } = storagePath(root, file);
  let current = base;
  for (const part of ["", ...relative.split(path.sep)]) {
    current = path.join(current, part);
    const st = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!st) break;
    if (st.isSymbolicLink()) throw new Error("Unexpected symbolic link in storage path");
  }
}

export function regularFile(file: unknown, root?: string): file is string {
  if (typeof file !== "string" || !file) return false;
  try {
    if (root !== undefined) checkPath(root, file);
    return fs.lstatSync(file).isFile();
  } catch { return false; }
}

/** Unscoped writes trust only the system temp and home prefixes, including macOS aliases. */
function systemPath(file: string): string {
  if (file.split(path.sep).includes("..")) throw new Error("Unexpected parent path in storage");
  const prefixes = [os.homedir(), os.tmpdir(), "/tmp", "/var"]
    .map((prefix) => path.resolve(prefix))
    .sort((a, b) => b.length - a.length);
  for (const prefix of prefixes) {
    if (inside(prefix, file) && fs.existsSync(prefix)) {
      return path.join(fs.realpathSync.native(prefix), path.relative(prefix, file));
    }
  }
  return path.resolve(file);
}

export function checkWritePath(file: string): void {
  const full = systemPath(file);
  checkPath(path.parse(full).root, full);
}

export function privateDir(dir: string, root?: string): void {
  const scoped = root === undefined ? undefined : storagePath(root, dir);
  const full = scoped ? path.join(storageRoot(scoped.base), scoped.relative) : systemPath(dir);
  let current = path.parse(full).root;
  for (const part of path.relative(current, full).split(path.sep)) {
    current = path.join(current, part);
    let st = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!st) {
      try { fs.mkdirSync(current, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      st = fs.lstatSync(current);
    }
    if (st.isSymbolicLink()) throw new Error("Unexpected symbolic link in storage path");
    if (!st.isDirectory()) throw new Error("Expected directory in storage path");
  }
}

export function writeFileAtomic(file: string, data: string): void {
  const dir = path.dirname(file);
  privateDir(dir);
  const tmp = path.join(dir, `.amux-${randomUUID()}.tmp`);
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    try { fs.writeFileSync(fd, data); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

export function writeJson(file: string, data: unknown): void {
  writeFileAtomic(file, JSON.stringify(data, null, 2) + "\n");
}

export function openAppend(file: string): number {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (st && !st.isFile()) throw new Error("Expected regular file");
  const { O_APPEND, O_CREAT, O_WRONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(file, O_APPEND | O_CREAT | O_WRONLY | O_NOFOLLOW | O_NONBLOCK, 0o600);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error("Expected regular file");
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

export function appendText(file: string, text: string): void {
  const fd = openAppend(file);
  try { fs.writeFileSync(fd, text); } finally { fs.closeSync(fd); }
}
