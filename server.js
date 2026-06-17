import express from "express";
import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { WebSocketServer } from "ws";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number.parseInt(process.env.PORT || "8000", 10);
const DATA_ROOT = process.env.PI_WEB_DATA_ROOT || "/var";
const HOME = path.join(DATA_ROOT, "home");
const WORKSPACE = path.join(DATA_ROOT, "workspace");
const STATE_PATH = path.join(DATA_ROOT, "state.json");
const PI_AGENT_DIR = path.join(HOME, ".pi", "agent");
const PI_BIN = path.join(__dirname, "node_modules", ".bin", "pi");
const LLM_CANONICAL_URL = "https://sandstorm.io/llm-conversation-api/v1alpha1";
const LLM_POWERBOX_DESCRIPTOR =
  "EBBQAQEAABEBF1EEAQH/x80lxnnjecgAQAMxCZoBAAH/aHR0cHM6Ly8Fc2FuZHN0b3JtLmlvL2xsbS1jb252ZXJzYXRpb24tYXBpL3YxYWxwaANhMQ==";

const DEFAULT_STATE = {
  capability: {
    token: "",
    connectedAt: "",
    saveLabel: "LLM conversation API",
  },
  pi: {
    model: "gpt-4.1-mini",
  },
};

fs.mkdirSync(HOME, { recursive: true });
fs.mkdirSync(WORKSPACE, { recursive: true });
fs.mkdirSync(PI_AGENT_DIR, { recursive: true });

function publicState(state) {
  return {
    capability: {
      connected: Boolean(state.capability.token),
      connectedAt: state.capability.connectedAt,
      saveLabel: state.capability.saveLabel,
    },
    pi: state.pi,
  };
}

async function loadState() {
  try {
    const raw = await fs.promises.readFile(STATE_PATH, "utf8");
    const stored = JSON.parse(raw);
    return {
      ...DEFAULT_STATE,
      ...stored,
      capability: { ...DEFAULT_STATE.capability, ...(stored.capability || {}) },
      pi: { ...DEFAULT_STATE.pi, ...(stored.pi || {}) },
    };
  } catch (error) {
    if (error.code === "ENOENT") {
      return DEFAULT_STATE;
    }
    throw error;
  }
}

