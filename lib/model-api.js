const KEY_PATTERN = /^[\x21-\x7e]{1,4096}$/;

export function normalizeModelEndpoint(value) {
  if (typeof value !== "string" || value.length > 2048) throw new Error("invalid_endpoint");
  let url;
  try { url = new URL(value.trim()); } catch { throw new Error("invalid_endpoint"); }
  if (url.username || url.password || url.search || url.hash
      || !(url.protocol === "https:" || url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) {
    throw new Error("invalid_endpoint");
  }
  url.pathname = url.pathname.replace(/\/(?:models|chat\/completions|completions)\/?$/i, "").replace(/\/+$/, "") || "/";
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
