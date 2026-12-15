// Self-contained: also injected into the selected site's isolated extension world.
// Login credentials are used only for the account API, never for /v1/models.
export async function readModelApiAccount(options, direct) {
  const origin = options.origin;
  if (!direct && location.origin !== origin) throw new Error("model_site_tab_required");
  const sub2 = options.protocol.startsWith("sub2api") || ["openminds-claim", "jarvis-perks"].includes(options.protocol);
  const validId = value => /^(?:[1-9]\d*)$/.test(String(value ?? ""));
  let token = direct?.token ?? "";
  let userId = direct?.userId ?? options.expectedUserId;
  if (!direct) {
    try {
      const user = JSON.parse(localStorage.getItem("user") || localStorage.getItem("auth_user") || "null");
      userId ||= validId(user?.id) ? String(user.id) : undefined;
      token = sub2 ? localStorage.getItem("auth_token") || localStorage.getItem("access_token") || ""
        : typeof user?.access_token === "string" ? user.access_token : "";
    } catch { /* Cookie-authenticated New API pages may not have storage data. */ }
  }
  const headers = { Accept: "application/json" };
  if (token && /^[\x21-\x7e]{1,8192}$/.test(token)) headers.Authorization = `Bearer ${token}`;
  if (!sub2 && validId(userId)) headers["New-Api-User"] = String(userId);
  const request = async (path, method = "GET", authenticated = true) => {
    const response = await (direct?.fetch ?? globalThis.fetch)(`${origin}${path}`, {
      method, headers: authenticated ? headers : { Accept: "application/json" },
      credentials: direct ? "omit" : "include", cache: "no-store", redirect: "error",
      signal: AbortSignal.timeout(8_000)
    });
    if (!response.ok) throw new Error("model_account_unavailable");
    const body = await response.json();
    if (body?.success === false || typeof body?.code === "number" && body.code !== 0) throw new Error("model_account_unavailable");
    return body?.data ?? body;
  };
  const self = await request(sub2 ? "/api/v1/auth/me" : "/api/user/self");
  if (!validId(self?.id) || userId && String(self.id) !== String(userId)) throw new Error("model_account_unavailable");
  if (!sub2) headers["New-Api-User"] = String(self.id);
  const endpoints = [];
  try {
    const settings = await request(sub2 ? "/api/v1/settings/public" : "/api/status", "GET", false);
    const values = sub2 ? [settings.api_base_url, ...(Array.isArray(settings.custom_endpoints) ? settings.custom_endpoints.map(item => item?.endpoint) : [])]
      : [settings.server_address];
    for (const value of values) {
      if (typeof value !== "string" || !value.trim()) continue;
      try {
        const url = new URL(value.trim());
        if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) continue;
        const base = url.toString().replace(/\/+$/, "");
        endpoints.push(url.pathname === "/" ? `${base}/v1` : base);
      } catch { /* Ignore invalid advertised endpoints. */ }
    }
  } catch { /* Same-origin /v1 is a fallback when public settings are unavailable. */ }
  endpoints.push(`${origin}/v1`);
  const keys = [];
  const seen = new Set();
  const usable = key => typeof key === "string" && /^[\x21-\x7e]{8,4096}$/.test(key.trim()) && !/[*•●…]|\.{3,}/.test(key);
  // Detection is deliberately bounded; it does not modify or create tokens.
  for (let page = 1; page <= 4; page++) {
    const payload = await request(sub2 ? `/api/v1/keys?page=${page}&page_size=50` : `/api/token/?p=${page}&size=50`);
    const items = Array.isArray(payload) ? payload : payload?.items;
    if (!Array.isArray(items)) throw new Error("model_account_unavailable");
    let added = 0;
    for (const item of items) {
      if (!validId(item?.id) || seen.has(String(item.id))) continue;
      seen.add(String(item.id));
      added++;
      if (sub2 ? item.status != null && !["active", 1].includes(item.status) : item.status != null && item.status !== 1) continue;
      if (item.user_id != null && String(item.user_id) !== String(self.id)) continue;
      if (typeof item.expired_time === "number" && item.expired_time > 0 && item.expired_time * 1000 <= Date.now()) continue;
      if (item.expires_at && Number.isFinite(Date.parse(item.expires_at)) && Date.parse(item.expires_at) <= Date.now()) continue;
      let key = item.key;
      // New API's POST reveal endpoint reads an existing secret; it is not token creation.
      if (!sub2 && !usable(key)) {
        try { key = (await request(`/api/token/${item.id}/key`, "POST"))?.key; } catch { continue; }
      }
      if (sub2 && !usable(key)) {
        try {
          const detail = await request(`/api/v1/keys/${item.id}`);
          key = detail?.key;
          if (detail?.user_id != null && String(detail.user_id) !== String(self.id)) continue;
        } catch { continue; }
      }
      if (!usable(key)) continue;
      key = key.trim();
      if (!sub2 && !key.startsWith("sk-")) key = `sk-${key}`;
      keys.push({ key, name: typeof item.name === "string" && item.name !== key ? item.name.slice(0, 100) : `#${item.id}` });
    }
    if (!added || !items.length || !Array.isArray(payload) && (Number.isFinite(payload.total) && page * 50 >= payload.total || Number.isFinite(payload.pages) && page >= payload.pages)) break;
  }
  return { keys, endpoints: [...new Set(endpoints)].slice(0, 8) };
}
