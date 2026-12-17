const KEY_PATTERN = /^[\x21-\x7e]{1,4096}$/;

export function normalizeModelEndpoint(value) {
  if (typeof value !== "string" || value.length > 2048) throw new Error("invalid_endpoint");
  let url;
  try { url = new URL(value.trim()); } catch { throw new Error("invalid_endpoint"); }
  if (url.username || url.password || url.search || url.hash
      || !(url.protocol === "https:" || url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) {
    throw new Error("invalid_endpoint");
  }
  url.pathname = url.pathname.replace(/\/(?:models|responses|chat\/completions|completions)\/?$/i, "").replace(/\/+$/, "") || "/";
  return url.toString().replace(/\/$/, "");
}

export function normalizeModelKey(value) {
  if (typeof value !== "string") throw new Error("invalid_key");
  const key = value.trim();
  if (!KEY_PATTERN.test(key)) throw new Error("invalid_key");
  return key;
}

export async function fetchModelList(endpointInput, keyInput, fetchImpl = globalThis.fetch, timeoutMs = 15_000) {
  const endpoint = normalizeModelEndpoint(endpointInput);
  const key = normalizeModelKey(keyInput);
  if (typeof fetchImpl !== "function") throw new Error("network_error");
  let response;
  try {
    response = await fetchImpl(`${endpoint}/models`, {
      method: "GET",
      headers: { Accept: "application/json", Authorization: `Bearer ${key}` },
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch {
    throw new Error("network_error");
  }
  if (response.status === 401 || response.status === 403) throw new Error("invalid_key");
  if (response.status === 404 || response.status === 405) throw new Error("unsupported_endpoint");
  if (!response.ok) throw new Error(response.status === 429 ? "rate_limited" : "server_error");
  let body;
  try { body = await response.json(); } catch { throw new Error("invalid_response"); }
  const entries = Array.isArray(body) ? body : Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : null;
  if (!entries) throw new Error("invalid_response");
  const models = [...new Set(entries.map(item => typeof item === "string" ? item : item?.id)
    .filter(id => typeof id === "string" && id.length > 0 && id.length <= 200 && !/[\u0000-\u001f\u007f]/.test(id)))].slice(0, 1000);
  return { endpoint, models, checkedAt: Date.now() };
}

export async function testModelResponse(endpointInput, keyInput, modelInput, fetchImpl = globalThis.fetch, timeoutMs = 30_000) {
  const endpoint = normalizeModelEndpoint(endpointInput);
  const key = normalizeModelKey(keyInput);
  const model = typeof modelInput === "string" ? modelInput.trim() : "";
  if (!model || model.length > 200 || /[\u0000-\u001f\u007f]/.test(model)) throw new Error("invalid_model");
  if (typeof fetchImpl !== "function") throw new Error("network_error");

  const startedAt = Date.now();
  const signal = AbortSignal.timeout(timeoutMs);
  let response;
  try {
    response = await fetchImpl(`${endpoint}/responses`, {
      method: "POST",
      headers: {
        Accept: "text/event-stream",
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        "OpenAI-Beta": "responses=v1",
        originator: "codex_cli_rs"
      },
      body: JSON.stringify({
        model,
        stream: true,
        store: false,
        instructions: "You are Codex, a coding assistant. Follow the user's instructions.",
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Reply with exactly: OK" }] }],
        tools: [],
        tool_choice: "auto",
        parallel_tool_calls: false,
        include: []
      }),
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      signal
    });
  } catch (error) {
    if (signal.aborted || error?.name === "TimeoutError") throw new Error("model_test_timeout");
    throw new Error("network_error");
  }

  if (response.status === 401) throw new Error("invalid_key");
  if (response.status === 403) throw new Error("model_forbidden");
  if (response.status === 402) throw new Error("model_quota_exceeded");
  if (response.status === 404 || response.status === 405) throw new Error("unsupported_responses");
  if (response.status === 400 || response.status === 422) throw new Error("response_failed");
  if (!response.ok) throw new Error(response.status === 429 ? "rate_limited" : "server_error");
  if (!response.body?.getReader) throw new Error("invalid_response");

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let dataLines = [];
  let completed = false;
  let hasOutput = false;
  let receivedBytes = 0;

  const hasText = item => item?.type === "message" && Array.isArray(item.content)
    && item.content.some(part => part?.type === "output_text" && typeof part.text === "string" && part.text.trim());

  function consumeEvent() {
    if (!dataLines.length) return;
    const raw = dataLines.join("\n");
    dataLines = [];
    if (raw === "[DONE]") return;
    let event;
    try { event = JSON.parse(raw); } catch { throw new Error("invalid_response"); }
    if (event?.type === "error" || event?.type === "response.failed") {
      const code = event.error?.code ?? event.response?.error?.code;
      if (code === "rate_limit_exceeded") throw new Error("rate_limited");
      if (code === "insufficient_quota") throw new Error("model_quota_exceeded");
      throw new Error("response_failed");
    }
    if (event?.type === "response.incomplete") throw new Error("response_incomplete");
    if (event?.type === "response.output_text.delta" && typeof event.delta === "string" && event.delta.trim()) hasOutput = true;
    if (event?.type === "response.output_item.done" && hasText(event.item)) hasOutput = true;
    if (event?.type === "response.completed") {
      if (event.response?.status && event.response.status !== "completed") throw new Error("response_failed");
      if (Array.isArray(event.response?.output) && event.response.output.some(hasText)) hasOutput = true;
      completed = true;
    }
  }

  try {
    while (!completed) {
      const { value, done } = await reader.read();
      if (done) {
        buffer += decoder.decode();
        break;
      }
      receivedBytes += value.byteLength;
      if (receivedBytes > 1024 * 1024) throw new Error("invalid_response");
      buffer += decoder.decode(value, { stream: true });
      let newline;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline).replace(/\r$/, "");
        buffer = buffer.slice(newline + 1);
        if (!line) consumeEvent();
        else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
        if (completed) break;
      }
    }
    if (!completed) {
      if (buffer.startsWith("data:")) dataLines.push(buffer.slice(5).trimStart());
      consumeEvent();
    }
  } catch (error) {
    if (signal.aborted || error?.name === "TimeoutError") throw new Error("model_test_timeout");
    if (["response_failed", "response_incomplete", "invalid_response", "rate_limited", "model_quota_exceeded"].includes(error?.message)) throw error;
    throw new Error("network_error");
  } finally {
    try { await reader.cancel(); } catch { /* The completed stream may already be closed. */ }
  }

  if (!completed) throw new Error("invalid_response");
  if (!hasOutput) throw new Error("model_test_empty");
  return { durationMs: Date.now() - startedAt };
}
