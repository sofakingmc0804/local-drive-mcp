import "./env.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { randomUUID } from "node:crypto";
import * as z from "zod/v4";
import {
  appendFile,
  copyPath,
  createDirectory,
  deletePath,
  editFile,
  hashFileTool,
  listDirectory,
  listRoots,
  movePath,
  readFile,
  readManyFiles,
  searchFiles,
  statPath,
  writeFile
} from "./filesystem.js";
import { getAuthStatus, protectedResourceMetadata, requireAuth } from "./auth.js";
import { config as fsConfig } from "./filesystem.js";

const HOST = process.env.LOCAL_DRIVE_MCP_HOST || "127.0.0.1";
const PORT = Number.parseInt(process.env.LOCAL_DRIVE_MCP_PORT || "7331", 10);
if (!Number.isInteger(PORT) || PORT < 0 || PORT > 65535) {
  throw new Error(`Invalid LOCAL_DRIVE_MCP_PORT: ${process.env.LOCAL_DRIVE_MCP_PORT}`);
}
const SERVER_NAME = "local-drive-mcp";
const SERVER_VERSION = "0.1.0";

const app = createMcpExpressApp({
  host: HOST,
  allowedHosts: allowedHosts()
});
const transports = new Map();

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    name: SERVER_NAME,
    version: SERVER_VERSION,
    endpoint: "/mcp",
    auth: getAuthStatus(),
    filesystem: {
      allowAll: fsConfig.allowAll,
      writeEnabled: fsConfig.allowWrite,
      deleteEnabled: fsConfig.allowDelete
    }
  });
});

app.get("/.well-known/oauth-protected-resource", (req, res) => {
  res.json(protectedResourceMetadata(req));
});

app.use(requireAuth);

app.post("/mcp", async (req, res) => {
  try {
    const sessionId = req.headers["mcp-session-id"];
    let transport = sessionId ? transports.get(String(sessionId)) : undefined;

    if (!transport && isInitializeRequest(req.body)) {
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        enableJsonResponse: true,
        onsessioninitialized: (newSessionId) => {
          transports.set(newSessionId, transport);
        }
      });

      const server = buildServer();
      await server.connect(transport);

      transport.onclose = () => {
        if (transport?.sessionId) transports.delete(transport.sessionId);
      };
    }

    if (!transport) {
      res.status(400).json({
        jsonrpc: "2.0",
        error: {
          code: -32000,
          message: "Bad Request: missing or invalid MCP session."
        },
        id: null
      });
      return;
    }

    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    console.error("MCP request failed:", error);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: {
          code: -32603,
          message: "Internal server error"
        },
        id: null
      });
    }
  }
});

app.get("/mcp", (_req, res) => {
  res.status(405).set("Allow", "POST").send("Method Not Allowed");
});

app.delete("/mcp", (_req, res) => {
  res.status(405).set("Allow", "POST").send("Method Not Allowed");
});

const server = app.listen(PORT, HOST, (error) => {
  if (error) {
    console.error("Failed to start MCP server:", error);
    process.exit(1);
  }

  console.log(`${SERVER_NAME} listening at http://${HOST}:${PORT}/mcp`);
  console.log("Expose this URL through HTTPS for ChatGPT Developer Mode.");
});

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

async function shutdown() {
  console.log("Shutting down local-drive-mcp...");
  for (const transport of transports.values()) {
    await transport.close().catch(() => {});
  }
  server.close(() => process.exit(0));
  server.closeIdleConnections?.();
}

function buildServer() {
  const mcp = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { logging: {} } }
  );

  registerTool(mcp, "list_roots", {
    title: "List Local Roots",
    description: "List detected mounted drives and the configured roots this server will allow.",
    annotations: { readOnlyHint: true },
    inputSchema: {}
  }, listRoots);

  registerTool(mcp, "stat_path", {
    title: "Stat Path",
    description: "Return metadata for a file, directory, or symlink inside an allowed root.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      path: z.string().describe("Absolute path or ~ path inside an allowed root."),
      hash: z.boolean().default(false).describe("Include sha256 when the target is a file.")
    }
  }, statPath);

  registerTool(mcp, "list_directory", {
    title: "List Directory",
    description: "List directory entries, optionally recursively, inside an allowed root.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      path: z.string(),
      recursive: z.boolean().default(false),
      maxDepth: z.number().int().min(0).max(20).default(1),
      limit: z.number().int().min(1).max(5000).default(200),
      includeHidden: z.boolean().default(false),
      pattern: z.string().optional().describe("Optional wildcard pattern matched against entry names.")
    }
  }, listDirectory);

  registerTool(mcp, "read_file", {
    title: "Read File",
    description: "Read a file as utf8 text or base64 with a byte limit.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      path: z.string(),
      encoding: z.enum(["utf8", "base64"]).default("utf8"),
      offset: z.number().int().min(0).default(0),
      length: z.number().int().min(1).max(1024 * 1024 * 100).optional()
    }
  }, readFile);

  registerTool(mcp, "read_many_files", {
    title: "Read Many Files",
    description: "Read up to 25 small files from allowed roots in one call.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      paths: z.array(z.string()).min(1).max(25),
      encoding: z.enum(["utf8", "base64"]).default("utf8"),
      length: z.number().int().min(1).max(1024 * 1024 * 100).optional()
    }
  }, readManyFiles);

  if (fsConfig.allowWrite) {
    registerWriteTools(mcp);
  }

  registerTool(mcp, "search_files", {
    title: "Search Files",
    description: "Search file and directory names, paths, extensions, and optional text content under an allowed root.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      root: z.string(),
      nameContains: z.string().optional(),
      pathPattern: z.string().optional().describe("Wildcard pattern matched against the full path."),
      extensions: z.array(z.string()).optional(),
      contentContains: z.string().optional(),
      regex: z.boolean().default(false),
      caseSensitive: z.boolean().default(false),
      maxDepth: z.number().int().min(0).max(50).default(6),
      limit: z.number().int().min(1).max(10000).optional(),
      includeHidden: z.boolean().default(false)
    }
  }, searchFiles);

  registerTool(mcp, "hash_file", {
    title: "Hash File",
    description: "Compute a file hash using sha256 by default.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      path: z.string(),
      algorithm: z.enum(["sha1", "sha256", "sha512", "md5"]).default("sha256")
    }
  }, hashFileTool);

  return mcp;
}

