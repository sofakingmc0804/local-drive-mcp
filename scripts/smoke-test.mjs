import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, ListToolsResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const serverScript = path.join(projectRoot, "src", "server.js");
const tempRoot = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), "local-drive-mcp-")));
let serverOutput = "";
let child;
let client;
let transport;

try {
  const port = await reserveLoopbackPort();
  const url = `http://127.0.0.1:${port}/mcp`;
  child = spawn(process.execPath, [serverScript], {
    cwd: projectRoot,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      LOCAL_DRIVE_MCP_HOST: "127.0.0.1",
      LOCAL_DRIVE_MCP_PORT: String(port),
      LOCAL_DRIVE_ROOTS: tempRoot,
      LOCAL_DRIVE_ALLOW_ALL: "0",
      LOCAL_DRIVE_ALLOW_WRITE: "1",
      LOCAL_DRIVE_ALLOW_DELETE: "1",
      LOCAL_DRIVE_MAX_BYTES: "1048576",
      LOCAL_DRIVE_SEARCH_LIMIT: "50",
      LOCAL_DRIVE_MCP_TOKEN: ""
    }
  });
  child.stdout.on("data", (chunk) => {
    serverOutput += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk) => {
    serverOutput += chunk.toString("utf8");
  });

  await waitForHealth(`http://127.0.0.1:${port}/health`);

  client = new Client({ name: "local-drive-mcp-smoke-test", version: "0.1.0" });
  transport = new StreamableHTTPClientTransport(new URL(url));
  await client.connect(transport);

  const tools = await client.request({ method: "tools/list", params: {} }, ListToolsResultSchema);
  const toolNames = tools.tools.map((tool) => tool.name);
  for (const required of ["list_roots", "write_file", "read_file", "edit_file", "search_files", "hash_file", "delete_path"]) {
    if (!toolNames.includes(required)) throw new Error(`Missing tool: ${required}`);
  }

  const folder = path.join(tempRoot, "nested");
  const file = path.join(folder, "sample.txt");

  await call("create_directory", { path: folder });
  await call("write_file", { path: file, content: "alpha beta", createDirs: true });
  const read1 = await call("read_file", { path: file });
  if (read1.content !== "alpha beta") throw new Error("Initial read mismatch");

  await call("edit_file", { path: file, find: "beta", replace: "gamma", expectedReplacements: 1 });
  const search = await call("search_files", { root: tempRoot, contentContains: "gamma", extensions: ["txt"] });
  if (search.count !== 1) throw new Error("Search did not find edited file");

  const hash = await call("hash_file", { path: file });
  if (!/^[a-f0-9]{64}$/.test(hash.hash)) throw new Error("Bad sha256 hash");

  await call("delete_path", { path: folder, recursive: true, confirm: "DELETE" });
  console.log(`Smoke test passed: ${url}`);
} finally {
  await transport?.close().catch(() => {});
  if (child?.exitCode === null) {
    const exited = once(child, "exit");
    child.kill();
    await exited;
  }
  await fsp.rm(tempRoot, { recursive: true, force: true });
}

async function reserveLoopbackPort() {
  const reservation = net.createServer();
  await new Promise((resolve, reject) => {
    reservation.once("error", reject);
    reservation.listen(0, "127.0.0.1", resolve);
  });
  const { port } = reservation.address();
  await new Promise((resolve, reject) => reservation.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function call(name, args) {
  const result = await client.request({
    method: "tools/call",
    params: { name, arguments: args }
  }, CallToolResultSchema);

  if (result.isError) {
    const message = result.content?.[0]?.text ?? `Tool failed: ${name}`;
    throw new Error(message);
  }

  return result.structuredContent ?? JSON.parse(result.content[0].text);
}

async function waitForHealth(healthUrl) {
  const started = Date.now();
  while (Date.now() - started < 8000) {
    try {
      const response = await fetch(healthUrl);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  throw new Error(`Server did not start. Output:\n${serverOutput}`);
}
