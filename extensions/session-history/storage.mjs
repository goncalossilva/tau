import { closeSync, constants, lstatSync, mkdirSync, openSync, readlinkSync } from "node:fs";
import path from "node:path";

const uid = process.getuid();
const sidecars = ["-wal", "-shm", "-journal"];
const databaseFileError =
  "History database and sidecars must be private regular files (mode 0600, no links)";

/** Validate the database pathname before SQLite can follow or recover a sidecar. */
export function assertPrivateStorage(file, create = false) {
  file = path.resolve(file);
  const parent = trustedDirectory(path.dirname(file), create);
  if (!parent) throw new Error("History database directory does not exist: " + path.dirname(file));
  if (lstatSync(parent).mode & 0o022)
    throw new Error("History database requires a directory not writable by other users");
  const resolved = path.join(parent, path.basename(file));
  if (!checkArchiveFiles(resolved) && create) {
    // Never open and close a second descriptor for an existing database: POSIX closes
    // release all this process's SQLite locks on that inode, not just this descriptor's.
    let fd;
    try {
      fd = openSync(resolved, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      // A peer that won the create race might have also created sidecars. Revalidate it.
      if (!checkArchiveFiles(resolved)) throw error;
    }
    if (fd !== undefined) closeSync(fd);
  }
  return resolved;
}

/** Return a safe pathname for reading or publishing a route marker. */
export function assertPrivateRoute(file) {
  const directory = resolvePrivateRouteDirectory(path.dirname(file));
  const resolved = path.join(directory, path.basename(file));
  // Immutable markers use link(temp, marker), then unlink(temp). Both names are
  // inside the private directory, and another Pi may read the marker in between.
  privateFile(resolved, 2, "History route must be a private regular file (mode 0600)");
  return resolved;
}

function resolvePrivateRouteDirectory(directory) {
  directory = path.resolve(directory);
  const parent = trustedDirectory(path.dirname(directory), true);
  const resolved = path.join(parent, path.basename(directory));
  const stat = directoryEntry(resolved, true);
  if (!stat.isDirectory() || stat.uid !== uid || stat.mode & 0o077)
    throw new Error(
      "History routes require a private directory (mode 0700, no symlink): " + resolved,
    );
  return resolved;
}

function checkArchiveFiles(file) {
  let hasSidecar = false;
  for (const suffix of sidecars)
    if (privateFile(file + suffix, 1, databaseFileError)) hasSidecar = true;
  const database = privateFile(file, 1, databaseFileError);
  if (hasSidecar && !database?.size)
    throw new Error("History database has orphan sidecars (database is missing or empty): " + file);
  return database;
}

function privateFile(file, maxLinks, message) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (
    stat &&
    (!stat.isFile() ||
      stat.uid !== uid ||
      stat.nlink < 1 ||
      stat.nlink > maxLinks ||
      stat.mode & 0o077)
  )
    throw new Error(message + ": " + file);
  return stat;
}

/** Every ancestor must be controlled by the user or root. A sticky directory is
 * fine above a privately owned entry, but not as the database's parent. This
 * checks POSIX ownership/mode; Node does not expose extended ACLs. */
function trustedDirectory(dir, create) {
  let parent = "/";
  let links = 0;
  const parts = dir.split("/").filter(Boolean);
  while (parts.length) {
    const part = parts.shift();
    if (part === ".") continue;
    if (part === "..") {
      parent = path.dirname(parent);
      continue;
    }
    const next = path.join(parent, part);
    const stat = directoryEntry(next, create);
    if (!stat) return undefined;
    if (stat.uid !== uid && stat.uid !== 0)
      throw new Error("Untrusted history storage directory: " + next);
    if (stat.isSymbolicLink()) {
      if (++links > 40) throw new Error("Too many links in history storage path");
      const target = readlinkSync(next);
      if (path.isAbsolute(target)) parent = "/";
      parts.unshift(...target.split("/").filter(Boolean));
    } else {
      if (!stat.isDirectory() || (stat.mode & 0o022 && !(stat.mode & 0o1000))) {
        throw new Error("Other users can replace files in history storage directory: " + next);
      }
      parent = next;
    }
  }
  return parent;
}

function directoryEntry(directory, create) {
  let stat = lstatSync(directory, { throwIfNoEntry: false });
  if (!stat && create) {
    try {
      mkdirSync(directory, { mode: 0o700 });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    stat = lstatSync(directory);
  }
  return stat;
}
