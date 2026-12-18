import "./env.js";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const config = {
  allowAll: envBool("LOCAL_DRIVE_ALLOW_ALL", false),
  allowWrite: envBool("LOCAL_DRIVE_ALLOW_WRITE", true),
  allowDelete: envBool("LOCAL_DRIVE_ALLOW_DELETE", false),
  maxBytes: parsePositiveInt(process.env.LOCAL_DRIVE_MAX_BYTES, 1024 * 1024),
  searchLimit: parsePositiveInt(process.env.LOCAL_DRIVE_SEARCH_LIMIT, 200)
};

export async function listRoots() {
  return {
    platform: process.platform,
    allowAll: config.allowAll,
    writeEnabled: config.allowWrite,
    deleteEnabled: config.allowDelete,
    maxReadBytes: config.maxBytes,
    detectedDrives: await detectMountedRoots(),
    allowedRoots: await getAllowedRoots()
  };
}

export async function statPath(args) {
  const target = await resolveAllowedPath(args.path, { mustExist: true });
  const stat = await fsp.lstat(target.absolute);
  const result = entryFromStat(target.absolute, stat);
  if (args.hash && stat.isFile()) result.sha256 = await hashFile(target.absolute, "sha256");
  return result;
}

export async function listDirectory(args) {
  const target = await resolveAllowedPath(args.path, { mustExist: true });
  const stat = await fsp.lstat(target.absolute);
  if (!stat.isDirectory()) throw new Error("Path is not a directory.");

  const entries = [];
  const limit = clampInt(args.limit, 200, 1, 5000);
  const maxDepth = args.recursive ? clampInt(args.maxDepth, 1, 0, 20) : 0;
  const matcher = args.pattern ? wildcardToRegExp(args.pattern, false) : null;

  await walkDirectory(target.absolute, {
    maxDepth,
    includeHidden: Boolean(args.includeHidden),
    shouldStop: () => entries.length >= limit,
    onEntry: async (absolute, dirent) => {
      if (matcher && !matcher.test(dirent.name)) return;
      const itemStat = await safeLstat(absolute);
      entries.push(entryFromStat(absolute, itemStat, dirent));
    }
  });

  return {
    path: target.absolute,
    count: entries.length,
    truncated: entries.length >= limit,
    entries
  };
}

