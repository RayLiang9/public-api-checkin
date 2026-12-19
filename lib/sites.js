export const SITES = Object.freeze([
  Object.freeze({
    id: "anyrouter",
    name: "AnyRouter",
    host: "anyrouter.top",
    origin: "https://anyrouter.top",
    protocol: "newapi",
    tokenMode: "checkin",
    checkinPath: "/profile",
    backgroundPath: "/",
    appRoutePattern: "^/(?:profile|dashboard|console)(?:[/?#]|$)",
    authRoutePattern: "^/(?:sign-in|sign-up|login|reset|oauth|401|403)(?:[/?#]|$)",
    resetHour: 0,
    scheduleNote: "每日 00:00 重置"
  }),
  Object.freeze({
    id: "omniai",
    name: "OmniAi",
    host: "sub.omniai.cc",
    origin: "https://sub.omniai.cc",
    protocol: "sub2api-custom-checkin",
    tokenMode: "checkin",
    checkinPath: "/custom/daily-checkin",
    backgroundPath: "/",
    appRoutePattern: "^/(?:custom/daily-checkin|checkin|dashboard|keys|usage|profile)(?:[/?#]|$)",
    authRoutePattern: "^/(?:login|register|reset|oauth|setup)(?:[/?#]|$)",
    resetHour: 0,
    scheduleNote: "每日 00:00 重置"
  }),
  Object.freeze({
    id: "xingchi",
    name: "星驰API",
    host: "xingchiapi.com",
    origin: "https://xingchiapi.com",
    protocol: "sub2api-user-checkin",
    tokenMode: "checkin",
    checkinPath: "/dashboard",
    backgroundPath: "/",
    appRoutePattern: "^/(?:dashboard|keys|usage|redeem|lottery|profile)(?:[/?#]|$)",
    authRoutePattern: "^/(?:login|register|reset|oauth|setup)(?:[/?#]|$)",
    resetHour: 0,
    scheduleNote: "每日 00:00 重置"
  }),
  Object.freeze({
    id: "chatflows",
    name: "ChatflowsAI",
    host: "ai.chatflowsai.com",
    origin: "https://ai.chatflowsai.com",
    protocol: "sub2api-custom-checkin",
    tokenMode: "checkin",
    checkinPath: "/custom/daily-checkin",
    backgroundPath: "/",
    appRoutePattern: "^/(?:custom/daily-checkin|checkin|dashboard|keys|usage|profile)(?:[/?#]|$)",
    authRoutePattern: "^/(?:login|register|reset|oauth|setup)(?:[/?#]|$)",
    resetHour: 12,
    scheduleNote: "每日 12:00 重置"
  }),
  Object.freeze({
    id: "agentrouter",
    name: "AgentRouter",
    host: "agentrouter.org",
    origin: "https://agentrouter.org",
    protocol: "newapi-relogin",
    tokenMode: "identity",
    requiresCredentials: true,
    checkinPath: "/console",
    backgroundPath: "/console",
    appRoutePattern: "^/(?:console|panel)(?:[/?#]|$)",
    authRoutePattern: "^/(?:login|register|reset|oauth|401|403)(?:[/?#]|$)",
    resetHour: 0,
    scheduleNote: "每日 00:00 重置 · 需重登"
  }),
  Object.freeze({
    id: "qingxiang",
    name: "轻享AI",
    host: "gogo.aiqingxiang.xyz",
    origin: "https://gogo.aiqingxiang.xyz",
    protocol: "sub2api-check-in",
    tokenMode: "checkin",
    checkinPath: "/check-in",
    backgroundPath: "/",
    appRoutePattern: "^/(?:check-in|dashboard|keys|usage|redeem|subscriptions|available-channels|affiliate|profile)(?:[/?#]|$)",
    authRoutePattern: "^/(?:login|register|reset|oauth|setup)(?:[/?#]|$)",
    resetHour: 0,
    scheduleNote: "每日 00:00 重置"
  }),
  Object.freeze({
    id: "keyruo",
    name: "KEY RUO",
    host: "web.telegram.org",
    origin: "https://web.telegram.org",
    protocol: "telegram-bot-checkin",
    currency: "POINTS",
    balanceOrigins: Object.freeze(["https://www.keyruo.com", "https://keyruo.com"]),
    tokenMode: "balance",
    botUsername: "keyruobot",
    botTitlePattern: "key\\s*ruo",
    buttonText: "每日签到",
    triggerCommand: "/start",
    checkinPath: "/k/#@keyruobot",
    backgroundPath: "/k/#@keyruobot",
    appRoutePattern: "^/[ka]/(?:$|#)",
    authRoutePattern: "^/[ka]/#(?:auth|login)",
    resetHour: 0,
    scheduleNote: "每日 00:00 重置 · TG 机器人"
  }),
  Object.freeze({
    id: "openminds",
    name: "OpenMinds",
    host: "openminds.one",
    origin: "https://openminds.one",
    protocol: "openminds-claim",
    tokenMode: "identity",
    checkinPath: "/custom/claim",
    backgroundPath: "/custom/claim",
    appRoutePattern: "^/custom/claim/?$",
    authRoutePattern: "^/(?:login|register|reset|oauth|setup)(?:[/?#]|$)",
    resetHour: 0,
    scheduleNote: "每日 00:00 重置"
  }),
  Object.freeze({
    id: "jarvis",
    name: "贾维斯公益站",
    host: "jarvisai.to",
    origin: "https://jarvisai.to",
    protocol: "jarvis-perks",
    tokenMode: "identity",
    checkinPath: "/custom/perks",
    backgroundPath: "/custom/perks",
    appRoutePattern: "^/custom/perks/?$",
    authRoutePattern: "^/(?:login|register|reset|oauth|setup)(?:[/?#]|$)",
    resetHour: 0,
    scheduleNote: "每日 00:00 重置"
  }),
  Object.freeze({
    id: "wuxiankeneng",
    name: "无限可能",
    host: "api.wuxiankeneng.top",
    origin: "https://api.wuxiankeneng.top",
    protocol: "sub2api-daily-checkin",
    currency: "CNY",
    tokenMode: "checkin",
    checkinPath: "/daily-checkin",
    backgroundPath: "/",
    appRoutePattern: "^/(?:daily-checkin|dashboard|keys|usage|model-plaza|profile)(?:[/?#]|$)",
    authRoutePattern: "^/(?:login|register|reset|oauth|setup)(?:[/?#]|$)",
    resetHour: 0,
    scheduleNote: "每日 00:00 重置 · 连续签到 7 天"
  })
]);

export const DEFAULT_SITE_ID = "anyrouter";
export const SITE_MAP = Object.freeze(Object.fromEntries(SITES.map(site => [site.id, site])));
export const HOST_PERMISSIONS = Object.freeze([
  ...SITES.map(site => `${site.origin}/*`),
  ...SITES.flatMap(site => (site.balanceOrigins ?? []).map(origin => `${origin}/*`))
]);

export function getSite(siteId = DEFAULT_SITE_ID) {
  return SITE_MAP[siteId] ?? SITE_MAP[DEFAULT_SITE_ID];
}

export function findSiteByUrl(value) {
  try {
    const origin = new URL(value).origin;
    return SITES.find(site => site.origin === origin) ?? null;
  } catch {
    return null;
  }
}