function registerWriteTools(mcp) {
  registerTool(mcp, "write_file", {
    title: "Write File",
    description: "Create or overwrite a file inside an allowed root when writes are enabled. Requires explicit overwrite for existing files.",
    annotations: { destructiveHint: true },
    inputSchema: {
      path: z.string(),
      content: z.string(),
      encoding: z.enum(["utf8", "base64"]).default("utf8"),
      overwrite: z.boolean().default(false),
      createDirs: z.boolean().default(false)
    }
  }, writeFile);

  registerTool(mcp, "append_file", {
    title: "Append File",
    description: "Append content to a file inside an allowed root when writes are enabled.",
    annotations: { destructiveHint: true },
    inputSchema: {
      path: z.string(),
      content: z.string(),
      encoding: z.enum(["utf8", "base64"]).default("utf8"),
      createDirs: z.boolean().default(false)
    }
  }, appendFile);

  registerTool(mcp, "edit_file", {
    title: "Edit File",
    description: "Edit a utf8 text file by replacing an exact string once or everywhere.",
    annotations: { destructiveHint: true },
    inputSchema: {
      path: z.string(),
      find: z.string(),
      replace: z.string(),
      occurrence: z.enum(["first", "all"]).default("all"),
      expectedReplacements: z.number().int().min(0).optional()
    }
  }, editFile);

  registerTool(mcp, "create_directory", {
    title: "Create Directory",
    description: "Create a directory inside an allowed root when writes are enabled.",
    annotations: { destructiveHint: true },
    inputSchema: {
      path: z.string(),
      recursive: z.boolean().default(true)
    }
  }, createDirectory);

  registerTool(mcp, "copy_path", {
    title: "Copy Path",
    description: "Copy a file or directory inside allowed roots when writes are enabled.",
    annotations: { destructiveHint: true },
    inputSchema: {
      source: z.string(),
      destination: z.string(),
      recursive: z.boolean().default(false),
      overwrite: z.boolean().default(false)
    }
  }, copyPath);

  registerTool(mcp, "move_path", {
    title: "Move Path",
    description: "Move or rename a file or directory inside allowed roots when writes are enabled.",
    annotations: { destructiveHint: true },
    inputSchema: {
      source: z.string(),
      destination: z.string(),
      overwrite: z.boolean().default(false)
    }
  }, movePath);

  if (fsConfig.allowDelete) {
    registerTool(mcp, "delete_path", {
      title: "Delete Path",
      description: "Delete a file or directory. Requires LOCAL_DRIVE_ALLOW_DELETE=1 and confirm=DELETE. Never use this without current user confirmation.",
      annotations: { destructiveHint: true },
      inputSchema: {
        path: z.string(),
        recursive: z.boolean().default(false),
        confirm: z.literal("DELETE")
      }
    }, deletePath);
  }
}

function registerTool(server, name, config, handler) {
  server.registerTool(name, config, async (args) => {
    try {
      const result = await handler(args ?? {});
      return {
        structuredContent: result,
        content: [
          {
            type: "text",
            text: JSON.stringify(result, null, 2)
          }
        ]
      };
    } catch (error) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: error instanceof Error ? error.message : String(error)
          }
        ]
      };
    }
  });
}

function allowedHosts() {
  const hosts = new Set(["localhost", "127.0.0.1", "[::1]"]);
  for (const value of splitList(process.env.LOCAL_DRIVE_ALLOWED_HOSTS)) {
    hosts.add(value);
  }

  const publicBaseUrl = process.env.LOCAL_DRIVE_MCP_PUBLIC_BASE_URL;
  if (publicBaseUrl) {
    try {
      hosts.add(new URL(publicBaseUrl).hostname);
    } catch {
      console.warn(`Ignoring invalid LOCAL_DRIVE_MCP_PUBLIC_BASE_URL: ${publicBaseUrl}`);
    }
  }

  return [...hosts];
}

function splitList(value) {
  if (!value) return [];
  return value
    .split(/[;, ]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}
