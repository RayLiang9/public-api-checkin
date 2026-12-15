// The optional second argument is supplied only by the extension worker, never via executeScript.
export async function readKeyRuoBalance({ site, identityOnly, extractCredential, includeUsage }, direct) {
  if (!direct && location.origin !== site.origin) return { status: "unavailable" };
  try {
    const token = direct ? direct.token : localStorage.getItem("auth_token");
    if (!token) return { status: "login_required" };
    const response = await (direct?.fetch ?? fetch)(`${site.origin}/api/v1/auth/me`, {
      method: "GET",
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      cache: "no-store",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
        "X-User-UI-Request": "1"
      }
    });
    if (response.status === 401 || response.status === 403) return { status: "login_required" };
    if (!response.ok) return { status: "unavailable" };
    const result = await response.json();
    if ([401, 403].includes(result?.code)) return { status: "login_required" };
    const user = result?.code === 0 ? result.data : null;
    const balance = user?.balance;
    if (!user || !/^[1-9]\d*$/.test(String(user.id)) || !Number.isSafeInteger(Number(user.id))) {
      return { status: "unavailable" };
    }
    if (direct?.userId && String(user.id) !== direct.userId) return { status: "account_changed" };
    const account = {
      id: String(user.id),
      username: [user.username, user.display_name, user.nickname, user.email]
        .map(value => typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 80) : "")
        .find(Boolean) || ""
    };
    if (identityOnly) return {
      status: "ready", account,
      ...(!direct && extractCredential && token ? { detectedCredential: { kind: "accessToken", token } } : {})
    };
    if (!Number.isFinite(balance) || balance < 0) return { status: "unavailable" };
    const quota = Math.round(balance * 500_000);
    if (!Number.isSafeInteger(quota)) return { status: "unavailable" };
    let dailyUsage = null;
    if (includeUsage) {
      const checkedAt = Date.now();
      const day = new Date(checkedAt + 8 * 3_600_000).toISOString().slice(0, 10);
      dailyUsage = { day, checkedAt, quota: null };
      try {
        const usageResponse = await (direct?.fetch ?? fetch)(`${site.origin}/api/v1/usage/stats?start_date=${day}&end_date=${day}&timezone=Asia%2FShanghai`, {
          method: "GET", credentials: "omit", redirect: "error", cache: "no-store",
          signal: AbortSignal.timeout(15_000),
          headers: { Accept: "application/json", Authorization: `Bearer ${token}`, "X-User-UI-Request": "1" }
        });
        const usage = usageResponse.ok ? await usageResponse.json() : null;
        const cost = usage?.code === 0 ? usage.data?.total_actual_cost : null;
        const amount = typeof cost === "number" ? cost
          : typeof cost === "string" && /^\d+(?:\.\d+)?$/.test(cost) ? Number(cost) : null;
        const spent = amount !== null && amount >= 0 ? Math.round(amount * 500_000) : null;
        if (Number.isSafeInteger(spent)) dailyUsage.quota = spent;
      } catch { /* Balance remains usable when usage statistics are unavailable. */ }
    }
    return {
      status: "ready",
      quota,
      ...(includeUsage ? { dailyUsage } : {}),
      ...(!direct && extractCredential ? { detectedCredential: { kind: "accessToken", token } } : {}),
      account
    };
  } catch {
    return { status: "unavailable" };
  }
}

// Runs in the KEY RUO page's main world so its stored auth token and same-origin
// request headers match the site's own redeem form. Never return the code.
export async function redeemKeyRuoCode({ site, code }) {
  if (location.origin !== site.origin) return { status: "unavailable" };
  if (/^\/(login|register|oauth)(\/|$)/.test(location.pathname)) return { status: "login_required" };
  if (!/^\/redeem\/?$/.test(location.pathname)) return { status: "page_loading" };

  let token = localStorage.getItem("auth_token");
  if (!token) return { status: "login_required" };
  if (typeof code !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(code)) return { status: "invalid_code" };

  try {
    const submit = accessToken => fetch("/api/v1/redeem", {
      method: "POST",
      credentials: "include",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
        "X-User-UI-Request": "1"
      },
      body: JSON.stringify({ code })
    });
    let response = await submit(token);
    if (response.status === 401) {
      const refreshToken = localStorage.getItem("refresh_token");
      if (refreshToken) {
        const refreshed = await fetch("/api/v1/auth/refresh", {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ refresh_token: refreshToken })
        });
        const refreshResult = await refreshed.json();
        const auth = refreshResult?.data;
        if (refreshed.ok && refreshResult?.code === 0 && typeof auth?.access_token === "string") {
          token = auth.access_token;
          localStorage.setItem("auth_token", token);
          if (typeof auth.refresh_token === "string" && auth.refresh_token) localStorage.setItem("refresh_token", auth.refresh_token);
          if (typeof auth.expires_in === "number" && auth.expires_in > 0) {
            localStorage.setItem("token_expires_at", String(Date.now() + auth.expires_in * 1000));
          }
          response = await submit(token);
        }
      }
    }
    const result = await response.json();
    if (response.ok && result?.code === 0) return { status: "redeemed" };
    const message = typeof result?.detail === "string" ? result.detail
      : typeof result?.message === "string" ? result.message : "";
    if (/已.{0,3}(?:使用|兑换)|已经.{0,3}(?:使用|兑换)|already used|already redeemed/i.test(message)) return { status: "already_redeemed" };
    return { status: "failed" };
  } catch {
    return { status: "failed" };
  }
}
