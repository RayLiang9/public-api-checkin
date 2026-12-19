// This function is serialized by chrome.scripting; keep every dependency inside it.
// Only a direct worker call supplies the second argument. Manual tokens never enter a page.
export async function checkinInPage(options = {}, direct) {
  const site = {
    id: options.site?.id || "anyrouter",
    name: options.site?.name || "AnyRouter",
    origin: options.site?.origin || "https://anyrouter.top",
    protocol: options.site?.protocol || "newapi",
    resetHour: Number.isInteger(options.site?.resetHour) ? options.site.resetHour : 0,
    botUsername: typeof options.site?.botUsername === "string" ? options.site.botUsername : "",
    botTitlePattern: typeof options.site?.botTitlePattern === "string" ? options.site.botTitlePattern : "",
    buttonText: typeof options.site?.buttonText === "string" ? options.site.buttonText : "每日签到",
    triggerCommand: typeof options.site?.triggerCommand === "string" ? options.site.triggerCommand : "/start"
  };
  const origin = site.origin;
  let attemptedUserId = null;
  let hadSessionCookie = false;
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const getDay = (ms = Date.now()) => new Date(ms + (8 - site.resetHour) * 3_600_000).toISOString().slice(0, 10);
  const clean = (value, limit = 240) => typeof value === "string"
    ? value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, limit) : "";
  const validId = value => /^\d+$/.test(String(value)) && Number.isSafeInteger(Number(value)) && Number(value) > 0;
  const quota = value => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
  const usdValue = value => {
    if (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value.trim())) value = Number(value.trim());
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
  };
  const usdToQuota = value => {
    const amount = usdValue(value);
    return amount === null ? null : Math.round(amount * 500_000);
  };
  const defaultUserLabel = typeof options.defaultUserLabel === "string" && options.defaultUserLabel.trim()
    ? options.defaultUserLabel.trim() : `${site.name} 用户`;
  const siteParams = { siteId: site.id };
  let accountCredential = null;
  const makeResult = (status, message, extra = {}) => ({
    status, message: clean(message), retryable: false, day: getDay(), attemptedUserId, hadSessionCookie, ...extra,
    ...(!direct && options.extractCredential && accountCredential?.()
      ? { detectedCredential: { kind: "accessToken", token: accountCredential() } } : {})
  });
  const hasCookie = name => {
    try {
      for (const part of String(document.cookie || "").split(";")) {
        const index = part.indexOf("=");
        if (index < 0) continue;
        if (part.slice(0, index).trim() !== name) continue;
        const value = part.slice(index + 1).trim();
        return Boolean(value && value !== "0" && value !== "false");
      }
    } catch { /* Ignore restricted cookie reads. */ }
    return false;
  };
  const readStoredUserId = key => {
    try {
      const parsed = JSON.parse(localStorage.getItem(key) || "null");
      return validId(parsed?.id) ? String(parsed.id) : null;
    } catch { return null; }
  };
  const withLock = (lockName, callback) => {
    try {
      if (typeof navigator !== "undefined" && typeof navigator.locks?.request === "function") {
        return navigator.locks.request(lockName, { mode: "exclusive" }, callback);
      }
    } catch { /* Fall back to direct execution when Web Locks is unavailable. */ }
    return callback();
  };
  const isAuthMessage = message => /未登录|请.{0,3}登录|登录.{0,6}(过期|失效)|会话.{0,6}(过期|失效)|身份.{0,4}(无效|验证)|无权|access denied|unauthori[sz]ed|not logged|login required|session expired|invalid.{0,12}(session|user|token|auth)/i.test(message);
  const isWrongCredentialsMessage = message => /用户名或密码错误|密码错误|账号或密码|密码不正确|用户不存在|invalid.{0,12}(username|password|credential)|incorrect.{0,12}password|wrong.{0,12}password/i.test(message);
  const alreadyMessage = message => /(?:今日|今天|本轮)?(?:已经|已)(?:经)?(?:完成)?(?:签到|领取)|重复签到|明天.{0,8}再(?:来|领)|already\s+(?:been\s+)?(?:checked[ -]?in|signed[ -]?in|claimed)|already.{0,20}(?:check.?in|sign.?in|claim)/i.test(message);
  const disabledMessage = message => /签到.{0,8}(未启用|未开启|已关闭|已暂停|不可用)|check.?in.{0,20}(disabled|not enabled|paused)/i.test(message);
  const verificationMessage = message => /验证码|人机|浏览器验证|captcha|challenge|验证失败|安全验证|security check|turnstile|just a moment|checking your browser/i.test(message);

  if (!direct) {
    if (location.origin !== origin) {
      return makeResult("interface_changed", `请在 ${site.name} 页面运行签到。`, { messageKey: "res.wrongOrigin", messageParams: siteParams });
    }
    const bodyText = clean(document.body?.innerText ?? "", 800);
    const htmlText = document.documentElement?.innerHTML ?? "";
    const mounted = Boolean(document.querySelector("#root, #app, #claim, #btn, #page-chats, #auth-pages, #column-center, #MiddleColumn"));
    if (!mounted && (!bodyText || /arg1|acw_sc__v2|cf-browser-verification|challenge-platform/i.test(htmlText))) {
      return makeResult("page_loading", `正在等待 ${site.name} 页面加载。`, { retryable: true, messageKey: "res.pageLoading", messageParams: siteParams });
    }
    if (verificationMessage(bodyText) && !mounted) {
      return makeResult("verification_required", `请打开 ${site.name} 完成网页验证，再点击「签到或核对」。`, { retryable: true, messageKey: "res.verificationRequired", messageParams: siteParams });
    }
  }

  if (site.protocol === "openminds-claim" || site.protocol === "jarvis-perks") {
    const jarvis = site.protocol === "jarvis-perks";
    const path = jarvis ? "/perks" : "/claim";
    const loading = () => makeResult("page_loading", "正在等待领取页加载。", {
      retryable: true, messageKey: "res.pageLoading", messageParams: siteParams
    });
    const login = () => makeResult("login_required", `请先登录 ${site.name}。`, {
      messageKey: "res.openSiteToLogin", messageParams: siteParams
    });
    if (/^\/(login|register|reset|oauth|setup)(\/|$)/.test(location.pathname)) return login();
    if (location.pathname.replace(/\/$/, "") !== `/custom${path}`) return loading();
    const frame = document.querySelector("iframe.custom-embed-frame");
    const page = frame?.contentDocument;
    if (!page || page.location.origin !== origin || page.location.pathname !== `${path}/`) return loading();
    const text = selector => page.querySelector(selector)?.textContent.trim() || "";
    const message = () => text(jarvis ? "#hello .err" : "#m1");
    if (isAuthMessage(message())) return login();
    if (message()) return makeResult("server_error", "无法读取签到状态。", {
      retryable: true, messageKey: "res.statusReadFailed"
    });
    const button = page.querySelector(jarvis ? "button#cib" : "button#b1");
    const status = () => text(jarvis ? "#ciamt" : "#avail");
    if (!button || !status() || status() === "—") return loading();

    // The claim page clears its query with replaceState, but the parent keeps the original iframe src.
    const source = new URL(frame.src || page.location.pathname, origin);
    if (source.origin !== origin || source.pathname !== page.location.pathname) return loading();
    const query = new URLSearchParams(page.location.search);
    if (jarvis && (source.searchParams.get("demo") === "1" || query.get("demo") === "1"
        || /演示模式|账号已停用/.test(text("#hello")))) {
      return makeResult("disabled", "当前不可签到。", { messageKey: "res.notCheckinEligible" });
    }
    const ids = [
      source.searchParams.get("user_id"),
      query.get("user_id"),
      readStoredUserId("auth_user")
    ].filter(validId);
    const [id] = ids;
    if (!id) return makeResult("interface_changed", "无法识别当前账号。", {
      retryable: true, messageKey: "res.accountUnavailable", messageParams: siteParams
    });
    if (ids.some(value => value !== id) || options.expectedAccountId && id !== options.expectedAccountId) return makeResult("account_changed", "账号登录状态发生变化。", {
      retryable: true, messageKey: "res.accountChanged"
    });
    attemptedUserId = id;
    const profileName = user => [user?.username, user?.display_name, user?.nickname, user?.email]
      .map(value => clean(value, 80)).find(Boolean) || "";
    let username = "";
    let profileToken = "";
    try {
      const stored = JSON.parse(localStorage.getItem("auth_user") || "null");
      if (String(stored?.id) === id) username = profileName(stored);
      profileToken = localStorage.getItem("auth_token") || "";
    } catch { /* The embedded page can identify the account without a stored profile. */ }
    if (profileToken) {
      try {
        const response = await fetch(`${origin}/api/v1/auth/me`, {
          method: "GET", credentials: "omit", redirect: "error", cache: "no-store",
          signal: AbortSignal.timeout(10_000),
          headers: { Accept: "application/json", Authorization: `Bearer ${profileToken}` }
        });
        const profile = response.ok ? JSON.parse(await response.text()) : null;
        if (profile?.code === 0 && validId(profile.data?.id)) {
          if (String(profile.data.id) !== id) return makeResult("account_changed", "账号登录状态发生变化。", {
            retryable: true, messageKey: "res.accountChanged"
          });
          username = profileName(profile.data) || username;
        }
      } catch { /* A profile lookup failure must not invalidate the embedded claim page. */ }
    }
    const account = { id, username: username || `${site.name} #${id}` };
    if (options.identityOnly) return { status: "ready", account, webBearer: false };
    accountCredential = () => {
      try { return localStorage.getItem("auth_token") || ""; } catch { return ""; }
    };
    if (jarvis) {
      // The header separates available, frozen and total balances. Perks shows only rewards and usage.
      const label = [...document.querySelectorAll("header span")].find(el =>
        /^(可用余额|可用餘額|Available balance)$/i.test(el.textContent.trim()));
      const amount = (label?.nextElementSibling ?? document.querySelector("header span.text-primary-700"))?.textContent.trim();
      const balanceQuota = /^\$\d+\.\d{2}$/.test(amount) ? usdToQuota(Number(amount.slice(1))) : null;
      const initial = { account, balanceQuota };
      if (options.operation === "probe") {
        if (balanceQuota === null) return makeResult("interface_changed", "无法读取可用余额。", {
          account, messageKey: "res.formatChanged"
        });
        return makeResult("ready", "已刷新当前账号的额度。", { ...initial, messageKey: "res.balanceRefreshed" });
      }
      const day = getDay();
      const claimed = () => button.disabled && button.textContent.trim() === "今天已签到";
      if (claimed()) return makeResult("already", "今日已签到。", {
        ...initial, serverCheckedIn: true, noBalanceFeed: balanceQuota === null, messageKey: "res.alreadyCheckedIn"
      });
      if (options.completed?.[id] === day) return makeResult("already", "该账号今天已完成签到。", {
        ...initial, cached: true, messageKey: "res.alreadyCachedToday"
      });
      if (button.disabled || !/^\$\d+(?:\.\d+)?$/.test(status()) || button.textContent.trim() !== `签到领取 ${status()}`) {
        return makeResult("interface_changed", "无法确认领取状态。", { ...initial, messageKey: "res.formatChanged" });
      }
      const balanceBeforeAt = Date.now();
      button.click();
      // Only the receipt reports the actual award. The offer can be reduced to zero by the cap.
      for (let attempt = 0; attempt < 30; attempt++) {
        await sleep(400);
        if (frame.contentDocument !== page || frame.src !== source.href) break;
        const receipt = text("#cim");
        if (isAuthMessage(receipt)) return login();
        const paid = receipt.match(/^签到成功，\$(\d+(?:\.\d+)?)\s*已到账/);
        const capped = /^签到攒下的额度已到 .*上限.*今天签到不加额度/.test(receipt);
        if (paid || capped) return makeResult("success", "签到成功。", {
          account, day, serverCheckedIn: true, posted: true, balanceBeforeAt, balanceBeforeQuota: balanceQuota,
          rewardQuota: capped ? 0 : usdToQuota(Number(paid[1])), messageKey: "res.checkinSuccess"
        });
        if (claimed() || /^(?:今天|今日)已(?:经)?签到/.test(receipt)) return makeResult("already", "今日已签到。", {
          account, day, serverCheckedIn: true, noBalanceFeed: true, messageKey: "res.alreadyCheckedIn"
        });
        if (page.querySelector("#cim .err") || message()) break;
      }
      return makeResult("failure", "网站未确认签到成功。", { account, messageKey: "res.checkinNotConfirmed" });
    }
    const claimed = () => /^今日额度已补满\s*\$/.test(status()) && button?.disabled && text("#b1") === "明天再来";
    const balance = () => {
      // Only the daily and permanent balances are spendable. Exclude unclaimed rewards.
      const amounts = ["c-d", "c-p"].map(part => text(`#bal .lg .${part} + b`));
      if (!amounts.every(value => /^\$\d+\.\d{2}$/.test(value))) return null;
      return usdToQuota(Number(amounts[0].slice(1)) + Number(amounts[1].slice(1)));
    };
    const initial = { account, balanceQuota: balance() };
    if (claimed()) {
      const amount = status().match(/今天补了\s*\$([\d.]+)/)?.[1];
      return makeResult("already", "今日已签到。", {
        ...initial, serverCheckedIn: true, rewardQuota: usdToQuota(Number(amount)), messageKey: "res.alreadyCheckedIn"
      });
    }
    if (status() === "余额已满") return makeResult("ready", "余额已满，使用后可再领取。", {
      ...initial, retryable: true, messageKey: "res.balanceFull"
    });
    if (status() === "暂停中") return makeResult("disabled", "网站暂停领取。", { ...initial, messageKey: "res.checkinDisabled" });
    const available = status().match(/^可领\s*\$(\d+\.\d{2})$/);
    if (!available || Number(available[1]) < 0.01 || button.disabled || text("#b1") !== "领取") {
      return makeResult("interface_changed", "无法确认领取状态。", { ...initial, messageKey: "res.formatChanged" });
    }
    if (options.operation === "probe") return makeResult("ready", "已刷新当前账号的额度。", {
      ...initial, messageKey: "res.balanceRefreshed"
    });
    if (!options.force && options.completed?.[id] === getDay()) return makeResult("already", "该账号今天已完成签到。", {
      ...initial, cached: true, messageKey: "res.alreadyCachedToday"
    });
    const balanceBeforeAt = Date.now();
    button.click();
    // The page refreshes status asynchronously after showing the receipt.
    for (let attempt = 0; attempt < 30; attempt++) {
      await sleep(400);
      if (frame.contentDocument !== page) break;
      if (isAuthMessage(message())) return login();
      if (claimed()) {
        const receipt = message().match(/^已到账\s*\$(\d+\.\d{2})/);
        const balanceQuota = balance();
        return makeResult(receipt ? "success" : "already", "今日已签到。", {
          account, posted: Boolean(receipt), serverCheckedIn: true, balanceBeforeAt,
          balanceBeforeQuota: initial.balanceQuota, balanceQuota, balanceFresh: balanceQuota !== null,
          rewardQuota: usdToQuota(Number(receipt?.[1])),
          messageKey: receipt ? "res.checkinSuccess" : "res.alreadyCheckedIn"
        });
      }
      if (page.querySelector("#m1 .bad")) break;
    }
    return makeResult("failure", "网站未确认签到成功。", {
      account, retryable: true, messageKey: "res.checkinNotConfirmed"
    });
  }

  // ============================================================================
  // Protocol Family D: Telegram Web Bot Check-in (KEY RUO / @keyruobot)
  // ============================================================================
  if (site.protocol === "telegram-bot-checkin") {
    const readTelegramAccount = () => {
      try {
        const auth = JSON.parse(localStorage.getItem("user_auth") || "null");
        if (validId(auth?.id)) return { id: String(auth.id), username: `tg_${auth.id}` };
        const acc = JSON.parse(localStorage.getItem("account1") || "null");
        if (validId(acc?.userId)) return { id: String(acc.userId), username: `tg_${acc.userId}` };
        const globalState = JSON.parse(localStorage.getItem("tt-global-state") || "null");
        if (validId(globalState?.currentUserId)) return { id: String(globalState.currentUserId), username: `tg_${globalState.currentUserId}` };
      } catch { /* Ignore Telegram storage read errors. */ }
      return null;
    };

    const tgAccount = readTelegramAccount();
    attemptedUserId = tgAccount?.id ?? null;
    hadSessionCookie = Boolean(tgAccount);
    const hasAuthUi = Boolean(
      document.querySelector("#auth-pages, .page-signQR, .page-sign, #auth-qr-form, #auth-phone-number-form, .AuthQrCode")
    );
    const hasAuthBodyClass = Boolean(document.body?.classList?.contains?.("has-auth-pages"));
    if (!tgAccount) {
      if (hasAuthUi || hasAuthBodyClass) {
        return makeResult("login_required", `请先在此浏览器登录 ${site.name}，登录后请手动签到。`, {
          retryable: true, messageKey: "res.loginFirst", messageParams: siteParams
        });
      }
      return makeResult("page_loading", `正在等待 ${site.name} 页面加载。`, {
        retryable: true, messageKey: "res.pageLoading", messageParams: siteParams
      });
    }

    const pageChats = document.querySelector("#page-chats");
    if (pageChats && pageChats.style?.display === "none") {
      return makeResult("page_loading", `正在等待 ${site.name} 页面加载。`, {
        retryable: true, messageKey: "res.pageLoading", messageParams: siteParams
      });
    }

    const botUsername = clean(site.botUsername || "keyruobot", 64).replace(/^@/, "").toLowerCase();
    const botTitleRegex = new RegExp(site.botTitlePattern || botUsername.replace(/bot$/i, "") || "keyruo", "i");
    const buttonText = site.buttonText || "每日签到";
    const escapedButton = buttonText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const buttonRegex = new RegExp(escapedButton, "i");
    const chatRoot = document.querySelector("#column-center .chat.active, #column-center .chat, #MiddleColumn .MessageList, #MiddleColumn .messages-container, #MiddleColumn");
    const currentHash = String(location.hash || "").toLowerCase();

    if (!chatRoot) {
      if (botUsername && !currentHash.includes(`@${botUsername}`) && !/^#-?\d+/.test(currentHash)) {
        try { location.hash = `#@${botUsername}`; } catch { /* Ignore restricted hash writes. */ }
      }
      return makeResult("page_loading", `正在等待 ${site.name} 页面加载。`, {
        retryable: true, messageKey: "res.pageLoading", messageParams: siteParams
      });
    }

    const headerEl = document.querySelector("#column-center .chat-info .peer-title, #MiddleColumn .ChatInfo .title, #MiddleColumn .middle-header .fullName, .chat-info .peer-title");
    const headerTitle = clean(headerEl?.textContent ?? "", 120);
    if (headerTitle && !botTitleRegex.test(headerTitle) && !headerTitle.toLowerCase().includes(botUsername)) {
      if (botUsername && !currentHash.includes(`@${botUsername}`)) {
        try { location.hash = `#@${botUsername}`; } catch { /* Ignore restricted hash writes. */ }
      }
      return makeResult("page_loading", `正在等待 ${site.name} 页面加载。`, {
        retryable: true, messageKey: "res.pageLoading", messageParams: siteParams
      });
    }

    const queryAll = (root, selector) => {
      try { return [...(root?.querySelectorAll?.(selector) ?? [])]; } catch { return []; }
    };
    const getIncomingBubbles = () => queryAll(chatRoot, ".bubble:not(.is-out), .Message:not(.own)");
    const getBubbleId = el => clean(el?.getAttribute?.("data-mid") || el?.getAttribute?.("data-message-id") || "", 60);
    const getBubbleText = el => clean(el?.innerText ?? el?.textContent ?? "", 600);
    const isBotSuccessText = text => /签到成功|领取成功|打卡成功/i.test(text);
    const isBotAlreadyText = text => alreadyMessage(text) || /今日已签|今天已签|已经签过|重复签到|明天再来/i.test(text);
    const isRulesMenuBubble = text => /活动玩法|新人礼包|阶梯奖励|怎么用|每天签到\s*[+＋]\s*\d+/i.test(text);
    const parseBotPoints = text => {
      const normalized = text.normalize("NFKC").replace(/(\d),(?=\d{3}(?:\D|$))/g, "$1");
      const rewardMatch = normalized.match(/(?:\+|(?:奖励|获得|获赠)了?\s*:?)\s*(\d+(?:\.\d+)?)\s*(?:积分|分)/)
        ?? normalized.match(/(?:积分\s*:?\s*\+|(?:奖励|获得|增加)了?\s*积分\s*:?)\s*(\d+(?:\.\d+)?)/);
      const balanceMatch = normalized.match(/(?:当前积分|总积分|剩余积分|积分余额|可用积分|我的积分|现有积分|你的积分)\s*[:为]?\s*(\d+(?:\.\d+)?)/)
        ?? normalized.match(/余额\s*[:为]?\s*(\d+(?:\.\d+)?)\s*积分/)
        ?? normalized.match(/(?:^|[!,。]\s*)积分\s*:\s*(\d+(?:\.\d+)?)/);
      return {
        rewardQuota: rewardMatch ? usdToQuota(Number(rewardMatch[1])) : null,
        balanceQuota: balanceMatch ? usdToQuota(Number(balanceMatch[1])) : null
      };
    };
    const parseRedeemCode = text => {
      const normalized = text.normalize("NFKC");
      const match = normalized.match(/(?:你的\s*)?(?:\d+(?:\.\d+)?\s*积分\s*)?兑换码\s*[:：]?\s*([A-Za-z0-9_-]{8,128})(?![A-Za-z0-9_-])/i);
      return match?.[1] ?? null;
    };
    const today = getDay();
    const isBubbleToday = el => {
      const tsAttr = el?.getAttribute?.("data-timestamp");
      if (tsAttr && /^\d+$/.test(tsAttr)) {
        const ms = Number(tsAttr) > 1e12 ? Number(tsAttr) : Number(tsAttr) * 1000;
        return getDay(ms) === today;
      }
      const dateAttr = el?.getAttribute?.("data-date") || el?.closest?.("[data-date]")?.getAttribute?.("data-date");
      if (dateAttr && /^\d{4}-\d{2}-\d{2}$/.test(dateAttr)) return dateAttr === today;
      const group = el?.closest?.(".bubbles-date-group, .message-date-group");
      const groupHeader = clean(group?.querySelector?.(".service-msg, .sticky-date")?.textContent ?? "", 60);
      if (groupHeader && /^(?:today|今天)$/i.test(groupHeader)) return true;
      return false;
    };
    const findCheckinButton = () => queryAll(chatRoot, ".reply-markup-button, .InlineButtons button, button")
      .reverse()
      .find(el => !el.disabled && buttonRegex.test(clean(el.textContent ?? "", 120))) ?? null;
    const findStartButton = () => queryAll(chatRoot, ".chat-input-control-button, .bot-start-button, button")
      .find(el => !el.disabled && /^(?:start|开始|重新开始)$/i.test(clean(el.textContent ?? "", 40))) ?? null;
    const readToastText = () => {
      const nodes = queryAll(document, ".toasts-container .toast.is-visible, .toast.is-visible, .Notification, .popup-peer .popup-description, .modal-dialog .modal-content");
      return clean(nodes.map(el => el.innerText ?? el.textContent ?? "").filter(Boolean).join(" "), 240);
    };

    const initialBubbles = getIncomingBubbles();
    if (!initialBubbles.length && !findCheckinButton() && !findStartButton()) {
      return makeResult("page_loading", `正在等待 ${site.name} 页面加载。`, {
        retryable: true, messageKey: "res.pageLoading", messageParams: siteParams
      });
    }

    let latestBalanceQuota = null;
    let todayConfirmed = false;
    let todayRewardQuota = null;
    let todayRedeemCode = null;
    for (const bubble of [...initialBubbles].reverse()) {
      if (!isBubbleToday(bubble)) continue;
      const text = getBubbleText(bubble);
      if (!text) continue;
      const parsed = parseBotPoints(text);
      const menu = isRulesMenuBubble(text);
      const success = !menu && isBotSuccessText(text);
      if (!todayConfirmed || success) latestBalanceQuota ??= parsed.balanceQuota;
      if (menu || !(success || isBotAlreadyText(text))) continue;
      todayConfirmed = true;
      todayRewardQuota ??= parsed.rewardQuota;
      todayRedeemCode ??= parseRedeemCode(text);
      // An earlier balance predates the award. A later "already checked in" can omit the amount.
      if (success) break;
    }
    if (todayConfirmed && !todayRedeemCode) {
      todayRedeemCode = [...initialBubbles].reverse()
        .filter(isBubbleToday)
        .map(bubble => parseRedeemCode(getBubbleText(bubble)))
        .find(Boolean) ?? null;
    }

    if (todayConfirmed) {
      return makeResult("already", "今日已签到。", {
        account: tgAccount,
        balanceQuota: latestBalanceQuota,
        balanceCheckedAt: Date.now(),
        rewardQuota: todayRewardQuota,
        redeemCode: todayRedeemCode,
        serverCheckedIn: true,
        noBalanceFeed: latestBalanceQuota === null,
        day: today,
        messageKey: "res.alreadyCheckedIn"
      });
    }

    if (options.operation === "probe") {
      return makeResult("ready", "已刷新当前账号的额度。", {
        account: tgAccount,
        balanceQuota: latestBalanceQuota,
        balanceCheckedAt: Date.now(),
        noBalanceFeed: latestBalanceQuota === null,
        messageKey: "res.balanceRefreshed"
      });
    }

    if (!options.force && options.completed?.[tgAccount.id] === today) {
      return makeResult("already", "该账号今天已完成签到，无需重复请求。", {
        account: tgAccount,
        balanceQuota: latestBalanceQuota,
        balanceCheckedAt: Date.now(),
        cached: true,
        noBalanceFeed: latestBalanceQuota === null,
        messageKey: "res.alreadyCachedToday"
      });
    }

    let checkinBtn = findCheckinButton();
    if (!checkinBtn) {
      const startBtn = findStartButton();
      if (startBtn) {
        startBtn.click();
      } else {
        const composer = document.querySelector(".input-message-input[contenteditable=\"true\"], #editable-message-text");
        if (composer) {
          composer.focus?.();
          composer.textContent = site.triggerCommand || "/start";
          composer.dispatchEvent?.(new Event("input", { bubbles: true }));
          const sendBtn = document.querySelector(".btn-send, button.send, .send.main-button");
          if (sendBtn && !sendBtn.disabled) sendBtn.click();
          else composer.dispatchEvent?.(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true }));
        }
      }
      for (let wait = 0; wait < 15 && !checkinBtn; wait++) {
        await sleep(400);
        checkinBtn = findCheckinButton();
      }
    }

    if (!checkinBtn) {
      return makeResult("interface_changed", `未在 ${site.name} 机器人聊天中找到签到按钮，请打开 Telegram 聊天发送 /start 后重试。`, {
        account: tgAccount,
        balanceQuota: latestBalanceQuota,
        noBalanceFeed: latestBalanceQuota === null,
        messageKey: "res.telegramButtonNotFound",
        messageParams: siteParams
      });
    }

    const beforeBubbles = getIncomingBubbles();
    const beforeCount = beforeBubbles.length;
    const beforeLast = beforeBubbles.at(-1);
    const beforeLastId = getBubbleId(beforeLast);
    const beforeLastText = getBubbleText(beforeLast);
    const beforeToast = readToastText();

    checkinBtn.click();

    let replyText = "";
    for (let wait = 0; wait < 28; wait++) {
      await sleep(350);
      const toastNow = readToastText();
      if (toastNow && toastNow !== beforeToast) {
        replyText = toastNow;
        break;
      }
      const nowBubbles = getIncomingBubbles();
      if (nowBubbles.length > beforeCount) {
        const fresh = nowBubbles.slice(beforeCount).reverse().find(el => {
          const text = getBubbleText(el);
          return text && !isRulesMenuBubble(text);
        });
        if (fresh) {
          replyText = getBubbleText(fresh);
          break;
        }
      } else if (nowBubbles.length > 0) {
        const last = nowBubbles.at(-1);
        const lastId = getBubbleId(last);
        const lastText = getBubbleText(last);
        if (lastText && !isRulesMenuBubble(lastText) && ((lastId && lastId !== beforeLastId) || lastText !== beforeLastText)) {
          replyText = lastText;
          break;
        }
      }
    }

    if (!replyText) {
      return makeResult("network_error", `已点击 ${site.name} 机器人签到按钮，暂未收到回复，请稍后手动重试。`, {
        account: tgAccount,
        balanceQuota: latestBalanceQuota,
        noBalanceFeed: latestBalanceQuota === null,
        retryable: true,
        messageKey: "res.telegramNoReply",
        messageParams: siteParams
      });
    }

    const parsedReply = parseBotPoints(replyText);
    const redeemCode = isBotSuccessText(replyText) || isBotAlreadyText(replyText) ? parseRedeemCode(replyText) : null;
    const finalBalance = parsedReply.balanceQuota;
    const observedIncrease = latestBalanceQuota !== null && finalBalance !== null && finalBalance > latestBalanceQuota;
    const commonMeta = {
      account: tgAccount,
      ...(observedIncrease ? { balanceBeforeQuota: latestBalanceQuota, balanceBeforeAt: Date.now() } : {}),
      balanceQuota: finalBalance,
      balanceCheckedAt: Date.now(),
      noBalanceFeed: finalBalance === null,
      day: today
    };

    if (isBotAlreadyText(replyText)) {
      return makeResult("already", replyText, {
        ...commonMeta,
        rewardQuota: parsedReply.rewardQuota,
        redeemCode,
        posted: false,
        serverCheckedIn: true,
        messageKey: "res.alreadyCheckedIn"
      });
    }
    if (isBotSuccessText(replyText)) {
      return makeResult("success", replyText, {
        ...commonMeta,
        rewardQuota: parsedReply.rewardQuota,
        redeemCode,
        posted: observedIncrease,
        serverCheckedIn: true,
        balanceFresh: observedIncrease,
        messageKey: "res.checkinSuccess"
      });
    }
    const preconditionRequired = /先加入|进群|未加入|加入群组|关注频道/i.test(replyText);
    return makeResult("failure", replyText, {
      ...commonMeta,
      retryable: !preconditionRequired,
      serverMessage: replyText,
      messageKey: "res.checkinNotConfirmed"
    });
  }

  const rawFetch = async (path, method = "GET", extraHeaders = {}, body) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const response = await (direct?.fetch ?? fetch)(origin + path, {
        method, credentials: direct ? "omit" : "include", cache: "no-store", redirect: "error",
        headers: {
          Accept: "application/json",
          "Cache-Control": "no-cache, no-store",
          ...(method === "POST" ? { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" } : {}),
          ...extraHeaders
        },
        ...(body !== undefined ? { body } : {}),
        signal: controller.signal
      });
      const text = await response.text();
      let data = null;
      let jsonValid = false;
      try {
        data = JSON.parse(text);
        jsonValid = Boolean(data && typeof data === "object" && !Array.isArray(data));
      } catch { jsonValid = false; }
      return {
        ok: response.ok, status: response.status, text, data: jsonValid ? data : null,
        jsonValid, rawParsed: data,
        message: jsonValid ? clean(typeof data.message === "string" ? data.message : typeof data.msg === "string" ? data.msg : typeof data.error === "string" ? data.error : "") : "",
        code: jsonValid ? data.code : null,
        reason: jsonValid ? clean(data.reason, 80) : "",
        serverDate: response.headers?.get?.("Date") ?? null
      };
    } catch {
      return { networkError: true };
    } finally { clearTimeout(timer); }
  };

  const classifyNonJsonOrHttpError = (res, { allowNotFound = false, allowAlreadyConflict = false } = {}) => {
    if (res.networkError) {
      return { error: makeResult("network_error", "网络连接失败或超时，请稍后手动重试。", { retryable: true, messageKey: "res.networkError" }) };
    }
    if (allowNotFound && res.status === 404) return { notFound: true, httpStatus: 404 };
    if (!res.jsonValid) {
      if (res.status === 429 || res.status >= 500) {
        return { error: makeResult("server_error", res.status === 429 ? "网站请求过于频繁，请稍后手动重试。" : "网站暂时不可用，请稍后手动重试。",
          { httpStatus: res.status, retryable: true, messageKey: res.status === 429 ? "res.rateLimited" : "res.serverUnavailable" }) };
      }
      if (res.rawParsed !== null && (typeof res.rawParsed !== "object" || Array.isArray(res.rawParsed))) {
        return { error: makeResult("interface_changed", "网站返回的数据格式发生变化，未确认签到。", { httpStatus: res.status, messageKey: "res.formatChanged" }) };
      }
      const challenge = /arg1|acw_sc__v2|captcha|challenge|aliyun|cloudflare|cf-chl|安全验证|人机验证|turnstile/i.test(res.text);
      return { error: makeResult(challenge || res.status === 403 ? "verification_required" : "interface_changed",
        challenge || res.status === 403 ? `请打开 ${site.name} 完成网页验证，再点击「签到或核对」。` : "签到接口返回了网页，暂时无法确认结果。",
        {
          httpStatus: res.status,
          retryable: challenge || res.status >= 500 || res.status === 403,
          messageKey: challenge || res.status === 403 ? "res.verificationRequired" : "res.returnedHtml",
          messageParams: challenge || res.status === 403 ? siteParams : undefined
        }) };
    }
    if (allowAlreadyConflict && (res.ok || res.status === 409 || res.status === 400)
        && (res.reason === "CHECKIN_ALREADY_CLAIMED" || alreadyMessage(res.message))) {
      return { alreadyClaimed: true, data: res.data, message: res.message, httpStatus: res.status, serverDate: res.serverDate };
    }
    if (res.status === 403 && disabledMessage(res.message)) {
      return { disabled: true, data: res.data, message: res.message, httpStatus: res.status };
    }
    if (res.status === 401 || res.code === 401
      || (res.status === 403 && !verificationMessage(res.message))
      || ((res.data.success === false || (typeof res.code === "number" && res.code !== 0)) && isAuthMessage(res.message))) {
      return { error: makeResult("login_required", `${site.name} 登录已失效，请重新登录后补签。`, { httpStatus: res.status, retryable: true, messageKey: "res.sessionExpired", messageParams: siteParams }) };
    }
    if (res.status === 429 || res.status >= 500) {
      return { error: makeResult("server_error", res.status === 429 ? "网站请求过于频繁，请稍后手动重试。" : "网站暂时不可用，请稍后手动重试。",
        { httpStatus: res.status, retryable: true, messageKey: res.status === 429 ? "res.rateLimited" : "res.serverUnavailable" }) };
    }
    if (res.status === 403 || verificationMessage(res.message)) {
      return { error: makeResult("verification_required", `请打开 ${site.name} 完成网页验证，再点击「签到或核对」。`,
        { httpStatus: res.status, retryable: true, messageKey: "res.verificationRequired", messageParams: siteParams }) };
    }
    if (!res.ok) {
      return { error: makeResult("interface_changed", `签到接口返回 HTTP ${res.status}，未确认签到。`, { httpStatus: res.status, messageKey: "res.httpError", messageParams: { status: res.status } }) };
    }
    return { data: res.data, message: res.message, httpStatus: res.status, serverDate: res.serverDate };
  };

  const resolveConfirmedDay = serverDate => {
    const serverTime = Date.parse(serverDate);
    return Number.isFinite(serverTime) && Math.abs(serverTime - Date.now()) < 5 * 60_000 ? getDay(serverTime) : getDay();
  };

  // Calendar-day spend is independent of the site's check-in reset hour.
  // Missing/unsupported statistics must never become a zero or lifetime usage.
  const readDailyUsage = async (request, sub2 = false) => {
    const checkedAt = Date.now();
    const day = new Date(checkedAt + 8 * 3_600_000).toISOString().slice(0, 10);
    const start = Math.floor(Date.parse(`${day}T00:00:00+08:00`) / 1000);
    const path = sub2
      ? `/api/v1/usage/stats?start_date=${day}&end_date=${day}&timezone=Asia%2FShanghai`
      : `/api/log/self/stat?type=2&start_timestamp=${start}&end_timestamp=${Math.floor(checkedAt / 1000)}`;
    try {
      const res = await request(path);
      const payload = res.data;
      const value = sub2 && payload?.code === 0 ? payload.data?.total_actual_cost
        : !sub2 && payload?.success === true ? payload.data?.quota : null;
      const number = typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : value;
      const amount = typeof number === "number" && Number.isFinite(number) && number >= 0
        ? Math.round(number * (sub2 ? 500_000 : 1)) : null;
      return { day, checkedAt, quota: Number.isSafeInteger(amount) ? amount : null };
    } catch { return { day, checkedAt, quota: null }; }
  };

  // ============================================================================
  // Protocol Family C: Relogin-based New API (AgentRouter: logout -> login)
  // ============================================================================
  if (site.protocol === "newapi-relogin") {
    const startOfTodaySec = dayStr => Math.floor(Date.parse(`${dayStr}T00:00:00+08:00`) / 1000);
    const parseLogReward = content => {
      const match = String(content || "").match(/[$＄]\s*(\d+(?:\.\d+)?)/);
      return match ? usdToQuota(Number(match[1])) : null;
    };
    const checkTodayLog = async (userId, dayStr) => {
      const startSec = startOfTodaySec(dayStr);
      const endSec = Math.floor(Date.now() / 1000) + 120;
      const path = `/api/log/self?p=1&page_size=20&type=4&token_name=&model_name=&start_timestamp=${startSec}&end_timestamp=${endSec}&group=`;
      const res = classifyNonJsonOrHttpError(await rawFetch(path, "GET", { "New-Api-User": userId }));
      if (res.error || res.data?.success !== true) return { found: false, rewardQuota: null };
      const items = Array.isArray(res.data.data?.items) ? res.data.data.items : [];
      const hit = items.find(item => /每日签到|签到成功|check.?in|sign.?in/i.test(String(item?.content || "")));
      if (!hit) return { found: false, rewardQuota: null };
      return { found: true, rewardQuota: parseLogReward(hit.content) ?? 12_500_000, serverDate: res.serverDate, httpStatus: res.httpStatus };
    };

    const existingUserId = readStoredUserId("user");
    attemptedUserId = existingUserId;
    hadSessionCookie = Boolean(existingUserId);

    let currentAccount = null;
    let baseline = null;
    let currentExtra = null;
    let wasLoggedIn = false;

    if (existingUserId) {
      const selfRes = classifyNonJsonOrHttpError(await rawFetch("/api/user/self", "GET", { "New-Api-User": existingUserId }));
      if (selfRes.error && selfRes.error.status !== "login_required") {
        return selfRes.error;
      }
      if (!selfRes.error && selfRes.data?.success === true && validId(selfRes.data.data?.id)) {
        const u = selfRes.data.data;
        currentAccount = {
          id: String(u.id),
          username: clean(u.username || u.display_name || defaultUserLabel, 80)
        };
        if (options.identityOnly) return { status: String(u.id) === existingUserId ? "ready" : "account_changed", account: currentAccount, webBearer: false };
        accountCredential = () => typeof u.access_token === "string" ? u.access_token : "";
        attemptedUserId = currentAccount.id;
        baseline = {
          balanceBeforeQuota: quota(u.quota),
          usedBeforeQuota: quota(u.used_quota),
          balanceBeforeAt: Date.now()
        };
        currentExtra = {
          account: currentAccount,
          balanceQuota: baseline.balanceBeforeQuota,
          usedQuota: baseline.usedBeforeQuota,
          balanceCheckedAt: baseline.balanceBeforeAt
        };
        wasLoggedIn = true;

        if (options.operation === "probe") {
          if (options.includeUsage) currentExtra.dailyUsage = await readDailyUsage(async path =>
            classifyNonJsonOrHttpError(await rawFetch(path, "GET", { "New-Api-User": currentAccount.id })));
          return makeResult("ready", "已刷新当前账号的额度。", { ...currentExtra, messageKey: "res.balanceRefreshed" });
        }
        const today = getDay();
        if (!options.force && options.completed?.[currentAccount.id] === today) {
          return makeResult("already", "该账号今天已完成签到，无需重复请求。", { ...currentExtra, cached: true, messageKey: "res.alreadyCachedToday" });
        }
        const logCheck = await checkTodayLog(currentAccount.id, today);
        if (logCheck.found) {
          const confirmedDay = resolveConfirmedDay(logCheck.serverDate);
          return makeResult("already", "今日已签到。", {
            ...currentExtra, day: confirmedDay, httpStatus: logCheck.httpStatus,
            rewardQuota: logCheck.rewardQuota, serverCheckedIn: true, messageKey: "res.alreadyCheckedIn"
          });
        }
      }
    }

    if (options.operation === "probe") {
      return makeResult("login_required", `请先登录 ${site.name}，或在插件中保存重登凭据。`, { retryable: true, messageKey: "res.probeLoginOrCreds", messageParams: siteParams });
    }

    const credUsername = typeof options.credentials?.username === "string" ? options.credentials.username.trim() : "";
    const credPassword = typeof options.credentials?.password === "string" ? options.credentials.password : "";
    if (!credUsername || !credPassword) {
      return makeResult("login_required",
        wasLoggedIn
          ? `${site.name} 需退出重登领 $25，请先在下方保存邮箱/密码，或打开网站手动退出重登。`
          : `请先在下方保存 ${site.name} 邮箱/密码，或打开网站手动登录。`,
        {
          ...(currentExtra || {}),
          retryable: false,
          messageKey: wasLoggedIn ? "res.reloginNeedCredsLoggedIn" : "res.reloginNeedCredsLoggedOut",
          messageParams: siteParams
        });
    }

    // Safety pre-flight: never log the user out if Turnstile verification is enabled on login.
    const statusCheck = classifyNonJsonOrHttpError(await rawFetch("/api/status", "GET"));
    if (statusCheck.error) return { ...statusCheck.error, ...(currentExtra || {}) };
    if (statusCheck.data?.data?.turnstile_check === true) {
      return makeResult("verification_required", `${site.name} 已开启 Turnstile 验证，请打开网站手动退出重登。`, {
        ...(currentExtra || {}), retryable: true, messageKey: "res.turnstileEnabled", messageParams: siteParams
      });
    }

    if (wasLoggedIn && currentAccount) {
      const logoutRaw = await rawFetch("/api/user/logout", "GET", { "New-Api-User": currentAccount.id });
      if (logoutRaw.networkError) {
        return makeResult("network_error", "退出登录时网络中断，请稍后手动重试。", { ...currentExtra, retryable: true, messageKey: "res.logoutNetworkError" });
      }
      await sleep(300);
    }

    const loginRaw = await rawFetch("/api/user/login?turnstile=", "POST", {}, JSON.stringify({
      username: credUsername,
      password: credPassword
    }));
    if (loginRaw.networkError) {
      return makeResult("network_error", "重新登录时网络连接失败或超时，请稍后手动重试。", { ...(currentExtra || {}), retryable: true, messageKey: "res.reloginNetworkError" });
    }
    if (!loginRaw.jsonValid) {
      const classified = classifyNonJsonOrHttpError(loginRaw);
      return { ...(classified.error ?? makeResult("interface_changed", "登录接口返回异常响应。", { messageKey: "res.loginInvalidResponse" })), ...(currentExtra || {}) };
    }
    if (loginRaw.status === 429 || loginRaw.status >= 500) {
      return makeResult("server_error", loginRaw.status === 429 ? "网站请求过于频繁，请稍后手动重试。" : "网站暂时不可用，请稍后手动重试。",
        { ...(currentExtra || {}), httpStatus: loginRaw.status, retryable: true, messageKey: loginRaw.status === 429 ? "res.rateLimited" : "res.serverUnavailable" });
    }
    if (verificationMessage(loginRaw.message)) {
      return makeResult("verification_required", `请打开 ${site.name} 完成安全验证后手动重登。`,
        { ...(currentExtra || {}), httpStatus: loginRaw.status, retryable: true, messageKey: "res.reloginSecurityVerify", messageParams: siteParams });
    }
    if (!loginRaw.ok || loginRaw.data?.success !== true || !validId(loginRaw.data?.data?.id)) {
      const wrongCred = isWrongCredentialsMessage(loginRaw.message);
      return makeResult(wrongCred ? "login_required" : "failure",
        wrongCred
          ? `${loginRaw.message || "用户名或密码错误"}，请更新插件中保存的 ${site.name} 凭据。`
          : loginRaw.message || `${site.name} 重新登录失败，请稍后重试。`,
        {
          ...(currentExtra || {}),
          httpStatus: loginRaw.status,
          retryable: !wrongCred,
          messageKey: wrongCred
            ? (loginRaw.message ? "res.wrongCredentialsWithReason" : "res.wrongCredentialsDefault")
            : "res.reloginFailed",
          messageParams: siteParams,
          ...(loginRaw.message ? { serverMessage: loginRaw.message } : {})
        });
    }

    const loggedUser = loginRaw.data.data;
    accountCredential = () => typeof loggedUser.access_token === "string" ? loggedUser.access_token : "";
    try { localStorage.setItem("user", JSON.stringify(loggedUser)); } catch { /* Ignore storage quota errors. */ }
    const newAccount = {
      id: String(loggedUser.id),
      username: clean(loggedUser.username || loggedUser.display_name || defaultUserLabel, 80)
    };
    attemptedUserId = newAccount.id;
    const sameAccountBefore = wasLoggedIn && currentAccount && currentAccount.id === newAccount.id && baseline;
    const confirmedDay = resolveConfirmedDay(loginRaw.serverDate);
    const loginCheckedIn = loggedUser.checked_in === true;

    const afterExtra = {
      account: newAccount,
      balanceQuota: quota(loggedUser.quota),
      usedQuota: quota(loggedUser.used_quota),
      balanceCheckedAt: Date.now()
    };
    let balanceFresh = false;
    let observedIncrease = false;

    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await sleep(attempt * 1500);
      const refreshed = classifyNonJsonOrHttpError(await rawFetch("/api/user/self", "GET", { "New-Api-User": newAccount.id }));
      if (refreshed.error || refreshed.data?.success !== true || String(refreshed.data.data?.id) !== newAccount.id) break;
      afterExtra.balanceQuota = quota(refreshed.data.data.quota);
      afterExtra.usedQuota = quota(refreshed.data.data.used_quota);
      afterExtra.balanceCheckedAt = Date.now();
      balanceFresh = true;
      if (sameAccountBefore && afterExtra.balanceQuota !== null && baseline.balanceBeforeQuota !== null) {
        const delta = afterExtra.balanceQuota - baseline.balanceBeforeQuota;
        const creditDelta = afterExtra.usedQuota !== null && baseline.usedBeforeQuota !== null
          ? delta + afterExtra.usedQuota - baseline.usedBeforeQuota : delta;
        if (creditDelta > 0) {
          observedIncrease = true;
          break;
        }
      } else if (loginCheckedIn) {
        break;
      }
    }

    const logAfter = await checkTodayLog(newAccount.id, confirmedDay);
    const rewardQuota = logAfter.rewardQuota ?? (loginCheckedIn || observedIncrease ? 12_500_000 : null);

    if (loginCheckedIn || observedIncrease) {
      return makeResult("success", "退出重登签到成功，新增额度已到账。", {
        ...afterExtra,
        ...(sameAccountBefore ? baseline : {}),
        posted: Boolean(sameAccountBefore),
        serverCheckedIn: true,
        balanceFresh,
        day: confirmedDay,
        httpStatus: loginRaw.httpStatus,
        rewardQuota,
        messageKey: "res.reloginSuccess"
      });
    }
    if (logAfter.found) {
      return makeResult("already", "重新登录成功，日志已确认今日签到到账。", {
        ...afterExtra,
        ...(sameAccountBefore ? baseline : {}),
        posted: false,
        serverCheckedIn: true,
        balanceFresh,
        day: confirmedDay,
        httpStatus: loginRaw.httpStatus,
        rewardQuota,
        messageKey: "res.reloginAlreadyLogged"
      });
    }
    return makeResult("failure", "已重新登录，但未在账本或日志中检测到今日签到奖励。", {
      ...afterExtra,
      ...(sameAccountBefore ? baseline : {}),
      posted: Boolean(sameAccountBefore),
      balanceFresh,
      day: confirmedDay,
      httpStatus: loginRaw.httpStatus,
      retryable: true,
      messageKey: "res.reloginNoReward"
    });
  }

  // ============================================================================
  // Protocol Family B: Sub2API sites (OmniAi, 星驰API, ChatflowsAI, 轻享AI)
  // ============================================================================
  if (site.protocol === "sub2api-custom-checkin" || site.protocol === "sub2api-user-checkin"
      || site.protocol === "sub2api-check-in" || site.protocol === "sub2api-daily-checkin") {
    // /auth/me may serialize USD as a decimal string. Missing values are not zero.
    const balanceToQuota = value => {
      if (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value.trim())) value = Number(value);
      const amount = usdToQuota(value);
      return Number.isSafeInteger(amount) ? amount : null;
    };

    // Only map known error codes. A server message may echo a submitted credential.
    const tokenErrorKey = res => {
      const codes = [res.code, res.reason];
      if (codes.some(code => ["SESSION_BINDING_MISMATCH", "PANEL_PROOF_KEY_MISMATCH",
        "PANEL_PROOF_BROWSER_KEY_MISSING", "PANEL_PROOF_INDEPENDENT_SESSION_REQUIRED"].includes(code))) {
        return "res.tokenNeedsWebLogin";
      }
      if (codes.includes("TOKEN_EXPIRED")) return "res.tokenExpired";
      if (codes.includes("TOKEN_REVOKED")) return "res.tokenRevoked";
      if (codes.includes("INVALID_TOKEN") || res.status === 401 || res.code === 401) return "res.tokenUnauthorized";
      if ((res.status === 403 || res.code === 403) && res.jsonValid && !verificationMessage(res.message)
          && !disabledMessage(res.message)) return "res.tokenForbidden";
      return null;
    };

    const readSub2Storage = () => {
      try {
        const accessToken = localStorage.getItem("auth_token") || "";
        const refreshToken = localStorage.getItem("refresh_token") || "";
        const expiresAt = Number(localStorage.getItem("token_expires_at"));
        const userRaw = JSON.parse(localStorage.getItem("auth_user") || "null");
        const userId = validId(userRaw?.id) ? String(userRaw.id) : null;
        return { accessToken, refreshToken, expiresAt, userId };
      } catch {
        return { accessToken: "", refreshToken: "", expiresAt: NaN, userId: null };
      }
    };

    const initialAuth = direct ? { accessToken: direct.token, userId: direct.userId } : readSub2Storage();
    attemptedUserId = initialAuth.userId;
    hadSessionCookie = !direct && Boolean(initialAuth.accessToken || initialAuth.refreshToken);
    if (!initialAuth.accessToken && !initialAuth.refreshToken) {
      return makeResult("login_required", `请先在此浏览器登录 ${site.name}，登录后请手动签到。`, { retryable: true, messageKey: "res.loginFirst", messageParams: siteParams });
    }

    let accessToken = initialAuth.accessToken;
    const expectedUserId = initialAuth.userId;

    const refreshSub2Auth = (failedToken = accessToken) => withLock("sub2api-auth-token-refresh", async () => {
      const latest = readSub2Storage();
      if (latest.userId && expectedUserId && latest.userId !== expectedUserId) {
        return { error: makeResult("account_changed", "账号登录状态发生变化，请手动重试。", { retryable: true, messageKey: "res.accountChanged" }) };
      }
      if (latest.accessToken && latest.accessToken !== failedToken
        && (!Number.isFinite(latest.expiresAt) || latest.expiresAt > Date.now() + 15_000)) {
        accessToken = latest.accessToken;
        return { ok: true };
      }
      if (!latest.refreshToken) {
        return { error: makeResult("login_required", `${site.name} 登录已失效，请重新登录后补签。`, { retryable: true, messageKey: "res.sessionExpired", messageParams: siteParams }) };
      }
      const res = await rawFetch("/api/v1/auth/refresh", "POST", {}, JSON.stringify({ refresh_token: latest.refreshToken }));
      if (res.networkError) {
        return { error: makeResult("network_error", "网络连接失败或超时，请稍后手动重试。", { retryable: true, messageKey: "res.networkError" }) };
      }
      if (res.jsonValid && res.ok && res.data.code === 0
        && typeof res.data.data?.access_token === "string" && res.data.data.access_token.length > 0) {
        const payload = res.data.data;
        accessToken = payload.access_token;
        try {
          localStorage.setItem("auth_token", payload.access_token);
          if (typeof payload.refresh_token === "string" && payload.refresh_token) {
            localStorage.setItem("refresh_token", payload.refresh_token);
          }
          if (typeof payload.expires_in === "number" && payload.expires_in > 0) {
            localStorage.setItem("token_expires_at", String(Date.now() + payload.expires_in * 1000));
          }
        } catch { /* Ignore storage quota errors. */ }
        return { ok: true };
      }
      const classified = classifyNonJsonOrHttpError(res);
      if (classified.error) return classified;
      return { error: makeResult("login_required", `${site.name} 登录已失效，请重新登录后补签。`, { httpStatus: res.status, retryable: true, messageKey: "res.sessionExpired", messageParams: siteParams }) };
    });

    if (!accessToken || (Number.isFinite(initialAuth.expiresAt) && initialAuth.expiresAt > 0 && initialAuth.expiresAt <= Date.now() + 30_000)) {
      if (initialAuth.refreshToken) {
        const refreshed = await refreshSub2Auth(accessToken);
        if (refreshed.error && !accessToken) return refreshed.error;
      }
    }

    const sub2Request = async (path, method = "GET", requestOptions = {}) => {
      const body = method === "POST" ? JSON.stringify(requestOptions.body ?? {}) : undefined;
      let res = await rawFetch(path, method, { Authorization: `Bearer ${accessToken}` }, body);
      if (direct && !res.networkError && res.status < 500 && res.status !== 429) {
        const messageKey = tokenErrorKey(res);
        if (messageKey) return { error: makeResult("login_required", "", { messageKey, messageParams: siteParams, httpStatus: res.status }) };
      }
      if (!direct && method === "GET" && !res.networkError && (res.status === 401 || (res.jsonValid && res.code === 401))) {
        const refreshed = await refreshSub2Auth(accessToken);
        if (refreshed.ok) {
          res = await rawFetch(path, method, { Authorization: `Bearer ${accessToken}` }, body);
        } else if (refreshed.error) {
          return refreshed;
        }
      }
      return classifyNonJsonOrHttpError(res, requestOptions);
    };

    const me = await sub2Request("/api/v1/auth/me?timezone=Asia%2FShanghai");
    if (me.error) return me.error;
    if (me.data?.code !== 0 || !validId(me.data.data?.id)) {
      if (direct) return makeResult("interface_changed", "", { messageKey: "res.tokenAccountResponse", messageParams: siteParams, httpStatus: me.httpStatus });
      return makeResult("login_required", `未能验证 ${site.name} 当前账号，请打开网站重新登录。`, { retryable: true, messageKey: "res.verifyAccountFailed", messageParams: siteParams });
    }
    const meUser = me.data.data;
    const emailPrefix = typeof meUser.email === "string" && meUser.email.includes("@")
      ? ["openminds", "jarvis"].includes(site.id) ? meUser.email : meUser.email.split("@")[0] : "";
    const account = {
      id: String(meUser.id),
      username: clean(meUser.username || meUser.display_name || meUser.nickname || emailPrefix || defaultUserLabel, 80)
    };
    attemptedUserId = account.id;
    if ((expectedUserId && account.id !== expectedUserId) || (options.expectedAccountId && account.id !== options.expectedAccountId)) {
      return makeResult("account_changed", "账号登录状态发生变化，请手动重试。", { retryable: true, messageKey: "res.accountChanged" });
    }
    accountCredential = () => accessToken;
    const baseline = {
      balanceBeforeQuota: balanceToQuota(meUser.balance),
      usedBeforeQuota: null,
      balanceBeforeAt: Date.now()
    };
    const extra = {
      account,
      balanceQuota: baseline.balanceBeforeQuota,
      usedQuota: null,
      balanceCheckedAt: baseline.balanceBeforeAt
    };
    if (options.identityOnly) return {
      status: "ready", webBearer: !direct, account,
      ...(!direct && options.extractCredential && accessToken
        ? { detectedCredential: { kind: "accessToken", token: accessToken } } : {})
    };
    if (options.operation === "probe" && extra.balanceQuota === null) {
      return makeResult("interface_changed", "已识别账号，但无法读取余额。", {
        messageKey: "res.tokenBalanceUnavailable", messageParams: siteParams, httpStatus: me.httpStatus
      });
    }
    if (options.operation === "probe" && options.includeUsage) extra.dailyUsage = await readDailyUsage(sub2Request, true);
    if (options.operation === "probe") return makeResult("ready", "已刷新当前账号的额度。", { ...extra, webBearer: !direct, messageKey: "res.balanceRefreshed" });
    const currentPeriod = getDay();
    if (!options.force && options.completed?.[account.id] === currentPeriod
        && site.protocol !== "sub2api-custom-checkin") {
      return makeResult("already", "该账号本轮已完成签到，无需重复请求。", { ...extra, cached: true, messageKey: "res.alreadyCachedCycle" });
    }

    let confirmedDay = currentPeriod;
    let plannedRewardQuota = null;
    let claimPath = "/api/checkin";

    if (site.protocol === "sub2api-daily-checkin") {
      const statusRes = await sub2Request("/api/v1/user/daily-checkin", "GET");
      if (statusRes.disabled) return makeResult("disabled", "网站当前未开启签到功能。", { ...extra, messageKey: "res.checkinDisabled" });
      if (statusRes.error) return { ...statusRes.error, ...extra };
      if (statusRes.data.code !== 0 || !statusRes.data.data || typeof statusRes.data.data !== "object") {
        if (disabledMessage(statusRes.message)) return makeResult("disabled", "网站当前未开启签到功能。", { ...extra, messageKey: "res.checkinDisabled" });
        return makeResult("failure", statusRes.message || "无法读取签到状态，稍后重试。", {
          ...extra, retryable: true, messageKey: "res.statusReadFailed",
          ...(statusRes.message ? { serverMessage: statusRes.message } : {})
        });
      }
      const st = statusRes.data.data;
      const validStates = ["available", "claimed", "completed", "missed"];
      if (!validStates.includes(st.state)) {
        return makeResult("interface_changed", "签到状态或周期异常。", { ...extra, messageKey: "res.formatChanged" });
      }
      confirmedDay = resolveConfirmedDay(statusRes.serverDate);
      const rewardCents = typeof st.amount_cents === "number" && Number.isFinite(st.amount_cents) && st.amount_cents >= 0
        ? st.amount_cents : null;
      plannedRewardQuota = rewardCents === null ? null : Math.round(rewardCents / 100 * 500_000);
      if (st.state === "claimed") {
        return makeResult("already", "今日已签到。", {
          ...extra, day: confirmedDay, httpStatus: statusRes.httpStatus,
          rewardQuota: plannedRewardQuota, serverCheckedIn: true, messageKey: "res.alreadyCheckedIn"
        });
      }
      if (st.state === "completed" || st.state === "missed") {
        return makeResult("disabled", st.state === "completed" ? "连续签到活动已完成。" : "连续签到已中断，活动结束。", {
          ...extra, day: confirmedDay, httpStatus: statusRes.httpStatus,
          rewardQuota: plannedRewardQuota, messageKey: "res.notCheckinEligible"
        });
      }
      if (!options.force && options.completed?.[account.id] === confirmedDay) {
        return makeResult("already", "该账号今天已完成签到。", {
          ...extra, day: confirmedDay, cached: true, rewardQuota: plannedRewardQuota,
          messageKey: "res.alreadyCachedToday"
        });
      }
      claimPath = "/api/v1/user/daily-checkin";
    } else if (site.protocol === "sub2api-custom-checkin") {
      const statusRes = await sub2Request("/api/checkin/status", "GET");
      if (statusRes.disabled) return makeResult("disabled", "网站当前未开启签到功能。", { ...extra, messageKey: "res.checkinDisabled" });
      if (statusRes.error) return { ...statusRes.error, ...extra };
      if (statusRes.data.code !== 0 || !statusRes.data.data || typeof statusRes.data.data !== "object") {
        if (disabledMessage(statusRes.message)) return makeResult("disabled", "网站当前未开启签到功能。", { ...extra, messageKey: "res.checkinDisabled" });
        return makeResult("failure", statusRes.message || "无法读取签到状态，稍后重试。", {
          ...extra, retryable: true, messageKey: "res.statusReadFailed",
          ...(statusRes.message ? { serverMessage: statusRes.message } : {})
        });
      }
      const st = statusRes.data.data;
      if (st.enabled === false) return makeResult("disabled", "网站当前未开启签到功能。", { ...extra, messageKey: "res.checkinDisabled" });
      confirmedDay = resolveConfirmedDay(statusRes.serverDate);
      if (st.user_id != null && String(st.user_id) !== account.id) {
        return makeResult("account_changed", "账号登录状态发生变化，请手动重试。", { retryable: true, messageKey: "res.accountChanged" });
      }
      if (typeof st.checked_in !== "boolean" || (st.period_key != null && st.period_key !== confirmedDay)
          || (st.reset_hour != null && st.reset_hour !== site.resetHour)) {
        return makeResult("interface_changed", "签到状态或周期异常。", { ...extra, messageKey: "res.formatChanged" });
      }
      const historyItem = Array.isArray(st.history) ? st.history.find(item => item?.date === confirmedDay) : null;
      plannedRewardQuota = usdToQuota(historyItem?.amount ?? st.amount);
      if (st.checked_in === true) {
        return makeResult("already", statusRes.message && statusRes.message !== "success" ? statusRes.message : "今日已签到。", {
          ...extra, day: confirmedDay, httpStatus: statusRes.httpStatus,
          rewardQuota: plannedRewardQuota, serverCheckedIn: true, messageKey: "res.alreadyCheckedIn"
        });
      }
      if (!options.force && options.completed?.[account.id] === confirmedDay) {
        return makeResult("already", "该账号今天已完成签到。", {
          ...extra, day: confirmedDay, cached: true, rewardQuota: plannedRewardQuota,
          messageKey: "res.alreadyCachedToday"
        });
      }
      if (st.can_checkin === false) {
        return makeResult("disabled", "当前不在可签到状态。", { ...extra, messageKey: "res.notCheckinEligible" });
      }
      claimPath = "/api/checkin";
    } else if (site.protocol === "sub2api-check-in") {
      const statusRes = await sub2Request("/api/v1/check-in/status?timezone=Asia%2FShanghai", "GET");
      if (statusRes.disabled) return makeResult("disabled", "网站当前未开启签到功能。", { ...extra, messageKey: "res.checkinDisabled" });
      if (statusRes.error) return { ...statusRes.error, ...extra };
      if (statusRes.data.code !== 0 || !statusRes.data.data || typeof statusRes.data.data !== "object") {
        if (disabledMessage(statusRes.message)) return makeResult("disabled", "网站当前未开启签到功能。", { ...extra, messageKey: "res.checkinDisabled" });
        return makeResult("failure", statusRes.message || "无法读取签到状态，稍后重试。", {
          ...extra, retryable: true, messageKey: "res.statusReadFailed",
          ...(statusRes.message ? { serverMessage: statusRes.message } : {})
        });
      }
      const st = statusRes.data.data;
      if (st.enabled === false) return makeResult("disabled", "网站当前未开启签到功能。", { ...extra, messageKey: "res.checkinDisabled" });
      confirmedDay = resolveConfirmedDay(statusRes.serverDate);
      if (typeof st.checked_in_today !== "boolean" || (st.check_in_date != null && st.check_in_date !== confirmedDay)) {
        return makeResult("interface_changed", "签到状态或周期异常。", { ...extra, messageKey: "res.formatChanged" });
      }
      plannedRewardQuota = usdToQuota(st.today_reward ?? st.amount);
      if (st.checked_in_today === true) {
        return makeResult("already", "今日已签到。", {
          ...extra, day: confirmedDay, httpStatus: statusRes.httpStatus,
          rewardQuota: plannedRewardQuota, serverCheckedIn: true, messageKey: "res.alreadyCheckedIn"
        });
      }
      claimPath = "/api/v1/check-in";
    } else {
      const statusRes = await sub2Request("/api/v1/user/checkin?timezone=Asia%2FShanghai", "GET");
      if (statusRes.disabled) return makeResult("disabled", "网站当前未开启签到功能。", { ...extra, messageKey: "res.checkinDisabled" });
      if (statusRes.error) return { ...statusRes.error, ...extra };
      if (statusRes.data.code !== 0 || !statusRes.data.data || typeof statusRes.data.data !== "object") {
        if (disabledMessage(statusRes.message)) return makeResult("disabled", "网站当前未开启签到功能。", { ...extra, messageKey: "res.checkinDisabled" });
        return makeResult("failure", statusRes.message || "无法读取签到状态，稍后重试。", {
          ...extra, retryable: true, messageKey: "res.statusReadFailed",
          ...(statusRes.message ? { serverMessage: statusRes.message } : {})
        });
      }
      const st = statusRes.data.data;
      if (st.enabled === false) return makeResult("disabled", "网站当前未开启签到功能。", { ...extra, messageKey: "res.checkinDisabled" });
      confirmedDay = resolveConfirmedDay(statusRes.serverDate);
      if (typeof st.claimed_today !== "boolean" || (st.today != null && st.today !== confirmedDay)) {
        return makeResult("interface_changed", "签到状态或周期异常。", { ...extra, messageKey: "res.formatChanged" });
      }
      plannedRewardQuota = usdToQuota(st.amount);
      if (st.claimed_today === true) {
        return makeResult("already", "今日已签到。", {
          ...extra, day: confirmedDay, httpStatus: statusRes.httpStatus,
          rewardQuota: plannedRewardQuota, serverCheckedIn: true, messageKey: "res.alreadyCheckedIn"
        });
      }
      claimPath = "/api/v1/user/checkin";
    }

    const sign = await sub2Request(claimPath, "POST", { allowAlreadyConflict: true });
    if (sign.disabled) {
      return makeResult("disabled", "网站当前未开启签到功能。", { ...extra, ...baseline, posted: true, messageKey: "res.checkinDisabled" });
    }
    if (sign.error) return { ...sign.error, ...extra, ...baseline, posted: true };
    const signData = sign.data?.data;
    const dailyCredited = site.protocol === "sub2api-daily-checkin" && signData?.credited === true;
    const dailyClaimed = site.protocol === "sub2api-daily-checkin" && signData?.state === "claimed";
    const dailyCompleted = site.protocol === "sub2api-daily-checkin"
      && ["completed", "missed"].includes(signData?.state);
    const already = Boolean(sign.alreadyClaimed || signData?.already_checked_in === true || dailyClaimed || alreadyMessage(sign.message));
    if (dailyCompleted) {
      return makeResult("disabled", signData.state === "completed" ? "连续签到活动已完成。" : "连续签到已中断，活动结束。", {
        ...extra, ...baseline, posted: true, day: confirmedDay, httpStatus: sign.httpStatus,
        rewardQuota: plannedRewardQuota, messageKey: "res.notCheckinEligible"
      });
    }
    if (!already && sign.data.code !== 0) {
      if (disabledMessage(sign.message)) {
        return makeResult("disabled", "网站当前未开启签到功能。", { ...extra, ...baseline, posted: true, messageKey: "res.checkinDisabled" });
      }
      return makeResult("failure", sign.message || "网站未确认签到成功，请稍后再试。", {
        ...extra, ...baseline, posted: true, retryable: true, messageKey: "res.checkinNotConfirmed",
        ...(sign.message ? { serverMessage: sign.message } : {})
      });
    }
    if (site.protocol === "sub2api-daily-checkin" && !dailyCredited) {
      return makeResult("failure", sign.message || "网站未确认签到成功，请稍后再试。", {
        ...extra, ...baseline, posted: true, retryable: true, messageKey: "res.checkinNotConfirmed",
        ...(sign.message ? { serverMessage: sign.message } : {})
      });
    }
    const koiBonus = signData?.koi_win?.won ? usdValue(signData.koi_win.amount) : 0;
    const rewardAmount = usdValue(signData?.reward_amount);
    const dailyRewardQuota = site.protocol === "sub2api-daily-checkin"
      && typeof signData?.amount_cents === "number" && Number.isFinite(signData.amount_cents) && signData.amount_cents >= 0
      ? Math.round(signData.amount_cents / 100 * 500_000) : null;
    const rewardUsd = rewardAmount !== null ? rewardAmount + (koiBonus ?? 0) : signData?.amount;
    const rewardQuota = dailyRewardQuota ?? usdToQuota(rewardUsd) ?? plannedRewardQuota;
    const result = makeResult(already ? "already" : "success",
      already ? (sign.message && sign.message !== "success" ? sign.message : "今日已签到。") : "签到成功。", {
        ...extra, ...baseline, posted: true, serverCheckedIn: true,
        day: confirmedDay, httpStatus: sign.httpStatus, rewardQuota,
        messageKey: already ? "res.alreadyCheckedIn" : "res.checkinSuccess"
      });
    result.balanceFresh = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await sleep(attempt * 1500);
      const refreshed = await sub2Request("/api/v1/auth/me?timezone=Asia%2FShanghai");
      if (refreshed.error || refreshed.data.code !== 0 || String(refreshed.data.data?.id) !== account.id) break;
      const balance = balanceToQuota(refreshed.data.data.balance);
      if (balance === null) break;
      result.balanceQuota = balance;
      result.balanceCheckedAt = Date.now();
      result.balanceFresh = true;
      const change = result.balanceQuota !== null && baseline.balanceBeforeQuota !== null
        ? result.balanceQuota - baseline.balanceBeforeQuota : null;
      if ((change !== null && change > 0) || already) break;
    }
    if (!direct && options.extractCredential && accessToken) result.detectedCredential = { kind: "accessToken", token: accessToken };
    return result;
  }

  // ============================================================================
  // Protocol Family A: New API sites (AnyRouter)
  // ============================================================================
  hadSessionCookie = !direct && hasCookie("new_api_has_session");

  let authHeaders = {};
  let authMode = "bearer";
  let expectedUserId = null;
  let detectedAccessToken = "";

  const refreshBearerAuth = () => withLock("new-api:auth-refresh", async () => {
    const raceDelays = [80, 200, 500];
    for (let attempt = 0; ; attempt++) {
      const res = await rawFetch("/api/user/auth/refresh", "POST");
      if (!res.networkError && res.status === 409 && clean(res.code, 80) === "AUTH_REFRESH_RACE" && attempt < raceDelays.length) {
        await sleep(raceDelays[attempt]);
        continue;
      }
      return res;
    }
  });

  const authRes = direct ? null : await refreshBearerAuth();
  if (direct) {
    expectedUserId = direct.userId;
    authHeaders = { Authorization: `Bearer ${direct.token}` };
  } else if (authRes.networkError) {
    return makeResult("network_error", "网络连接失败或超时，请稍后手动重试。", { retryable: true, messageKey: "res.networkError" });
  } else if (authRes.status === 404) {
    authMode = "legacy";
    expectedUserId = readStoredUserId("user");
    attemptedUserId = expectedUserId;
    if (!expectedUserId) {
      return makeResult("login_required", `请先在此浏览器登录 ${site.name}，登录后请手动签到。`, { retryable: true, messageKey: "res.loginFirst", messageParams: siteParams });
    }
    authHeaders = { "New-Api-User": expectedUserId };
  } else if (authRes.jsonValid && authRes.ok && authRes.data.success === true
    && typeof authRes.data.data?.access_token === "string" && authRes.data.data.access_token.length > 0) {
    const bundle = authRes.data.data;
    detectedAccessToken = bundle.access_token;
    if (validId(bundle.user?.id)) {
      expectedUserId = String(bundle.user.id);
      attemptedUserId = expectedUserId;
    }
    authHeaders = { Authorization: `Bearer ${bundle.access_token}` };
  } else if (authRes.status === 401 || authRes.status === 409) {
    return makeResult("login_required",
      hadSessionCookie ? `${site.name} 登录已失效，请重新登录后补签。` : `请先在此浏览器登录 ${site.name}，登录后请手动签到。`,
      { httpStatus: authRes.status, retryable: true, messageKey: hadSessionCookie ? "res.sessionExpired" : "res.loginFirst", messageParams: siteParams });
  } else {
    const classified = classifyNonJsonOrHttpError(authRes);
    if (classified.error) return classified.error;
    return makeResult("login_required",
      hadSessionCookie ? `${site.name} 登录已失效，请重新登录后补签。` : `请先在此浏览器登录 ${site.name}，登录后请手动签到。`,
      { httpStatus: authRes.status, retryable: true, messageKey: hadSessionCookie ? "res.sessionExpired" : "res.loginFirst", messageParams: siteParams });
  }

  const request = async (path, method = "GET", requestOptions = {}) => {
    const res = await rawFetch(path, method, authHeaders);
    return classifyNonJsonOrHttpError(res, requestOptions);
  };

  const self = await request("/api/user/self");
  if (self.error) return self.error;
  if (self.data.success !== true || !validId(self.data.data?.id)) {
    return makeResult("login_required", `未能验证当前账号，请打开 ${site.name} 重新登录。`, { retryable: true, messageKey: "res.verifyAccountFailed", messageParams: siteParams });
  }
  const account = {
    id: String(self.data.data.id),
    username: clean(self.data.data.username || self.data.data.display_name || defaultUserLabel, 80)
  };
  attemptedUserId = account.id;
  const baseline = {
    balanceBeforeQuota: quota(self.data.data.quota), usedBeforeQuota: quota(self.data.data.used_quota),
    balanceBeforeAt: Date.now()
  };
  const extra = {
    account, balanceQuota: baseline.balanceBeforeQuota,
    usedQuota: baseline.usedBeforeQuota, balanceCheckedAt: baseline.balanceBeforeAt
  };
  if ((options.expectedAccountId && account.id !== options.expectedAccountId)
      || (expectedUserId && account.id !== expectedUserId) || (authMode === "legacy" && readStoredUserId("user") !== account.id)) {
    return makeResult("account_changed", "账号登录状态发生变化，请手动重试。", { retryable: true, messageKey: "res.accountChanged" });
  }
  if (options.identityOnly) return {
    status: "ready", account, webBearer: !direct && authMode === "bearer",
    ...(!direct && options.extractCredential && (detectedAccessToken || typeof self.data.data.access_token === "string" && self.data.data.access_token)
      ? { detectedCredential: { kind: "accessToken", token: detectedAccessToken || self.data.data.access_token } } : {})
  };
  accountCredential = () => detectedAccessToken || (typeof self.data.data.access_token === "string" ? self.data.data.access_token : "");
  if (options.operation === "probe" && !Number.isSafeInteger(extra.balanceQuota)) {
    return makeResult("interface_changed", "无法读取可用余额。", { messageKey: "res.formatChanged" });
  }
  if (options.operation === "probe" && options.includeUsage) extra.dailyUsage = await readDailyUsage(request);
  if (options.operation === "probe") return makeResult("ready", "已刷新当前账号的额度。", { ...extra, webBearer: !direct && authMode === "bearer", messageKey: "res.balanceRefreshed" });
  if (!options.force && options.completed?.[account.id] === getDay()) {
    return makeResult("already", "该账号今天已完成签到，无需重复请求。", { ...extra, cached: true, messageKey: "res.alreadyCachedToday" });
  }

  const today = getDay();
  const statusRes = await request(`/api/user/checkin?month=${today.slice(0, 7)}`, "GET", { allowNotFound: !direct });
  if (statusRes.disabled) return makeResult("disabled", "网站当前未开启签到功能。", { ...extra, messageKey: "res.checkinDisabled" });
  if (statusRes.error) {
    if (disabledMessage(statusRes.error.message)) {
      return makeResult("disabled", "网站当前未开启签到功能。", { ...extra, messageKey: "res.checkinDisabled" });
    }
    return { ...statusRes.error, ...extra };
  }
  if (!statusRes.notFound && statusRes.data) {
    if (disabledMessage(statusRes.message) || statusRes.data.data?.enabled === false) {
      return makeResult("disabled", "网站当前未开启签到功能。", { ...extra, messageKey: "res.checkinDisabled" });
    }
    if (statusRes.data.success === true && statusRes.data.data && typeof statusRes.data.data === "object") {
      const confirmedDay = resolveConfirmedDay(statusRes.serverDate);
      const stats = statusRes.data.data.stats && typeof statusRes.data.data.stats === "object"
        ? statusRes.data.data.stats : statusRes.data.data;
      const records = Array.isArray(stats?.records) ? stats.records : [];
      const todayRecord = records.find(item => item?.checkin_date === confirmedDay)
        ?? records.find(item => item?.checkin_date === today);
      if (stats?.checked_in_today === true || Boolean(todayRecord)) {
        const awarded = quota(todayRecord?.quota_awarded ?? stats?.quota_awarded);
        return makeResult("already", statusRes.message || "今日已签到。", {
          ...extra, day: confirmedDay, httpStatus: statusRes.httpStatus,
          rewardQuota: awarded, serverCheckedIn: true, messageKey: "res.alreadyCheckedIn"
        });
      }
      if (stats.checked_in_today !== false) {
        return makeResult("interface_changed", "签到状态异常。", { ...extra, messageKey: "res.formatChanged" });
      }
    } else {
      return makeResult("interface_changed", "签到状态异常。", { ...extra, messageKey: "res.formatChanged" });
    }
  }

  let sign = await request("/api/user/checkin", "POST", { allowNotFound: !direct, allowAlreadyConflict: true });
  if (sign.notFound) sign = await request("/api/user/sign_in", "POST", { allowAlreadyConflict: true });
  if (sign.disabled) {
    return makeResult("disabled", "网站当前未开启签到功能。", { ...extra, ...baseline, posted: true, messageKey: "res.checkinDisabled" });
  }
  if (sign.error) return { ...sign.error, ...extra, ...baseline, posted: true };
  if (disabledMessage(sign.message)) {
    return makeResult("disabled", "网站当前未开启签到功能。", { ...extra, ...baseline, posted: true, messageKey: "res.checkinDisabled" });
  }
  const already = Boolean(sign.alreadyClaimed || alreadyMessage(sign.message) || sign.data?.data?.checked_in_today === true);
  if (sign.data?.success !== true && !already) {
    return makeResult("failure", sign.message || "网站未确认签到成功，请稍后再试。", {
      ...extra, ...baseline, posted: true, retryable: true, messageKey: "res.checkinNotConfirmed",
      ...(sign.message ? { serverMessage: sign.message } : {})
    });
  }
  const confirmedDay = resolveConfirmedDay(sign.serverDate);
  const result = makeResult(already ? "already" : "success", sign.message || (already ? "今日已签到。" : "签到成功。"), {
    ...extra, ...baseline, posted: true, serverCheckedIn: true, day: confirmedDay, httpStatus: sign.httpStatus,
    rewardQuota: quota(sign.data?.data?.quota_awarded ?? sign.data?.data?.reward_quota),
    messageKey: already ? "res.alreadyCheckedIn" : "res.checkinSuccess"
  });
  result.balanceFresh = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await sleep(attempt * 1500);
    const refreshed = await request("/api/user/self");
    if (refreshed.error || refreshed.data.success !== true || String(refreshed.data.data?.id) !== account.id) break;
    result.balanceQuota = quota(refreshed.data.data.quota);
    result.usedQuota = quota(refreshed.data.data.used_quota);
    result.balanceCheckedAt = Date.now();
    result.balanceFresh = true;
    const change = result.balanceQuota !== null && baseline.balanceBeforeQuota !== null
      ? result.balanceQuota - baseline.balanceBeforeQuota : null;
    const creditChange = change !== null && result.usedQuota !== null && baseline.usedBeforeQuota !== null
      ? change + result.usedQuota - baseline.usedBeforeQuota : change;
    if (creditChange > 0 || already) break;
  }
  return result;
}