export async function readFile(args) {
  const target = await resolveAllowedPath(args.path, { mustExist: true });
  const stat = await fsp.lstat(target.absolute);
  if (!stat.isFile()) throw new Error("Path is not a file.");

  const encoding = args.encoding ?? "utf8";
  const offset = clampInt(args.offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const length = clampInt(args.length, config.maxBytes, 1, config.maxBytes);
  const buffer = Buffer.alloc(Math.min(length, Math.max(0, stat.size - offset)));
  const handle = await fsp.open(target.absolute, "r");

  try {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
    const slice = buffer.subarray(0, bytesRead);
    return {
      path: target.absolute,
      encoding,
      offset,
      bytesRead,
      fileSize: stat.size,
      truncated: offset + bytesRead < stat.size,
      content: encoding === "base64" ? slice.toString("base64") : slice.toString("utf8")
    };
  } finally {
    await handle.close();
  }
}

export async function readManyFiles(args) {
  const files = [];
  for (const filePath of args.paths) {
    files.push(await readFile({
      path: filePath,
      encoding: args.encoding ?? "utf8",
      length: args.length ?? config.maxBytes,
      offset: 0
    }));
  }
  return { count: files.length, files };
}

export async function writeFile(args) {
  assertWriteEnabled();
  const target = await resolveAllowedPath(args.path, { forWrite: true });
  if (args.createDirs) await fsp.mkdir(path.dirname(target.absolute), { recursive: true });
  if (!args.overwrite && await exists(target.absolute)) {
    throw new Error("File already exists. Set overwrite=true to replace it.");
  }
  const data = decodeContent(args.content, args.encoding ?? "utf8");
  await fsp.writeFile(target.absolute, data);
  const stat = await fsp.stat(target.absolute);
  return { path: target.absolute, bytesWritten: stat.size, overwritten: Boolean(args.overwrite) };
}

export async function appendFile(args) {
  assertWriteEnabled();
  const target = await resolveAllowedPath(args.path, { forWrite: true });
  if (args.createDirs) await fsp.mkdir(path.dirname(target.absolute), { recursive: true });
  const data = decodeContent(args.content, args.encoding ?? "utf8");
  await fsp.appendFile(target.absolute, data);
  const stat = await fsp.stat(target.absolute);
  return { path: target.absolute, size: stat.size };
}

export async function editFile(args) {
  assertWriteEnabled();
  if (args.find === "") throw new Error("find cannot be empty.");
  const target = await resolveAllowedPath(args.path, { mustExist: true, forWrite: true });
  const stat = await fsp.lstat(target.absolute);
  if (!stat.isFile()) throw new Error("Path is not a file.");
  const before = await fsp.readFile(target.absolute, "utf8");
  let after;
  let replacements;

  if ((args.occurrence ?? "all") === "first") {
    const index = before.indexOf(args.find);
    replacements = index === -1 ? 0 : 1;
    after = index === -1 ? before : before.slice(0, index) + args.replace + before.slice(index + args.find.length);
  } else {
    const parts = before.split(args.find);
    replacements = parts.length - 1;
    after = parts.join(args.replace);
  }

  if (args.expectedReplacements !== undefined && replacements !== args.expectedReplacements) {
    throw new Error(`Expected ${args.expectedReplacements} replacement(s), found ${replacements}.`);
  }
  if (replacements === 0) throw new Error("No matches found; file was not changed.");

  await fsp.writeFile(target.absolute, after, "utf8");
  return { path: target.absolute, replacements };
}

export async function createDirectory(args) {
  assertWriteEnabled();
  const target = await resolveAllowedPath(args.path, { forWrite: true });
  await fsp.mkdir(target.absolute, { recursive: args.recursive !== false });
  return { path: target.absolute, created: true };
}

export async function copyPath(args) {
  assertWriteEnabled();
  const source = await resolveAllowedPath(args.source, { mustExist: true });
  const destination = await resolveAllowedPath(args.destination, { forWrite: true });
  if (isSamePath(source, destination)) throw new Error("Source and destination refer to the same path.");
  const srcStat = await fsp.lstat(source.absolute);
  if (srcStat.isDirectory() && isSelfDescendant(source, destination)) {
    throw new Error("Cannot copy a directory into itself.");
  }
  if (!args.overwrite && await exists(destination.absolute)) {
    throw new Error("Destination already exists. Set overwrite=true to replace it.");
  }
  await fsp.mkdir(path.dirname(destination.absolute), { recursive: true });
  await fsp.cp(source.absolute, destination.absolute, {
    recursive: Boolean(args.recursive),
    force: Boolean(args.overwrite),
    errorOnExist: !args.overwrite
  });
  return { source: source.absolute, destination: destination.absolute };
}

export async function movePath(args) {
  assertWriteEnabled();
  const source = await resolveAllowedPath(args.source, { mustExist: true, forWrite: true });
  const destination = await resolveAllowedPath(args.destination, { forWrite: true });
  await assertNotProtectedRoot(source.absolute);
  if (isSamePath(source, destination)) throw new Error("Source and destination refer to the same path.");
  const srcStat = await fsp.lstat(source.absolute);
  if (srcStat.isDirectory() && isSelfDescendant(source, destination)) {
    throw new Error("Cannot move a directory into itself.");
  }

  if (await exists(destination.absolute)) {
    if (!args.overwrite) throw new Error("Destination already exists. Set overwrite=true to replace it.");
    if (!config.allowDelete) throw new Error("Overwriting during move requires LOCAL_DRIVE_ALLOW_DELETE=1.");
    await assertNotProtectedRoot(destination.absolute);
    await fsp.rm(destination.absolute, { recursive: true, force: true });
  }

  await fsp.mkdir(path.dirname(destination.absolute), { recursive: true });
  try {
    await fsp.rename(source.absolute, destination.absolute);
  } catch (error) {
    if (error?.code !== "EXDEV") throw error;
    await fsp.cp(source.absolute, destination.absolute, {
      recursive: srcStat.isDirectory(),
      force: false,
      errorOnExist: true,
      verbatimSymlinks: true
    });
    await fsp.rm(source.absolute, { recursive: srcStat.isDirectory(), force: false });
  }
  return { source: source.absolute, destination: destination.absolute };
}

export async function deletePath(args) {
  if (!config.allowDelete) throw new Error("Deletion is disabled. Set LOCAL_DRIVE_ALLOW_DELETE=1 to enable it.");
  if (args.confirm !== "DELETE") throw new Error("Deletion requires confirm=DELETE.");
  const target = await resolveAllowedPath(args.path, { mustExist: true, forWrite: true });
  await assertNotProtectedRoot(target.absolute);
  await fsp.rm(target.absolute, { recursive: Boolean(args.recursive), force: false });
  return { path: target.absolute, deleted: true };
}

export async function searchFiles(args) {
  const root = await resolveAllowedPath(args.root, { mustExist: true });
  const rootStat = await fsp.lstat(root.absolute);
  if (!rootStat.isDirectory()) throw new Error("root must be a directory.");

  const results = [];
  const limit = clampInt(args.limit, config.searchLimit, 1, 10000);
  const maxDepth = clampInt(args.maxDepth, 6, 0, 50);
  const caseSensitive = Boolean(args.caseSensitive);
  const nameNeedle = normalizeNeedle(args.nameContains, caseSensitive);
  const pathMatcher = args.pathPattern ? wildcardToRegExp(args.pathPattern, caseSensitive) : null;
  const extensions = normalizeExtensions(args.extensions);
  const contentMatcher = buildTextMatcher(args.contentContains, Boolean(args.regex), caseSensitive);

  await walkDirectory(root.absolute, {
    maxDepth,
    includeHidden: Boolean(args.includeHidden),
    shouldStop: () => results.length >= limit,
    onEntry: async (absolute, dirent) => {
      const comparableName = caseSensitive ? dirent.name : dirent.name.toLowerCase();
      if (nameNeedle && !comparableName.includes(nameNeedle)) return;
      if (pathMatcher && !pathMatcher.test(absolute)) return;

      if (extensions.size > 0) {
        if (!dirent.isFile()) return;
        const ext = path.extname(dirent.name).replace(/^\./, "").toLowerCase();
        if (!extensions.has(ext)) return;
      }

      let contentMatch;
      if (contentMatcher) {
        if (!dirent.isFile()) return;
        contentMatch = await fileContains(absolute, contentMatcher);
        if (!contentMatch.matched) return;
      }

      const itemStat = await safeLstat(absolute);
      results.push({
        ...entryFromStat(absolute, itemStat, dirent),
        ...(contentMatch ? { contentMatch } : {})
      });
    }
  });

  return {
    root: root.absolute,
    count: results.length,
    truncated: results.length >= limit,
    results
  };
}

export async function hashFileTool(args) {
  const target = await resolveAllowedPath(args.path, { mustExist: true });
  const stat = await fsp.lstat(target.absolute);
  if (!stat.isFile()) throw new Error("Path is not a file.");
  const algorithm = args.algorithm ?? "sha256";
  return {
    path: target.absolute,
    algorithm,
    hash: await hashFile(target.absolute, algorithm)
  };
}

async function walkDirectory(root, options) {
  const queue = [{ directory: root, depth: 0 }];
  while (queue.length > 0) {
    const { directory, depth } = queue.shift();
    let entries;
    try {
      entries = await fsp.readdir(directory, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const dirent of entries) {
      if (options.shouldStop?.()) return;
      if (!options.includeHidden && isHiddenName(dirent.name)) continue;
      const absolute = path.join(directory, dirent.name);
      await options.onEntry(absolute, dirent);
      if (dirent.isDirectory() && !dirent.isSymbolicLink() && depth < options.maxDepth) {
        queue.push({ directory: absolute, depth: depth + 1 });
      }
    }
  }
}

async function getAllowedRootEntries() {
  const rawRoots = config.allowAll ? await detectMountedRoots() : configuredRootInputs();
  const entries = [];
  for (const rawRoot of rawRoots) {
    const logical = path.resolve(normalizeInputPath(rawRoot));
    if (!await exists(logical)) continue;
    const real = path.resolve(await fsp.realpath(logical));
    entries.push({ logical, real });
  }
  return entries;
}

async function getAllowedRoots() {
  const entries = await getAllowedRootEntries();
  return [...new Set(entries.map((item) => item.real))];
}

function configuredRootInputs() {
  const configured = splitEnvList(process.env.LOCAL_DRIVE_ROOTS);
  if (configured.length > 0) return configured;
  throw new Error(
    "LOCAL_DRIVE_ROOTS is not set. Set it in .env to a semicolon-separated list of absolute paths this server is allowed to expose (for example: LOCAL_DRIVE_ROOTS=C:\\Users\\you\\Documents), or set LOCAL_DRIVE_ALLOW_ALL=1 to allow all detected drive roots."
  );
}

async function detectMountedRoots() {
  if (process.platform !== "win32") return [path.parse(os.homedir()).root || "/"];
  const letters = Array.from({ length: 26 }, (_, offset) => `${String.fromCharCode(65 + offset)}:\\`);
  const checks = await Promise.all(letters.map(async (root) => ((await exists(root)) ? root : null)));
  return checks.filter(Boolean);
}

async function resolveAllowedPath(input, options = {}) {
  const absolute = normalizeInputPath(input);
  const targetExists = await exists(absolute);
  if (options.mustExist && !targetExists) throw new Error(`Path does not exist: ${absolute}`);
  if (config.allowAll) return { absolute, real: targetExists ? await fsp.realpath(absolute) : absolute };

  const rootEntries = await getAllowedRootEntries();
  if (rootEntries.length === 0) throw new Error("No allowed roots are available. Check LOCAL_DRIVE_ROOTS.");

  if (targetExists) {
    const real = await fsp.realpath(absolute);
    if (rootEntries.some((entry) => isInsideAnyRootForm(absolute, entry) && isInsideRoot(real, entry.real))) {
      return { absolute, real };
    }
  } else {
    const parentReal = await nearestExistingParentRealpath(absolute);
    if (rootEntries.some((entry) => isInsideAnyRootForm(absolute, entry) && isInsideRoot(parentReal, entry.real))) {
      return { absolute, real: absolute };
    }
  }

  throw new Error(`Path is outside allowed roots: ${absolute}`);
}

function isInsideAnyRootForm(candidate, entry) {
  return isInsideRoot(candidate, entry.logical) || isInsideRoot(candidate, entry.real);
}

function isSamePath(a, b) {
  return (
    normalizeForCompare(a.absolute) === normalizeForCompare(b.absolute) ||
    normalizeForCompare(a.real) === normalizeForCompare(b.real)
  );
}

function isSelfDescendant(source, destination) {
  return isInsideRoot(destination.absolute, source.absolute) || isInsideRoot(destination.real, source.real);
}

function normalizeInputPath(input) {
  if (typeof input !== "string" || input.trim() === "") throw new Error("Path must be a non-empty string.");
  let expanded = input.trim();
  if (expanded === "~" || expanded.startsWith(`~${path.sep}`) || expanded.startsWith("~/") || expanded.startsWith("~\\")) {
    expanded = path.join(os.homedir(), expanded.slice(1));
  }
  expanded = expanded.replace(/%([^%]+)%/g, (match, name) => process.env[name] ?? match);
  if (!path.isAbsolute(expanded)) throw new Error("Path must be absolute or start with ~.");
  return path.resolve(expanded);
}

async function nearestExistingParentRealpath(target) {
  let current = path.dirname(target);
  while (current && current !== path.dirname(current)) {
    if (await exists(current)) return fsp.realpath(current);
    current = path.dirname(current);
  }
  if (await exists(current)) return fsp.realpath(current);
  throw new Error(`No existing parent directory for: ${target}`);
}

function isInsideRoot(candidate, root) {
  const candidateNorm = normalizeForCompare(candidate);
  const rootNorm = normalizeForCompare(root);
  if (candidateNorm === rootNorm) return true;
  const boundary = rootNorm.endsWith(path.sep) ? rootNorm : `${rootNorm}${path.sep}`;
  return candidateNorm.startsWith(boundary);
}

function normalizeForCompare(input) {
  const resolved = path.resolve(input);
  const parsed = path.parse(resolved);
  let value = resolved === parsed.root ? resolved : resolved.replace(/[\\/]+$/, "");
  if (process.platform === "win32") value = value.toLowerCase();
  return value;
}

async function assertNotProtectedRoot(target) {
  const normalized = normalizeForCompare(target);
  const real = (await exists(target)) ? normalizeForCompare(await fsp.realpath(target)) : normalized;
  const protectedRoots = new Set((await detectMountedRoots()).map(normalizeForCompare));
  for (const entry of await getAllowedRootEntries()) {
    protectedRoots.add(normalizeForCompare(entry.logical));
    protectedRoots.add(normalizeForCompare(entry.real));
  }
  if (protectedRoots.has(normalized) || protectedRoots.has(real)) {
    throw new Error("Refusing to delete or move a drive root or configured allowed root.");
  }
}

function entryFromStat(absolute, stat, dirent) {
  const type = dirent ? direntType(dirent) : statType(stat);
  return {
    path: absolute,
    name: path.basename(absolute),
    type,
    size: stat.size,
    created: stat.birthtime.toISOString(),
    modified: stat.mtime.toISOString(),
    accessed: stat.atime.toISOString()
  };
}

function statType(stat) {
  if (stat.isDirectory()) return "directory";
  if (stat.isFile()) return "file";
  if (stat.isSymbolicLink()) return "symlink";
  return "other";
}

function direntType(dirent) {
  if (dirent.isDirectory()) return "directory";
  if (dirent.isFile()) return "file";
  if (dirent.isSymbolicLink()) return "symlink";
  return "other";
}

async function safeLstat(absolute) {
  try {
    return await fsp.lstat(absolute);
  } catch {
    const now = new Date();
    return {
      size: 0,
      birthtime: now,
      mtime: now,
      atime: now,
      isDirectory: () => false,
      isFile: () => false,
      isSymbolicLink: () => false
    };
  }
}

async function fileContains(absolute, matcher) {
  const stat = await fsp.lstat(absolute);
  if (!stat.isFile() || stat.size > config.maxBytes) {
    return { matched: false, skipped: stat.size > config.maxBytes ? "file exceeds LOCAL_DRIVE_MAX_BYTES" : "not a file" };
  }
  const text = await fsp.readFile(absolute, "utf8");
  const match = matcher(text);
  return {
    matched: Boolean(match),
    preview: match && typeof match === "object" ? buildPreview(text, match.index ?? 0) : undefined
  };
}

function buildTextMatcher(query, regex, caseSensitive) {
  if (!query) return null;
  if (regex) {
    const expression = new RegExp(query, caseSensitive ? "m" : "im");
    return (text) => expression.exec(text);
  }
  const needle = caseSensitive ? query : query.toLowerCase();
  return (text) => {
    const haystack = caseSensitive ? text : text.toLowerCase();
    const index = haystack.indexOf(needle);
    return index === -1 ? null : { index };
  };
}

function buildPreview(text, index) {
  const start = Math.max(0, index - 80);
  const end = Math.min(text.length, index + 160);
  return text.slice(start, end).replace(/\s+/g, " ").trim();
}

function normalizeNeedle(value, caseSensitive) {
  if (!value) return null;
  return caseSensitive ? value : value.toLowerCase();
}

function normalizeExtensions(values) {
  if (!Array.isArray(values)) return new Set();
  return new Set(values.map((item) => String(item).replace(/^\./, "").toLowerCase()).filter(Boolean));
}

function wildcardToRegExp(pattern, caseSensitive) {
  const escaped = String(pattern)
    .replace(/[|\\{}()[\]^$+?.]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, caseSensitive ? "" : "i");
}

function decodeContent(content, encoding) {
  if (typeof content !== "string") throw new Error("content must be a string.");
  return encoding === "base64" ? Buffer.from(content, "base64") : Buffer.from(content, "utf8");
}

async function hashFile(absolute, algorithm) {
  const hash = crypto.createHash(algorithm);
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(absolute);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", resolve);
  });
  return hash.digest("hex");
}

function assertWriteEnabled() {
  if (!config.allowWrite) throw new Error("Writes are disabled. Set LOCAL_DRIVE_ALLOW_WRITE=1 to enable write tools.");
}

async function exists(absolute) {
  try {
    await fsp.access(absolute);
    return true;
  } catch {
    return false;
  }
}

function isHiddenName(name) {
  return name.startsWith(".");
}

function splitEnvList(value) {
  if (!value) return [];
  return value.split(";").map((item) => item.trim()).filter(Boolean);
}

function envBool(name, fallback) {
  const value = process.env[name];
  if (value === undefined) return fallback;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function clampInt(value, fallback, min, max) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}
