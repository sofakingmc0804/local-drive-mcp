import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  config,
  copyPath,
  deletePath,
  editFile,
  listRoots,
  movePath,
  readFile,
  statPath,
  writeFile
} from "../src/filesystem.js";

test("filesystem guards symlinked roots, blocks escapes, and protects roots from move/delete", async () => {
  const base = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), "local-drive-test-")));
  const realRoot = path.join(base, "real-root");
  const linkRoot = path.join(base, "link-root");
  const outsideDir = path.join(base, "outside");
  await fsp.mkdir(realRoot, { recursive: true });
  await fsp.mkdir(outsideDir, { recursive: true });
  await fsp.writeFile(path.join(outsideDir, "secret.txt"), "top-secret", "utf8");

  const symlinkType = process.platform === "win32" ? "junction" : "dir";
  await fsp.symlink(realRoot, linkRoot, symlinkType);

  const prevEnvRoots = process.env.LOCAL_DRIVE_ROOTS;
  const prevConfig = { ...config };
  process.env.LOCAL_DRIVE_ROOTS = linkRoot;
  config.allowAll = false;
  config.allowWrite = true;
  config.allowDelete = true;

  try {
    const fileViaLink = path.join(linkRoot, "sub", "note.txt");
    await writeFile({ path: fileViaLink, content: "hello world", createDirs: true });
    const loaded = await readFile({ path: fileViaLink });
    assert.equal(loaded.content, "hello world");

    const roots = await listRoots();
    assert.deepEqual(roots.allowedRoots, [realRoot]);

    // Symlink escape inside allowed root pointing outside must still be rejected.
    const escapeLink = path.join(realRoot, "escape");
    await fsp.symlink(outsideDir, escapeLink, symlinkType);
    await assert.rejects(
      () => statPath({ path: path.join(escapeLink, "secret.txt") }),
      /outside allowed roots/
    );

    // Protected root cannot be moved or deleted even via its logical symlink path.
    await assert.rejects(
      () => movePath({ source: linkRoot, destination: path.join(base, "moved-root") }),
      /protected|drive root|allowed root/i
    );
    await assert.rejects(
      () => deletePath({ path: linkRoot, recursive: true, confirm: "DELETE" }),
      /drive root|allowed root/i
    );

    // Self-overwrite in movePath or copyPath must not destroy the source file.
    await assert.rejects(
      () => movePath({ source: fileViaLink, destination: fileViaLink, overwrite: true }),
      /same path/i
    );
    assert.equal((await readFile({ path: fileViaLink })).content, "hello world");

    await assert.rejects(
      () => copyPath({ source: fileViaLink, destination: fileViaLink, overwrite: true }),
      /same path/i
    );

    // Moving or copying a directory into itself is rejected cleanly.
    const subDir = path.join(linkRoot, "sub");
    await assert.rejects(
      () => movePath({ source: subDir, destination: path.join(subDir, "nested") }),
      /into itself/i
    );
    await assert.rejects(
      () => copyPath({ source: subDir, destination: path.join(subDir, "nested"), recursive: true }),
      /into itself/i
    );

    // editFile rejects directories explicitly.
    await assert.rejects(
      () => editFile({ path: subDir, find: "a", replace: "b" }),
      /not a file/i
    );
  } finally {
    process.env.LOCAL_DRIVE_ROOTS = prevEnvRoots;
    Object.assign(config, prevConfig);
    await fsp.rm(base, { recursive: true, force: true });
  }
});

test("auth bearer mode enforces constant-time token check and sanitizes forwarded headers", async () => {
  const prevMode = process.env.LOCAL_DRIVE_AUTH_MODE;
  const prevToken = process.env.LOCAL_DRIVE_MCP_TOKEN;
  const prevPublic = process.env.LOCAL_DRIVE_MCP_PUBLIC_BASE_URL;

  process.env.LOCAL_DRIVE_AUTH_MODE = "bearer";
  process.env.LOCAL_DRIVE_MCP_TOKEN = "super-secret-token-value";
  delete process.env.LOCAL_DRIVE_MCP_PUBLIC_BASE_URL;

  try {
    const auth = await import(`../src/auth.js?case=${Date.now()}`);
    const reqBase = {
      path: "/mcp",
      protocol: "http",
      headers: {
        host: "127.0.0.1:7331",
        "x-forwarded-proto": "https, http",
        "x-forwarded-host": "mcp.example.com, internal.local"
      }
    };

    const meta = auth.protectedResourceMetadata(reqBase);
    assert.equal(meta.resource, "https://mcp.example.com");

    // Missing token -> 401
    let statusCode = 0;
    let body = null;
    const makeRes = () => ({
      status(code) {
        statusCode = code;
        return this;
      },
      set() {
        return this;
      },
      json(payload) {
        body = payload;
        return this;
      }
    });

    let nextCalled = false;
    await auth.requireAuth({ ...reqBase, headers: { ...reqBase.headers } }, makeRes(), () => {
      nextCalled = true;
    });
    assert.equal(nextCalled, false);
    assert.equal(statusCode, 401);
    assert.deepEqual(body, { error: "Unauthorized" });

    // Wrong token -> 401
    statusCode = 0;
    await auth.requireAuth(
      { ...reqBase, headers: { ...reqBase.headers, authorization: "Bearer wrong-token" } },
      makeRes(),
      () => {
        nextCalled = true;
      }
    );
    assert.equal(nextCalled, false);
    assert.equal(statusCode, 401);

    // Valid token -> next()
    nextCalled = false;
    const validReq = {
      ...reqBase,
      headers: { ...reqBase.headers, authorization: "Bearer super-secret-token-value" }
    };
    await auth.requireAuth(validReq, makeRes(), () => {
      nextCalled = true;
    });
    assert.equal(nextCalled, true);
    assert.deepEqual(validReq.auth, { mode: "bearer" });
  } finally {
    if (prevMode === undefined) delete process.env.LOCAL_DRIVE_AUTH_MODE;
    else process.env.LOCAL_DRIVE_AUTH_MODE = prevMode;
    if (prevToken === undefined) delete process.env.LOCAL_DRIVE_MCP_TOKEN;
    else process.env.LOCAL_DRIVE_MCP_TOKEN = prevToken;
    if (prevPublic === undefined) delete process.env.LOCAL_DRIVE_MCP_PUBLIC_BASE_URL;
    else process.env.LOCAL_DRIVE_MCP_PUBLIC_BASE_URL = prevPublic;
  }
});
