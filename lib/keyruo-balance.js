// Serialized by chrome.scripting. Only read the dashboard's rendered balance card.
export function readKeyRuoBalance({ site }) {
  if (location.origin !== site.origin) return { status: "unavailable" };
  if (/^\/(login|register|oauth)(\/|$)/.test(location.pathname)) return { status: "login_required" };
  if (!/^\/dashboard\/?$/.test(location.pathname)) return { status: "page_loading" };

  // The dashboard also displays USD costs. Match the label next to the amount.
  for (const label of document.querySelectorAll("#app .card p")) {
    if (!/^(?:账户|账号|当前|可用|帐户)?余额$|^(?:(?:account|current|available) )?balance$/i.test(label.textContent.trim())) continue;
    const amount = label.nextElementSibling?.textContent.trim();
    const match = amount?.match(/^\$\s*(-?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?)$/);
    if (!match) continue;
    const quota = Math.round(Number(match[1].replaceAll(",", "")) * 500_000);
    if (Number.isSafeInteger(quota)) return { status: "ready", quota };
  }
  return { status: "page_loading" };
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
