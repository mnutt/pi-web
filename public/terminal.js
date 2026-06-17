const terminalElement = document.getElementById("terminal");
const connectPanel = document.getElementById("connect-panel");
const connectionState = document.getElementById("connection-state");
const statusNode = document.getElementById("status");
const connectButton = document.getElementById("connect-button");
const disconnectButton = document.getElementById("disconnect-button");
const term = new Terminal({
  cursorBlink: true,
  fontFamily: 'ui-monospace, "SFMono-Regular", Consolas, "Liberation Mono", monospace',
  fontSize: 14,
  lineHeight: 1.2,
  scrollback: 10000,
  theme: {
    background: "#101214",
    foreground: "#d7dde4",
    cursor: "#f4f7fb",
    selectionBackground: "#354150",
    black: "#1a1d21",
    red: "#f26d6d",
    green: "#77c88d",
    yellow: "#e6c56a",
    blue: "#75a7ff",
    magenta: "#c792ea",
    cyan: "#6ed7d7",
    white: "#d7dde4",
    brightBlack: "#6b7280",
    brightRed: "#ff8585",
    brightGreen: "#94dca4",
    brightYellow: "#f1d27a",
    brightBlue: "#95bdff",
    brightMagenta: "#d8a8f4",
    brightCyan: "#8ee8e8",
    brightWhite: "#ffffff",
  },
});

const fitAddon = new FitAddon.FitAddon();
term.loadAddon(fitAddon);
term.loadAddon(new WebLinksAddon.WebLinksAddon());
term.open(terminalElement);
fitAddon.fit();

let socket;
let bootstrap;

function setStatus(text, isError = false) {
  statusNode.textContent = text;
  statusNode.hidden = !text;
  statusNode.dataset.error = isError ? "true" : "false";
}

function sendResize() {
  fitAddon.fit();
  if (socket?.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
  }
}

async function fetchJson(url, options = {}) {
  const response = await fetch(url, options);
  const data = await response.json();
  if (!response.ok) {
    throw new Error(data.message || data.error || "Request failed");
  }
  return data;
}

function renderConnection(data) {
  bootstrap = data;
  const connected = data.state.capability.connected;
  connectPanel.hidden = connected;
  connectionState.textContent = connected
    ? `Connected to ${data.canonicalUrl}`
    : `Connect a provider offering ${data.canonicalUrl}.`;
  connectButton.hidden = connected;
  disconnectButton.hidden = !connected;
}

function startTerminal() {
  if (socket && socket.readyState !== WebSocket.CLOSED) {
    socket.close();
  }
  term.clear();
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  socket = new WebSocket(`${protocol}//${window.location.host}/terminal`);

  socket.addEventListener("open", () => {
    sendResize();
    term.focus();
  });

  socket.addEventListener("message", (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }

    if (message.type === "output" && typeof message.data === "string") {
      term.write(message.data);
    }
  });

  socket.addEventListener("close", () => {
    term.write("\r\n[connection closed]\r\n");
  });

  socket.addEventListener("error", () => {
    term.write("\r\n[connection error]\r\n");
  });
}

async function refresh() {
  renderConnection(await fetchJson("/api/bootstrap"));
  if (bootstrap.state.capability.connected) {
    startTerminal();
  }
}

function requestPowerbox() {
  const rpcId = `llm-${Date.now()}`;

  function listener(event) {
    if (!event.data || event.data.rpcId !== rpcId) {
      return;
    }
    window.removeEventListener("message", listener);

    if (event.data.error) {
      setStatus(String(event.data.error), true);
      return;
    }
    if (event.data.canceled) {
      setStatus("Connection request canceled.");
      return;
    }

    fetchJson("/api/claim", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        requestToken: event.data.token,
        saveLabel: "LLM conversation API",
      }),
    })
      .then(async () => {
        await refresh();
        setStatus("");
      })
      .catch((error) => setStatus(error.message, true));
  }

  window.addEventListener("message", listener);
  window.parent.postMessage(
    {
      powerboxRequest: {
        rpcId,
        query: [bootstrap.powerboxDescriptor],
        saveLabel: { defaultText: "LLM conversation API" },
      },
    },
    "*",
  );
}

connectButton.addEventListener("click", requestPowerbox);
disconnectButton.addEventListener("click", async () => {
  await fetchJson("/api/disconnect", { method: "POST" });
  await refresh();
});

term.onData((data) => {
  if (socket?.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ type: "input", data }));
  }
});

const resizeObserver = new ResizeObserver(sendResize);
resizeObserver.observe(terminalElement);
window.addEventListener("resize", sendResize);

refresh().catch((error) => {
  connectPanel.hidden = false;
  setStatus(error.message, true);
});