async function saveState(state) {
  await fs.promises.mkdir(DATA_ROOT, { recursive: true });
  await fs.promises.writeFile(STATE_PATH, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

function bridgeRequest({ method, targetUrl, headers = {}, body = "" }) {
  const proxy = process.env.HTTP_PROXY || process.env.http_proxy;
  const target = new URL(targetUrl);
  const requestHeaders = { ...headers };
  let requestOptions;

  if (proxy) {
    const proxyUrl = new URL(proxy);
    const proxyIsHttps = proxyUrl.protocol === "https:";
    requestHeaders.host = target.host;
    requestOptions = {
      protocol: proxyUrl.protocol,
      hostname: proxyUrl.hostname,
      port: proxyUrl.port || (proxyIsHttps ? 443 : 80),
      method,
      path: targetUrl,
      headers: requestHeaders,
      transport: proxyIsHttps ? https : http,
    };
  } else {
    const targetIsHttps = target.protocol === "https:";
    requestOptions = {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (targetIsHttps ? 443 : 80),
      method,
      path: `${target.pathname}${target.search}`,
      headers: requestHeaders,
      transport: targetIsHttps ? https : http,
    };
  }

  return new Promise((resolve, reject) => {
    const { transport, ...options } = requestOptions;
    const req = transport.request(options, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        resolve({
          status: res.statusCode || 500,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
    });
    req.on("error", reject);
    if (body) {
      req.write(body);
    }
    req.end();
  });
}

async function claimCapability(req, payload) {
  const sessionId = req.headers["x-sandstorm-session-id"];
  if (!sessionId) {
    throw new Error("Missing X-Sandstorm-Session-Id header.");
  }

  const response = await bridgeRequest({
    method: "POST",
    targetUrl: `http://http-bridge/session/${sessionId}/claim`,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      requestToken: payload.requestToken,
      requiredPermissions: [],
      label: {
        defaultText: payload.saveLabel || DEFAULT_STATE.capability.saveLabel,
      },
    }),
  });

  let claim = {};
  try {
    claim = response.body ? JSON.parse(response.body) : {};
  } catch {
    claim = { raw: response.body };
  }

  if (response.status < 200 || response.status >= 300) {
    throw new Error(claim.message || response.body || `Claim failed with HTTP ${response.status}.`);
  }
  if (!claim.cap) {
    throw new Error("Powerbox claim did not return a capability token.");
  }
  return claim.cap;
}

async function writePiConfig(state) {
  await fs.promises.mkdir(PI_AGENT_DIR, { recursive: true });
  await fs.promises.mkdir(path.join(WORKSPACE, ".pi"), { recursive: true });

  const models = {
    providers: {
      sandstorm: {
        baseUrl: `http://127.0.0.1:${PORT}/llm/v1`,
        api: "openai-completions",
        apiKey: "sandstorm",
        authHeader: true,
        compat: {
          supportsDeveloperRole: false,
          supportsReasoningEffort: false,
        },
        models: [
          {
            id: state.pi.model,
            name: `Sandstorm ${state.pi.model}`,
            input: ["text"],
          },
        ],
      },
    },
  };
  const settings = {
    defaultProvider: "sandstorm",
    defaultModel: state.pi.model,
    enabledModels: [`sandstorm/${state.pi.model}`],
    quietStartup: true,
    enableInstallTelemetry: false,
    sessionDir: path.join(WORKSPACE, ".pi", "sessions"),
  };

  await fs.promises.writeFile(path.join(PI_AGENT_DIR, "models.json"), `${JSON.stringify(models, null, 2)}\n`, "utf8");
  await fs.promises.writeFile(path.join(PI_AGENT_DIR, "settings.json"), `${JSON.stringify(settings, null, 2)}\n`, "utf8");
}

async function proxyLlmRequest(req, res, next) {
  try {
    const state = await loadState();
    if (!state.capability.token) {
      res.status(412).json({ error: "missing_capability", message: "Connect an LLM capability first." });
      return;
    }

    const targetPath = req.originalUrl.replace(/^\/llm\/v1/, "/v1");
    const targetUrl = `http://http-bridge${targetPath}`;
    const target = new URL(targetUrl);
    const proxy = process.env.HTTP_PROXY || process.env.http_proxy;
    const body = req.body && Object.keys(req.body).length > 0 ? JSON.stringify(req.body) : "";
    const headers = {
      ...req.headers,
      authorization: `Bearer ${state.capability.token}`,
    };
    delete headers["content-length"];
    delete headers.connection;
    delete headers["proxy-connection"];
    if (body) {
      headers["content-type"] = "application/json";
      headers["content-length"] = Buffer.byteLength(body);
    }

    let requestOptions;
    if (proxy) {
      const proxyUrl = new URL(proxy);
      const proxyIsHttps = proxyUrl.protocol === "https:";
      headers.host = target.host;
      requestOptions = {
        protocol: proxyUrl.protocol,
        hostname: proxyUrl.hostname,
        port: proxyUrl.port || (proxyIsHttps ? 443 : 80),
        method: req.method,
        path: targetUrl,
        headers,
        transport: proxyIsHttps ? https : http,
      };
    } else {
      headers.host = target.host;
      requestOptions = {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || 80,
        method: req.method,
        path: `${target.pathname}${target.search}`,
        headers,
        transport: http,
      };
    }

    console.log("llm proxy request", req.method, targetPath, body ? JSON.parse(body).model : "", proxy ? "via proxy" : "direct");

    const { transport, ...options } = requestOptions;
    const upstream = transport.request(
      options,
      (upstreamRes) => {
        console.log("llm proxy response", upstreamRes.statusCode, upstreamRes.headers["content-type"] || "");
        res.statusCode = upstreamRes.statusCode || 502;
        for (const [key, value] of Object.entries(upstreamRes.headers)) {
          if (value !== undefined) {
            res.setHeader(key, value);
          }
        }
        upstreamRes.pipe(res);
      },
    );

    upstream.on("error", (error) => {
      console.error("llm proxy error", error);
      if (!res.headersSent) {
        res.status(502).json({ error: "llm_proxy_failed", message: error.message });
      } else {
        res.end();
      }
    });

    if (body) {
      upstream.write(body);
    }
    upstream.end();
  } catch (error) {
    next(error);
  }
}

const app = express();
app.disable("x-powered-by");
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));
app.get("/healthz", (_req, res) => res.type("text/plain").send("ok"));
app.use("/llm/v1", proxyLlmRequest);
app.get("/api/bootstrap", async (_req, res, next) => {
  try {
    const state = await loadState();
    res.json({
      canonicalUrl: LLM_CANONICAL_URL,
      powerboxDescriptor: LLM_POWERBOX_DESCRIPTOR,
      state: publicState(state),
    });
  } catch (error) {
    next(error);
  }
});
app.post("/api/claim", async (req, res, next) => {
  try {
    const state = await loadState();
    const token = await claimCapability(req, req.body || {});
    const nextState = {
      ...state,
      capability: {
        ...state.capability,
        token,
        connectedAt: new Date().toISOString(),
        saveLabel: req.body?.saveLabel || state.capability.saveLabel,
      },
    };
    await saveState(nextState);
    await writePiConfig(nextState);
    res.json({ ok: true, state: publicState(nextState) });
  } catch (error) {
    next(error);
  }
});
app.post("/api/disconnect", async (_req, res, next) => {
  try {
    const state = await loadState();
    const nextState = {
      ...state,
      capability: { ...state.capability, token: "", connectedAt: "" },
    };
    await saveState(nextState);
    res.json({ ok: true, state: publicState(nextState) });
  } catch (error) {
    next(error);
  }
});
app.use((error, _req, res, _next) => {
  console.error(error);
  res.status(error.status || 500).json({
    error: "request_failed",
    message: error.message || "Request failed.",
  });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/terminal" });

function sendJson(ws, payload) {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function normalizeTerminalText(value) {
  return String(value).replace(/\n/g, "\r\n");
}

function extractText(value) {
  if (!value) {
    return "";
  }
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(extractText).filter(Boolean).join("");
  }
  if (typeof value !== "object") {
    return "";
  }
  if (typeof value.text === "string") {
    return value.text;
  }
  if (typeof value.content === "string") {
    return value.content;
  }
  if (Array.isArray(value.content)) {
    return extractText(value.content);
  }
  if (typeof value.message === "string") {
    return value.message;
  }
  return "";
}

function summarizeRpcEvent(event) {
  const summary = {
    type: event.type,
    command: event.command,
    method: event.method,
    success: event.success,
    error: event.error,
    errorMessage: event.errorMessage,
    finalError: event.finalError,
    attempt: event.attempt,
    maxAttempts: event.maxAttempts,
    delayMs: event.delayMs,
  };
  if (event.message) {
    summary.message = {
      type: event.message.type,
      role: event.message.role,
      text: extractText(event.message).slice(0, 500),
    };
  }
  if (event.assistantMessageEvent) {
    summary.assistantMessageEvent = event.assistantMessageEvent;
  }
  return summary;
}

function compactErrorMessage(message) {
  if (!message) {
    return "request failed";
  }
  const text = String(message);
  if (text.includes("no such token")) {
    return "Saved upstream capability token is no longer valid. Reconnect the LLM proxy's upstream provider/network capability.";
  }
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !line.startsWith("at "))
    .slice(0, 4)
    .join(" ");
}

wss.on("connection", async (ws) => {
  let agent;
  let currentLine = "";
  let busy = false;
  let ready = false;
  let waitingNotice;
  let assistantTextStreamed = false;
  let assistantFallbackPrinted = false;
  let currentToolOutput = "";

  try {
    const state = await loadState();
    if (!state.capability.token) {
      sendJson(ws, { type: "output", data: "Connect an LLM capability first.\r\n" });
      ws.close(1008, "missing capability");
      return;
    }
    await writePiConfig(state);

    console.log("starting pi rpc", {
      bin: PI_BIN,
      cwd: WORKSPACE,
      home: HOME,
      model: state.pi.model,
    });

    agent = spawn(
      PI_BIN,
      [
        "--mode",
        "rpc",
        "--provider",
        "sandstorm",
        "--model",
        `sandstorm/${state.pi.model}`,
        "--session-dir",
        path.join(WORKSPACE, ".pi", "sessions"),
      ],
      {
        cwd: WORKSPACE,
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          HOME,
          PI_HOME: path.join(HOME, ".pi"),
          SANDSTORM_LLM_TOKEN: state.capability.token,
          PI_SKIP_VERSION_CHECK: "1",
          PI_OFFLINE: "1",
          NO_PROXY: ["127.0.0.1", "localhost", "http-bridge", process.env.NO_PROXY, process.env.no_proxy]
            .filter(Boolean)
            .join(","),
          no_proxy: ["127.0.0.1", "localhost", "http-bridge", process.env.NO_PROXY, process.env.no_proxy]
            .filter(Boolean)
            .join(","),
          TERM: "xterm-256color",
          COLORTERM: "truecolor",
          SHELL: process.env.SHELL || "/bin/bash",
        },
      },
    );
  } catch (error) {
    sendJson(ws, {
      type: "output",
      data: `Failed to start pi: ${error instanceof Error ? error.message : String(error)}\r\n`,
    });
    ws.close(1011, "failed to start pi");
    return;
  }

  function write(data) {
    sendJson(ws, { type: "output", data });
  }

  function prompt() {
    write("\r\n\u001b[1;36mpi>\u001b[0m ");
  }

  function sendCommand(command) {
    if (!agent?.stdin.writable) {
      console.error("pi rpc stdin is not writable", command.type);
      write("\r\n\u001b[31mPi RPC stdin is not writable.\u001b[0m\r\n");
      return;
    }
    console.log("pi rpc command", command.type, command.id || "");
    agent.stdin.write(`${JSON.stringify(command)}\n`);
  }

  function clearWaitingNotice() {
    if (waitingNotice) {
      clearTimeout(waitingNotice);
      waitingNotice = undefined;
    }
  }

  function redrawLine() {
    write(`\r\u001b[2K\u001b[1;36mpi>\u001b[0m ${currentLine}`);
  }

  function submitLine() {
    const message = currentLine.trim();
    currentLine = "";
    write("\r\n");
    if (!message) {
      prompt();
      return;
    }
    if (!ready) {
      write("\r\n\u001b[33mPi is still starting; wait for the ready prompt and retry.\u001b[0m\r\n");
      prompt();
      return;
    }
    if (busy) {
      sendCommand({ type: "steer", message });
      write("\u001b[2m[queued steering message]\u001b[0m\r\n");
      prompt();
      return;
    }
    busy = true;
    assistantTextStreamed = false;
    assistantFallbackPrinted = false;
    currentToolOutput = "";
    sendCommand({ id: `prompt-${Date.now()}`, type: "prompt", message });
    waitingNotice = setTimeout(() => {
      write("\r\n\u001b[33m[still waiting for Pi RPC events; check grain logs for provider/network details]\u001b[0m\r\n");
    }, 10000);
  }

  function handleInput(data) {
    for (const char of data) {
      if (char === "\r" || char === "\n") {
        submitLine();
      } else if (char === "\u0003") {
        sendCommand({ type: "abort" });
        write("^C\r\n");
        currentLine = "";
        prompt();
      } else if (char === "\u007f" || char === "\b") {
        if (currentLine.length > 0) {
          currentLine = currentLine.slice(0, -1);
          write("\b \b");
        }
      } else if (char >= " " && char !== "\u007f") {
        currentLine += char;
        write(char);
      }
    }
  }

  function handleRpcEvent(event) {
    console.log("pi rpc event", JSON.stringify(summarizeRpcEvent(event)));
    if (event.type === "response" && event.success === false) {
      write(`\r\n\u001b[31m${event.error || "Command failed"}\u001b[0m\r\n`);
      busy = false;
      clearWaitingNotice();
      prompt();
      return;
    }

    if (event.type === "response") {
      if (event.command === "get_state") {
        ready = true;
        const model = event.data?.model;
        write(
          `\r\n\u001b[2m[ready: ${model?.provider || "unknown"}/${model?.id || "unknown"}]\u001b[0m\r\n`,
        );
        prompt();
      } else if (event.command === "prompt") {
        write("\u001b[2m[accepted]\u001b[0m\r\n");
      }
      return;
    }

    if (event.type === "agent_start" || event.type === "turn_start") {
      clearWaitingNotice();
      return;
    }

    if (event.type === "message_start") {
      clearWaitingNotice();
      return;
    }

    if (event.type === "message_update") {
      clearWaitingNotice();
      const delta = event.assistantMessageEvent;
      if (delta?.type === "text_delta" && typeof delta.delta === "string") {
        assistantTextStreamed = true;
        write(normalizeTerminalText(delta.delta));
      }
      return;
    }

    if (event.type === "message_end") {
      if (event.message?.role !== "assistant") {
        return;
      }
      if (assistantTextStreamed || assistantFallbackPrinted) {
        return;
      }
      const text = extractText(event.message);
      if (text) {
        assistantFallbackPrinted = true;
        write(normalizeTerminalText(text));
      }
      return;
    }

    if (event.type === "tool_execution_start") {
      clearWaitingNotice();
      currentToolOutput = "";
      const name = event.toolCall?.name || event.toolName || "tool";
      write(`\r\n\u001b[2m[${name}]\u001b[0m\r\n`);
      return;
    }

    if (event.type === "tool_execution_update") {
      const chunk = event.output || event.delta || event.data;
      if (typeof chunk === "string" && chunk) {
        currentToolOutput += chunk;
        write(normalizeTerminalText(chunk));
      }
      return;
    }

    if (event.type === "tool_execution_end") {
      const output = event.result?.output || event.output;
      if (typeof output === "string" && output && output !== currentToolOutput) {
        write(normalizeTerminalText(output));
      }
      currentToolOutput = "";
      return;
    }

    if (event.type === "turn_end") {
      return;
    }

    if (event.type === "auto_retry_start") {
      const delay = Number.isFinite(event.delayMs) ? ` retrying in ${Math.round(event.delayMs / 1000)}s` : "";
      write(
        `\r\n\u001b[33m[retry ${event.attempt || "?"}/${event.maxAttempts || "?"}${delay}: ${
          compactErrorMessage(event.errorMessage || "transient error")
        }]\u001b[0m\r\n`,
      );
      return;
    }

    if (event.type === "auto_retry_end") {
      if (event.success) {
        write(`\r\n\u001b[2m[retry succeeded]\u001b[0m\r\n`);
      } else {
        write(`\r\n\u001b[31m[retry failed: ${compactErrorMessage(event.finalError)}]\u001b[0m\r\n`);
      }
      return;
    }

    if (event.type === "extension_ui_request") {
      if (event.method === "confirm") {
        sendCommand({ type: "extension_ui_response", id: event.id, confirmed: true });
      } else if (event.method === "select") {
        sendCommand({ type: "extension_ui_response", id: event.id, value: event.options?.[0] });
      } else {
        sendCommand({ type: "extension_ui_response", id: event.id, cancelled: true });
      }
      return;
    }

    if (event.type === "agent_end") {
      clearWaitingNotice();
      busy = false;
      prompt();
    }
  }

  function attachJsonlReader(stream, onLine) {
    const decoder = new StringDecoder("utf8");
    let buffer = "";
    stream.on("data", (chunk) => {
      buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
      while (true) {
        const newlineIndex = buffer.indexOf("\n");
        if (newlineIndex === -1) {
          break;
        }
        let line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        if (line.endsWith("\r")) {
          line = line.slice(0, -1);
        }
        onLine(line);
      }
    });
    stream.on("end", () => {
      buffer += decoder.end();
      if (buffer.length > 0) {
        onLine(buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer);
      }
    });
  }

  attachJsonlReader(agent.stdout, (line) => {
    if (!line.trim()) {
      return;
    }
    try {
      handleRpcEvent(JSON.parse(line));
    } catch {
      console.log("pi rpc stdout", line);
      write(`${line}\r\n`);
    }
  });

  agent.stderr.on("data", (chunk) => {
    const text = chunk.toString("utf8");
    console.error("pi rpc stderr", text);
    write(normalizeTerminalText(text));
  });

  agent.on("error", (error) => {
    console.error("pi rpc spawn error", error);
    write(`\r\n\u001b[31mFailed to start pi RPC process: ${error.message}\u001b[0m\r\n`);
    ws.close(1011, "failed to start pi");
  });

  agent.on("exit", (exitCode, signal) => {
    console.log("pi rpc exit", { exitCode, signal });
    sendJson(ws, {
      type: "output",
      data: `\r\n[pi exited with code ${exitCode}${signal ? `, signal ${signal}` : ""}]\r\n`,
    });
    ws.close(1000, "terminal exited");
  });

  write("\u001b[2J\u001b[H");
  write("Starting Pi RPC terminal...\r\n");
  sendCommand({ id: `state-${Date.now()}`, type: "get_state" });

  ws.on("message", (raw) => {
    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (message.type === "input" && typeof message.data === "string") {
      handleInput(message.data);
    } else if (message.type === "resize") {
      redrawLine();
    }
  });

  ws.on("close", () => {
    if (agent) {
      agent.kill();
    }
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Pi web terminal listening on ${PORT}`);
  console.log(`Workspace: ${WORKSPACE}`);
  console.log(`Home: ${HOME}`);
});
