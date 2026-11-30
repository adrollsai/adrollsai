"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __esm = (fn, res) => function __init() {
  return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
};
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));

// lib/automation/test-mode.ts
var init_test_mode = __esm({
  "lib/automation/test-mode.ts"() {
    "use strict";
  }
});

// utils/google-calendar.ts
var init_google_calendar = __esm({
  "utils/google-calendar.ts"() {
    "use strict";
  }
});

// lib/agent/media-models.ts
var init_media_models = __esm({
  "lib/agent/media-models.ts"() {
    "use strict";
  }
});

// utils/gemini-fallback.ts
var init_gemini_fallback = __esm({
  "utils/gemini-fallback.ts"() {
    "use strict";
  }
});

// utils/external-apis.ts
var import_server, import_generative_ai, import_supabase_js, GEMINI_API_KEY, supabaseAdmin;
var init_external_apis = __esm({
  "utils/external-apis.ts"() {
    "use strict";
    init_media_models();
    import_server = require("@google/generative-ai/server");
    import_generative_ai = require("@google/generative-ai");
    init_gemini_fallback();
    import_supabase_js = require("@supabase/supabase-js");
    GEMINI_API_KEY = process.env.GEMINI_API_KEY;
    supabaseAdmin = process.env.NEXT_PUBLIC_SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY ? (0, import_supabase_js.createClient)(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY) : null;
  }
});

// utils/email-helper.ts
var import_nodemailer;
var init_email_helper = __esm({
  "utils/email-helper.ts"() {
    "use strict";
    import_nodemailer = __toESM(require("nodemailer"));
  }
});

// utils/credits.ts
async function getPrimaryUserId(supabaseAdmin2, userId) {
  try {
    const { data } = await supabaseAdmin2.from("profiles").select("id, parent_id, agency_id, credits").eq("id", userId).single();
    if (data) {
      if (typeof data.credits === "number" && data.credits > 0) {
        return data.id;
      }
      return data.parent_id || data.agency_id || data.id;
    }
  } catch (e) {
    console.error("[CREDITS HELPER] getPrimaryUserId exception:", e);
  }
  return userId;
}
function isMissingFunction(error) {
  if (!error) return false;
  const code = String(error.code || "");
  return code === "PGRST202" || code === "42883" || /could not find the function|schema cache/i.test(String(error.message || ""));
}
async function availableCredits(supabaseAdmin2, userId) {
  try {
    const primaryUserId = await getPrimaryUserId(supabaseAdmin2, userId);
    const { data, error } = await supabaseAdmin2.rpc("available_credits", { p_user_id: primaryUserId });
    if (error) {
      if (!isMissingFunction(error)) {
        console.warn("[CREDITS HELPER] available_credits failed:", error.message);
      }
      const { data: profile } = await supabaseAdmin2.from("profiles").select("credits").eq("id", primaryUserId).maybeSingle();
      return profile ? Number(profile.credits || 0) : null;
    }
    if (data === null || data === void 0) return null;
    return Number(data);
  } catch (e) {
    console.error("[CREDITS HELPER] availableCredits exception:", e);
    return null;
  }
}
function hasBalance(credits, requiredAmount) {
  return Number(credits || 0) >= requiredAmount;
}
function welcomeGrantActive(profile) {
  return Boolean(profile?.client_features?.welcome_credits_granted);
}
async function hasEnoughCredits(supabaseAdmin2, userId, requiredAmount) {
  try {
    const primaryUserId = await getPrimaryUserId(supabaseAdmin2, userId);
    const { data: profile, error } = await supabaseAdmin2.from("profiles").select("credits, business_name, role, subscription_status, email, client_features").eq("id", primaryUserId).single();
    if (error || !profile) return false;
    const isUnlimited = ["rchopra489@gmail.com", "infobluesquareinfra@gmail.com"].includes(profile.email || "");
    if (isUnlimited) return true;
    const subscriptionStatus = profile.subscription_status?.toLowerCase() || "";
    const whitelistedClients = [
      "rchopra489@gmail.com",
      "infobluesquareinfra@gmail.com",
      "khushiramrealtor@gmail.com",
      "rajivkumaraggarwal81@gmail.com",
      "gnrhomes97@gmail.com",
      "alpinenesthomes01@gmail.com",
      "pawan@pipixel.io",
      "umangassociates5@gmail.com"
    ];
    const isClientWhitelisted = whitelistedClients.includes(profile.email || "");
    const isSubscriptionActive = ["active", "trialing", "pro", "growth", "enterprise"].includes(subscriptionStatus) || isClientWhitelisted;
    const spendable = await availableCredits(supabaseAdmin2, primaryUserId) ?? Number(profile.credits || 0);
    const funded = hasBalance(spendable, requiredAmount);
    if (!funded) {
      console.warn(
        `[CREDITS HELPER] Not funded. User ${primaryUserId} has ${spendable} spendable credits; needs ${requiredAmount}.`
      );
      return false;
    }
    if (!isSubscriptionActive && !welcomeGrantActive(profile)) {
      console.warn(
        `[CREDITS HELPER] User ${primaryUserId} is funded (${spendable} credits) with subscription_status="${subscriptionStatus}". Allowing: funding authorises work.`
      );
    }
    return true;
  } catch (e) {
    console.error("[CREDITS HELPER] hasEnoughCredits error:", e);
    return false;
  }
}
var init_credits = __esm({
  "utils/credits.ts"() {
    "use strict";
  }
});

// utils/phone-validation.ts
function isIndianPhoneNumber(phoneRaw) {
  if (!phoneRaw) return false;
  const clean2 = String(phoneRaw).trim();
  if (!clean2) return false;
  if (clean2.startsWith("+")) {
    const digits3 = clean2.replace(/\D/g, "");
    return digits3.startsWith("91") && digits3.length === 12;
  }
  let digits2 = clean2.replace(/\D/g, "");
  if (digits2.startsWith("00")) {
    digits2 = digits2.substring(2);
  }
  if (digits2.startsWith("91") && digits2.length === 12) {
    return true;
  }
  if (digits2.length === 10 && /^[6-9]\d{9}$/.test(digits2)) {
    return true;
  }
  if (digits2.length === 11 && /^0[6-9]\d{9}$/.test(digits2)) {
    return true;
  }
  return false;
}
var init_phone_validation = __esm({
  "utils/phone-validation.ts"() {
    "use strict";
  }
});

// utils/app-url.ts
function sanitizeEnvUrl(raw, fallback) {
  const cleaned = String(raw ?? "").replace(INVISIBLE_CHARS, "").replace(/^[\s"']+/, "").replace(/[\s"']+$/, "").replace(/\/+$/, "");
  return cleaned || fallback;
}
function resolveAppUrl() {
  const candidate = sanitizeEnvUrl(
    process.env.NEXT_PUBLIC_APP_URL || process.env.APP_URL,
    PUBLIC_APP_URL_FALLBACK
  );
  if (/localhost|127\.0\.0\.1|local\.nobogent\.com/i.test(candidate)) {
    return PUBLIC_APP_URL_FALLBACK;
  }
  if (!/^https?:\/\//i.test(candidate)) {
    return PUBLIC_APP_URL_FALLBACK;
  }
  return candidate.replace(/^http:\/\//i, "https://");
}
function resolveVoiceBridgeUrl() {
  const candidate = sanitizeEnvUrl(
    process.env.GEMINI_VOICE_BRIDGE_URL || process.env.NEXT_PUBLIC_VOICE_BRIDGE_URL,
    VOICE_BRIDGE_URL_FALLBACK
  );
  if (!/^(wss?|https?):\/\//i.test(candidate)) {
    return VOICE_BRIDGE_URL_FALLBACK;
  }
  return candidate;
}
function resolveVoiceBridgeHttpUrl() {
  return resolveVoiceBridgeUrl().replace(/^wss:\/\//i, "https://").replace(/^ws:\/\//i, "http://");
}
function isAbsoluteHttpsUrl(value) {
  if (!value || typeof value !== "string") return false;
  if (HAS_INVISIBLE_CHARS.test(value)) return false;
  return /^https:\/\/[^\s/]+\.[^\s]+$/i.test(value);
}
function describeUrlProblem(value) {
  if (!value) return "URL is empty";
  if (HAS_INVISIBLE_CHARS.test(value)) {
    return "URL contains invisible characters (BOM / zero-width) - check the env var for a bad paste";
  }
  if (!/^https?:\/\//i.test(value)) return "URL is not absolute (missing https://)";
  if (!/^https:\/\//i.test(value)) return "URL is not https (telephony providers require https)";
  return null;
}
var PUBLIC_APP_URL_FALLBACK, VOICE_BRIDGE_URL_FALLBACK, INVISIBLE_CHARS, HAS_INVISIBLE_CHARS;
var init_app_url = __esm({
  "utils/app-url.ts"() {
    "use strict";
    PUBLIC_APP_URL_FALLBACK = "https://app.nobogent.com";
    VOICE_BRIDGE_URL_FALLBACK = "wss://gemini-voice-bridge-805895515412.us-central1.run.app";
    INVISIBLE_CHARS = /[\uFEFF\u200B\u200C\u200D\u2060\u00A0]/g;
    HAS_INVISIBLE_CHARS = /[\uFEFF\u200B\u200C\u200D\u2060\u00A0]/;
  }
});

// lib/automation/voice-channels.ts
function parseChannelList(raw) {
  return String(raw ?? "").split(";").map((entry) => entry.trim()).filter(Boolean).map((entry, index) => {
    const [authId, number, concurrent] = entry.split(":").map((part) => clean(part));
    return {
      id: `ch${index + 1}`,
      label: number ? `Channel ${index + 1} \xB7 ${number}` : `Channel ${index + 1}`,
      authId: authId ?? "",
      number: number ?? "",
      concurrent: Math.max(1, Number(concurrent) || 1)
    };
  }).filter((channel) => channel.number);
}
function parseChannels(raw) {
  const text = clean(raw);
  if (!text) return [];
  if (text.startsWith("[")) {
    try {
      const parsed = JSON.parse(text);
      if (!Array.isArray(parsed)) return [];
      return parsed.map((entry, index) => {
        const number = clean(entry?.number);
        const authId = clean(entry?.authId ?? entry?.auth_id);
        if (!number && !authId) return null;
        return {
          id: clean(entry?.id) || `ch${index + 1}`,
          label: clean(entry?.label) || (number ? `Channel ${index + 1} \xB7 ${number}` : `Channel ${index + 1}`),
          authId,
          number,
          concurrent: Math.max(1, Number(entry?.concurrent) || 1)
        };
      }).filter(Boolean);
    } catch {
      return [];
    }
  }
  return parseChannelList(text);
}
function loadVoiceChannels(opts) {
  const fromEnv = parseChannels(opts.envChannels ?? process.env.VOBIZ_CHANNELS);
  if (fromEnv.length) return { channels: fromEnv, source: "env" };
  const fromTenant = parseChannels(opts.businessInfo?.vobiz_channels);
  if (fromTenant.length) return { channels: fromTenant, source: "tenant" };
  const number = clean(opts.profileNumber) || clean(opts.businessInfo?.claimed_vobiz_number) || clean(opts.businessInfo?.voice_vobiz_number);
  const legs = Math.max(1, Number(opts.concurrencyLimit) || 3);
  return {
    source: "fallback",
    channels: [
      {
        id: "default",
        label: number ? `Default line \xB7 ${number}` : "Default line",
        authId: "",
        number,
        concurrent: legs
      }
    ]
  };
}
function channelCapacity(channels) {
  return channels.reduce((total, channel) => total + Math.max(1, channel.concurrent || 1), 0);
}
function pickChannel(channels, seed) {
  if (!channels.length) return null;
  let hash = 0;
  for (let i = 0; i < seed.length; i++) hash = hash * 31 + seed.charCodeAt(i) >>> 0;
  return channels[hash % channels.length];
}
function describeCapacity(channels, source) {
  const capacity = channelCapacity(channels);
  const where = source === "env" ? "configured channels" : source === "tenant" ? "this business's channels" : "the default line";
  return `${capacity} simultaneous call${capacity === 1 ? "" : "s"} across ${channels.length} channel${channels.length === 1 ? "" : "s"} (${where})`;
}
var clean;
var init_voice_channels = __esm({
  "lib/automation/voice-channels.ts"() {
    "use strict";
    clean = (value) => String(value ?? "").trim();
  }
});

// utils/calling-window.ts
function computeValidCallingSlot(targetDate = /* @__PURE__ */ new Date(), timeZone = "Asia/Kolkata", allowAfterHours = false) {
  if (allowAfterHours) {
    return { isWithinWindow: true, scheduledTime: targetDate };
  }
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    hour: "numeric",
    minute: "numeric"
  });
  const formattedStr = formatter.format(targetDate);
  const [hStr, mStr] = formattedStr.split(":");
  const hourVal = parseInt(hStr, 10);
  const minuteVal = parseInt(mStr, 10);
  const timeInMinutes = hourVal * 60 + minuteVal;
  const startMinutes = 9 * 60;
  const endMinutes = 19 * 60;
  const isWithinWindow = timeInMinutes >= startMinutes && timeInMinutes < endMinutes;
  if (isWithinWindow) {
    return {
      isWithinWindow: true,
      scheduledTime: targetDate,
      currentHourIST: hourVal,
      currentMinuteIST: minuteVal
    };
  }
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric"
  }).formatToParts(targetDate);
  const partMap = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const year = parseInt(partMap.year, 10);
  const month = parseInt(partMap.month, 10) - 1;
  const day = parseInt(partMap.day, 10);
  const hour = parseInt(partMap.hour, 10);
  let targetDay = day;
  if (hour >= 19) {
    targetDay += 1;
  }
  const localUtcTs = Date.UTC(year, month, targetDay, 9, 0, 0, 0);
  const getOffset = (tz, d) => {
    const tzStr = d.toLocaleString("en-US", { timeZone: tz });
    const locD = new Date(tzStr);
    const utcD = new Date(d.toLocaleString("en-US", { timeZone: "UTC" }));
    return (locD.getTime() - utcD.getTime()) / 6e4;
  };
  const offsetMin = getOffset(timeZone, new Date(localUtcTs));
  const nextSlot = new Date(localUtcTs - offsetMin * 6e4);
  return {
    isWithinWindow: false,
    scheduledTime: nextSlot,
    currentHourIST: hourVal,
    currentMinuteIST: minuteVal
  };
}
var init_calling_window = __esm({
  "utils/calling-window.ts"() {
    "use strict";
  }
});

// utils/voice-helper.ts
async function warmupVoiceBridge(leadId, profileId, campaignId, voiceName) {
  const httpBase = resolveVoiceBridgeHttpUrl();
  if (httpBase) {
    const healthUrl = httpBase + "/health";
    console.log(`[VOICE HELPER] Warming up Voice Bridge container at: ${healthUrl}`);
    try {
      const controller = new AbortController();
      const id = setTimeout(() => controller.abort(), 8e3);
      const warmupRes = await fetch(healthUrl, { signal: controller.signal });
      clearTimeout(id);
      if (warmupRes.ok) {
        console.log(`[VOICE HELPER] Voice Bridge container warmed up successfully.`);
      }
      if (leadId && profileId) {
        const prewarmUrl = httpBase + "/prewarm";
        console.log(`[VOICE HELPER] Pre-warming Gemini session at ${prewarmUrl} for lead ${leadId}...`);
        fetch(prewarmUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ leadId, profileId, campaignId, voiceName })
        }).catch((pErr) => console.warn("[VOICE HELPER] Prewarm request error:", pErr.message));
      }
    } catch (warmupErr) {
      console.warn(`[VOICE HELPER] Voice Bridge warmup failed or timed out:`, warmupErr.message);
    }
  }
}
var init_voice_helper = __esm({
  "utils/voice-helper.ts"() {
    "use strict";
    init_test_mode();
    init_google_calendar();
    init_external_apis();
    init_email_helper();
    init_credits();
    init_vobiz_helper();
    init_phone_validation();
    init_app_url();
    init_voice_channels();
    init_calling_window();
  }
});

// utils/vobiz-catalog.ts
var VOBIZ_NUMBER_CATALOG;
var init_vobiz_catalog = __esm({
  "utils/vobiz-catalog.ts"() {
    "use strict";
    VOBIZ_NUMBER_CATALOG = [
      // Featured / Original Pool
      {
        phoneNumber: "+917949123456",
        formattedNumber: "+91 79 4912 3456",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        isPopular: true,
        category: "Easy Recall"
      },
      {
        phoneNumber: "+917969874521",
        formattedNumber: "+91 79 6987 4521",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        isPopular: true,
        category: "Easy Recall"
      },
      {
        phoneNumber: "+917971366938",
        formattedNumber: "+91 79 7136 6938",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        isPopular: true,
        category: "Easy Recall"
      },
      {
        phoneNumber: "+917980695421",
        formattedNumber: "+91 79 8069 5421",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917935214550",
        formattedNumber: "+91 79 3521 4550",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917971298401",
        formattedNumber: "+91 79 7129 8401",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      // VIP & Golden Patterns
      {
        phoneNumber: "+917940008800",
        formattedNumber: "+91 79 4000 8800",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        isPopular: true,
        category: "VIP"
      },
      {
        phoneNumber: "+917970709090",
        formattedNumber: "+91 79 7070 9090",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        isPopular: true,
        category: "VIP"
      },
      {
        phoneNumber: "+917966005500",
        formattedNumber: "+91 79 6600 5500",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        isPopular: true,
        category: "VIP"
      },
      {
        phoneNumber: "+917945009900",
        formattedNumber: "+91 79 4500 9900",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        isPopular: true,
        category: "VIP"
      },
      {
        phoneNumber: "+917930308080",
        formattedNumber: "+91 79 3030 8080",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        isPopular: true,
        category: "VIP"
      },
      {
        phoneNumber: "+917971714444",
        formattedNumber: "+91 79 7171 4444",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        isPopular: true,
        category: "VIP"
      },
      {
        phoneNumber: "+917969695050",
        formattedNumber: "+91 79 6969 5050",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        isPopular: true,
        category: "VIP"
      },
      {
        phoneNumber: "+917948881212",
        formattedNumber: "+91 79 4888 1212",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        isPopular: true,
        category: "VIP"
      },
      {
        phoneNumber: "+917933221100",
        formattedNumber: "+91 79 3322 1100",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        isPopular: true,
        category: "VIP"
      },
      {
        phoneNumber: "+917977889900",
        formattedNumber: "+91 79 7788 9900",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        isPopular: true,
        category: "VIP"
      },
      {
        phoneNumber: "+917955443322",
        formattedNumber: "+91 79 5544 3322",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        isPopular: true,
        category: "VIP"
      },
      {
        phoneNumber: "+917968007700",
        formattedNumber: "+91 79 6800 7700",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        isPopular: true,
        category: "VIP"
      },
      {
        phoneNumber: "+917940406060",
        formattedNumber: "+91 79 4040 6060",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        isPopular: true,
        category: "VIP"
      },
      {
        phoneNumber: "+917977001100",
        formattedNumber: "+91 79 7700 1100",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        isPopular: true,
        category: "VIP"
      },
      {
        phoneNumber: "+917988002200",
        formattedNumber: "+91 79 8800 2200",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        isPopular: true,
        category: "VIP"
      },
      {
        phoneNumber: "+917999003300",
        formattedNumber: "+91 79 9900 3300",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        isPopular: true,
        category: "VIP"
      },
      // Easy Recall Pool
      {
        phoneNumber: "+917942105520",
        formattedNumber: "+91 79 4210 5520",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Easy Recall"
      },
      {
        phoneNumber: "+917961234500",
        formattedNumber: "+91 79 6123 4500",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        isPopular: true,
        category: "Easy Recall"
      },
      {
        phoneNumber: "+917972458910",
        formattedNumber: "+91 79 7245 8910",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Easy Recall"
      },
      {
        phoneNumber: "+917983127400",
        formattedNumber: "+91 79 8312 7400",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Easy Recall"
      },
      {
        phoneNumber: "+917949506120",
        formattedNumber: "+91 79 4950 6120",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Easy Recall"
      },
      {
        phoneNumber: "+917968213940",
        formattedNumber: "+91 79 6821 3940",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Easy Recall"
      },
      {
        phoneNumber: "+917973104820",
        formattedNumber: "+91 79 7310 4820",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Easy Recall"
      },
      {
        phoneNumber: "+917984501930",
        formattedNumber: "+91 79 8450 1930",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Easy Recall"
      },
      {
        phoneNumber: "+917941203850",
        formattedNumber: "+91 79 4120 3850",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Easy Recall"
      },
      {
        phoneNumber: "+917962304910",
        formattedNumber: "+91 79 6230 4910",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Easy Recall"
      },
      {
        phoneNumber: "+917974502810",
        formattedNumber: "+91 79 7450 2810",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Easy Recall"
      },
      {
        phoneNumber: "+917985603720",
        formattedNumber: "+91 79 8560 3720",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Easy Recall"
      },
      {
        phoneNumber: "+917946701820",
        formattedNumber: "+91 79 4670 1820",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Easy Recall"
      },
      {
        phoneNumber: "+917967802930",
        formattedNumber: "+91 79 6780 2930",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Easy Recall"
      },
      {
        phoneNumber: "+917978903040",
        formattedNumber: "+91 79 7890 3040",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Easy Recall"
      },
      {
        phoneNumber: "+917989014150",
        formattedNumber: "+91 79 8901 4150",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Easy Recall"
      },
      // Standard Pool
      {
        phoneNumber: "+917943217890",
        formattedNumber: "+91 79 4321 7890",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917965432190",
        formattedNumber: "+91 79 6543 2190",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917976543210",
        formattedNumber: "+91 79 7654 3210",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917987654320",
        formattedNumber: "+91 79 8765 4320",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917941098760",
        formattedNumber: "+91 79 4109 8760",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917962109870",
        formattedNumber: "+91 79 6210 9870",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917973210980",
        formattedNumber: "+91 79 7321 0980",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917984321090",
        formattedNumber: "+91 79 8432 1090",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917945671230",
        formattedNumber: "+91 79 4567 1230",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917967892340",
        formattedNumber: "+91 79 6789 2340",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917978903450",
        formattedNumber: "+91 79 7890 3450",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917989014560",
        formattedNumber: "+91 79 8901 4560",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917941289304",
        formattedNumber: "+91 79 4128 9304",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917962390415",
        formattedNumber: "+91 79 6239 0415",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917973401526",
        formattedNumber: "+91 79 7340 1526",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917984512637",
        formattedNumber: "+91 79 8451 2637",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917945623748",
        formattedNumber: "+91 79 4562 3748",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917966734859",
        formattedNumber: "+91 79 6673 4859",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917977845960",
        formattedNumber: "+91 79 7784 5960",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917988956071",
        formattedNumber: "+91 79 8895 6071",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917949067182",
        formattedNumber: "+91 79 4906 7182",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917960178293",
        formattedNumber: "+91 79 6017 8293",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917971289304",
        formattedNumber: "+91 79 7128 9304",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917982390415",
        formattedNumber: "+91 79 8239 0415",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917943501526",
        formattedNumber: "+91 79 4350 1526",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917964612637",
        formattedNumber: "+91 79 6461 2637",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917975723748",
        formattedNumber: "+91 79 7572 3748",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917986834859",
        formattedNumber: "+91 79 8683 4859",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917947945960",
        formattedNumber: "+91 79 4794 5960",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917968056071",
        formattedNumber: "+91 79 6805 6071",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917979167182",
        formattedNumber: "+91 79 7916 7182",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917980278293",
        formattedNumber: "+91 79 8027 8293",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917941389405",
        formattedNumber: "+91 79 4138 9405",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917962490516",
        formattedNumber: "+91 79 6249 0516",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917973501627",
        formattedNumber: "+91 79 7350 1627",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917984612738",
        formattedNumber: "+91 79 8461 2738",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917945723849",
        formattedNumber: "+91 79 4572 3849",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917966834950",
        formattedNumber: "+91 79 6683 4950",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917977945061",
        formattedNumber: "+91 79 7794 5061",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917988056172",
        formattedNumber: "+91 79 8805 6172",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917949167283",
        formattedNumber: "+91 79 4916 7283",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917960278394",
        formattedNumber: "+91 79 6027 8394",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917971389405",
        formattedNumber: "+91 79 7138 9405",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917982490516",
        formattedNumber: "+91 79 8249 0516",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917943601627",
        formattedNumber: "+91 79 4360 1627",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917964712738",
        formattedNumber: "+91 79 6471 2738",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917975823849",
        formattedNumber: "+91 79 7582 3849",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917986934950",
        formattedNumber: "+91 79 8693 4950",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917947045061",
        formattedNumber: "+91 79 4704 5061",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      },
      {
        phoneNumber: "+917968156172",
        formattedNumber: "+91 79 6815 6172",
        region: "79-Series",
        state: "India",
        type: "Local",
        monthlyRental: 0,
        capabilities: { voice: true, sms: true, bidirectional: true },
        category: "Standard"
      }
    ];
  }
});

// utils/vobiz-helper.ts
var vobiz_helper_exports = {};
__export(vobiz_helper_exports, {
  VOBIZ_NUMBER_CATALOG: () => VOBIZ_NUMBER_CATALOG,
  createVobizSubAccount: () => createVobizSubAccount,
  fetchVobizCallRecording: () => fetchVobizCallRecording,
  getAvailableVobizNumbers: () => getAvailableVobizNumbers,
  getVobizSubAccount: () => getVobizSubAccount,
  pickRotatedDid: () => pickRotatedDid,
  releaseVobizNumber: () => releaseVobizNumber,
  terminateVobizCall: () => terminateVobizCall,
  triggerVobizOutboundCall: () => triggerVobizOutboundCall
});
function pickRotatedDid(pool, seed) {
  const usable = (pool || []).map((n) => String(n || "").trim()).filter(Boolean);
  if (usable.length === 0) return null;
  let hash = 0;
  const text = String(seed || "");
  for (let i = 0; i < text.length; i++) {
    hash = hash * 31 + text.charCodeAt(i) >>> 0;
  }
  return usable[hash % usable.length];
}
async function triggerVobizOutboundCall(supabaseAdmin2, params) {
  const { leadId, profileId, toPhone, campaignId, fromPhone, allowAfterHours } = params;
  if (!isIndianPhoneNumber(toPhone)) {
    console.warn(`[VOBIZ HELPER] Call to ${toPhone} BLOCKED: Non-Indian phone number. Vobiz only supports Indian (+91) destinations.`);
    if (leadId) {
      await supabaseAdmin2.from("leads").update({ voice_call_status: "skipped_international" }).eq("id", leadId);
      try {
        await supabaseAdmin2.from("lead_history").insert({
          lead_id: leadId,
          action_type: "REMARK",
          description: `\u{1F6AB} Outbound AI call blocked: Non-Indian phone number (${toPhone}). Telephony only supports Indian (+91) numbers.`
        });
      } catch (hErr) {
      }
    }
    return {
      success: false,
      error: "NON_INDIAN_NUMBER: Telephony provider only supports Indian (+91) phone numbers."
    };
  }
  const { isWithinWindow, scheduledTime } = computeValidCallingSlot(/* @__PURE__ */ new Date(), "Asia/Kolkata", !!allowAfterHours);
  if (!isWithinWindow) {
    console.warn(`[VOBIZ HELPER] Call to ${toPhone} BLOCKED: Outside allowed calling window (9:00 AM - 7:00 PM IST). Rescheduled for ${scheduledTime.toISOString()}.`);
    if (leadId) {
      await supabaseAdmin2.from("leads").update({
        voice_call_status: "scheduled_callback",
        voice_call_scheduled_at: scheduledTime.toISOString()
      }).eq("id", leadId);
      try {
        await supabaseAdmin2.from("lead_history").insert({
          lead_id: leadId,
          action_type: "REMARK",
          description: `\u{1F552} Outbound call blocked: Outside allowed calling window (9:00 AM - 7:00 PM IST). Rescheduled for ${scheduledTime.toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })} IST.`
        });
      } catch (hErr) {
        console.error("[VOBIZ HELPER] Error writing history entry:", hErr);
      }
    }
    return {
      success: false,
      scheduled: true,
      scheduledTime,
      error: "Calling is strictly prohibited outside 9:00 AM - 7:00 PM IST. Call scheduled for next business window (9:00 AM IST)."
    };
  }
  const { data: profile, error: profErr } = await supabaseAdmin2.from("profiles").select("*").eq("id", profileId).single();
  if (profErr || !profile) {
    return { success: false, error: "User profile not found." };
  }
  const subscriptionStatus = profile.subscription_status?.toLowerCase() || "";
  const subscriptionValidUntil = profile.subscription_valid_until;
  const userEmail = profile.email?.toLowerCase() || "";
  const whitelistedEmails = [
    "rchopra489@gmail.com",
    "infobluesquareinfra@gmail.com",
    "khushiramrealtor@gmail.com",
    "rajivkumaraggarwal81@gmail.com",
    "gnrhomes97@gmail.com",
    "alpinenesthomes01@gmail.com",
    "umangassociates5@gmail.com"
  ];
  const isWhitelisted = whitelistedEmails.includes(userEmail);
  const isSubscriptionExpired = subscriptionValidUntil && new Date(subscriptionValidUntil) < /* @__PURE__ */ new Date();
  const isPaid = (subscriptionStatus === "active" || subscriptionStatus === "trialing" || subscriptionStatus === "pro" || subscriptionStatus === "enterprise") && !isSubscriptionExpired;
  if (!isPaid && !isWhitelisted) {
    return { success: false, error: "SUBSCRIPTION_EXPIRED" };
  }
  const maxConcurrent = profile.voice_concurrency_limit || 3;
  const { data: activeLeads } = await supabaseAdmin2.from("leads").select("id, voice_call_scheduled_at, created_at").eq("user_id", profileId).eq("voice_call_status", "calling");
  const nowTs = Date.now();
  const activeCalls = [];
  for (const c of activeLeads || []) {
    const rawTs = c.voice_call_scheduled_at || c.created_at;
    const updatedAtTime = rawTs ? new Date(rawTs).getTime() : 0;
    const elapsed = nowTs - updatedAtTime;
    if (!updatedAtTime || Number.isNaN(updatedAtTime) || elapsed >= 7 * 60 * 1e3) {
      console.warn(`[VOBIZ HELPER] Auto-recovering stale call stuck for lead ${c.id}`);
      await supabaseAdmin2.from("leads").update({ voice_call_status: "no_answer" }).eq("id", c.id);
    } else {
      activeCalls.push(c);
    }
  }
  if (activeCalls.length >= maxConcurrent && !activeCalls.some((c) => c.id === leadId)) {
    console.warn(`[VOBIZ HELPER] Max concurrency limit (${maxConcurrent}) reached for user ${profileId}. Queuing call for lead ${leadId}.`);
    await supabaseAdmin2.from("leads").update({
      voice_call_status: "queued",
      voice_call_scheduled_at: (/* @__PURE__ */ new Date()).toISOString()
    }).eq("id", leadId);
    return {
      success: true,
      scheduled: true,
      scheduledTime: /* @__PURE__ */ new Date(),
      message: `Call queued (Channel busy: ${activeCalls.length}/${maxConcurrent} active)`
    };
  }
  if (!params.skipCreditCheck) {
    const hasCredits = await hasEnoughCredits(supabaseAdmin2, profileId, 40);
    if (!hasCredits) {
      console.warn(`[VOBIZ HELPER] Outbound call aborted for lead ${leadId}: Insufficient credits for user ${profileId}`);
      await supabaseAdmin2.from("leads").update({ voice_call_status: "failed" }).eq("id", leadId);
      try {
        await supabaseAdmin2.from("lead_history").insert({
          lead_id: leadId,
          action_type: "REMARK",
          description: `\u274C Outbound call aborted: Insufficient Nobo Credits balance. Please recharge AI credits to make calls.`
        });
      } catch (hErr) {
        console.error("[VOBIZ HELPER] Error writing history entry:", hErr);
      }
      return { success: false, error: "Insufficient credits. Please recharge your AI credits." };
    }
  }
  const bi = typeof profile.business_info === "string" ? JSON.parse(profile.business_info) : profile.business_info || {};
  const authId = params.customAuthId || profile.voice_vobiz_auth_id || bi.voice_vobiz_auth_id || bi.kyc_data?.vobizSubAuthId || process.env.VOBIZ_AUTH_ID || "MA_HOSGFZ86";
  const authToken = params.customAuthToken || profile.voice_vobiz_auth_token || bi.voice_vobiz_auth_token || process.env.VOBIZ_AUTH_TOKEN || "RGoIxkVVdY9uRBngaoUSP9Jy0ylLfptistrm2ijpvtM9Yusx6sOjACyOj15FUlzU";
  const isNobogentMaster = profile.email === "rchopra489@gmail.com" || profile.role === "super_admin";
  const masterNumber = process.env.VOBIZ_TEST_NUMBER || null;
  const channelRegistry = loadVoiceChannels({
    profileNumber: profile.voice_vobiz_number,
    businessInfo: bi,
    concurrencyLimit: profile.voice_concurrency_limit
  });
  const channel = channelRegistry.source === "fallback" ? null : pickChannel(channelRegistry.channels, String(leadId || profileId || ""));
  if (channel) {
    console.log(`[VOBIZ HELPER] Dialling on ${channel.label} (auth ${channel.authId || "default"}) \u2014 ${describeCapacity(channelRegistry.channels, channelRegistry.source)}`);
  }
  const sharedPool = VOBIZ_NUMBER_CATALOG.map((n) => n.phoneNumber).filter(Boolean);
  const rotatedNumber = pickRotatedDid(sharedPool, String(leadId || profileId || ""));
  const assignedNumber = channel?.number || fromPhone || rotatedNumber || profile.voice_vobiz_number || bi.claimed_vobiz_number || bi.voice_vobiz_number || (profile.voice_twilio_number?.startsWith("+91") && profile.voice_twilio_number !== "+911171366938" ? profile.voice_twilio_number : null) || (isNobogentMaster ? masterNumber : null);
  if (!assignedNumber) {
    console.warn(`[VOBIZ HELPER] Call aborted for lead ${leadId}: Account ${profile.email} (${profileId}) has NO assigned phone number.`);
    await supabaseAdmin2.from("leads").update({ voice_call_status: "failed" }).eq("id", leadId);
    try {
      await supabaseAdmin2.from("lead_history").insert({
        lead_id: leadId,
        action_type: "REMARK",
        description: `\u274C Outbound call aborted: No dedicated phone number is assigned to your account. Please assign a virtual number in settings to enable calling.`
      });
    } catch (e) {
    }
    return {
      success: false,
      error: "NO_PHONE_NUMBER_ASSIGNED: Outbound calls cannot proceed because no dedicated phone number is assigned to this account."
    };
  }
  let callerId = assignedNumber;
  let appUrl = resolveAppUrl();
  let cleanPhone = toPhone.replace(/\D/g, "");
  if (!cleanPhone.startsWith("+")) {
    if (cleanPhone.length === 10) {
      cleanPhone = "+91" + cleanPhone;
    } else {
      cleanPhone = "+" + cleanPhone;
    }
  }
  if (!params.skipBridgeWarmup) {
    await warmupVoiceBridge(leadId, profileId, campaignId, params.voiceName);
  }
  try {
    await supabaseAdmin2.from("leads").update({
      voice_call_status: "calling",
      voice_call_summary: null,
      voice_call_transcript: null,
      voice_recording_url: null
    }).eq("id", leadId);
  } catch (dbErr) {
    console.warn("[VOBIZ HELPER] Failed to update lead status:", dbErr);
  }
  const defaultAnswerPath = `/api/voice/vobiz/xml?leadId=${encodeURIComponent(leadId)}&profileId=${encodeURIComponent(profileId)}${campaignId ? `&campaignId=${encodeURIComponent(campaignId)}` : ""}${params.voiceName ? `&voiceName=${encodeURIComponent(params.voiceName)}` : ""}&vobizAuthId=${encodeURIComponent(authId)}&vobizAuthToken=${encodeURIComponent(authToken)}`;
  const extraParams = Object.entries(params.answerParams || {}).filter(([, v]) => v !== void 0 && v !== null && v !== "").map(([k, v]) => `&${k}=${encodeURIComponent(String(v))}`).join("");
  const answerUrl = params.answerPath ? /^https?:\/\//i.test(params.answerPath) ? `${params.answerPath}${params.answerPath.includes("?") ? "&" : "?"}leadId=${encodeURIComponent(leadId)}&profileId=${encodeURIComponent(profileId)}${campaignId ? `&campaignId=${encodeURIComponent(campaignId)}` : ""}&vobizAuthId=${encodeURIComponent(authId)}&vobizAuthToken=${encodeURIComponent(authToken)}${extraParams}` : `${appUrl}${params.answerPath}?leadId=${encodeURIComponent(leadId)}&profileId=${encodeURIComponent(profileId)}${campaignId ? `&campaignId=${encodeURIComponent(campaignId)}` : ""}&vobizAuthId=${encodeURIComponent(authId)}&vobizAuthToken=${encodeURIComponent(authToken)}${extraParams}` : `${appUrl}${defaultAnswerPath}`;
  const hangupUrl = `${appUrl}/api/voice/vobiz/status-callback?leadId=${encodeURIComponent(leadId)}&vobizAuthId=${encodeURIComponent(authId)}&vobizAuthToken=${encodeURIComponent(authToken)}`;
  for (const [label, candidate] of [["answer_url", answerUrl], ["hangup_url", hangupUrl]]) {
    if (!isAbsoluteHttpsUrl(candidate)) {
      const problem = describeUrlProblem(candidate);
      console.error(`[VOBIZ HELPER] Refusing to dial lead ${leadId}: ${label} is unusable (${problem}). Value starts with ${JSON.stringify(candidate.slice(0, 12))}`);
      if (leadId) {
        await supabaseAdmin2.from("leads").update({ voice_call_status: "failed" }).eq("id", leadId);
        try {
          await supabaseAdmin2.from("lead_history").insert({
            lead_id: leadId,
            action_type: "REMARK",
            description: `\u274C Outbound call aborted: ${label} is not a valid https URL (${problem}). Check NEXT_PUBLIC_APP_URL for invisible characters.`
          });
        } catch (hErr) {
        }
      }
      return {
        success: false,
        error: `TELEPHONY_URL_INVALID: ${label} is not a valid https URL (${problem}).`
      };
    }
  }
  const requestPayload = {
    from: callerId,
    to: cleanPhone,
    answer_url: answerUrl,
    answer_method: "POST",
    hangup_url: hangupUrl,
    hangup_method: "POST"
  };
  const machineDetection = String(process.env.VOBIZ_MACHINE_DETECTION || "off").toLowerCase().trim();
  if (machineDetection && machineDetection !== "off" && machineDetection !== "false") {
    requestPayload.machine_detection = machineDetection;
  }
  console.log(`[VOBIZ HELPER] Initiating outbound call to ${cleanPhone} from ${callerId} (User: ${profileId})...`);
  try {
    const dialAuthId = channel?.authId || authId;
    const vobizUrl = `https://api.vobiz.ai/api/v1/Account/${dialAuthId}/Call/`;
    const res = await fetch(vobizUrl, {
      method: "POST",
      headers: {
        "X-Auth-ID": dialAuthId,
        "X-Auth-Token": authToken,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(requestPayload)
    });
    const data = await res.json();
    if (!res.ok) {
      console.error("[VOBIZ HELPER] Call creation failed:", data);
      await supabaseAdmin2.from("leads").update({ voice_call_status: "failed" }).eq("id", leadId);
      return {
        success: false,
        error: data.error || data.message || `HTTP ${res.status}: Failed to trigger Vobiz call.`
      };
    }
    const callUuid = data.request_uuid || data.call_uuid || data.api_id;
    console.log(`[VOBIZ HELPER] Outbound call created successfully! UUID: ${callUuid}`);
    if (callUuid) {
      try {
        await supabaseAdmin2.from("leads").update({ voice_call_id: callUuid }).eq("id", leadId);
      } catch (uErr) {
        console.warn("[VOBIZ HELPER] Could not update lead voice_call_id:", uErr);
      }
    }
    return {
      success: true,
      callUuid,
      apiId: data.api_id,
      message: data.message || "Call initiated successfully via Vobiz"
    };
  } catch (err) {
    console.error("[VOBIZ HELPER] Network error initiating Vobiz call:", err);
    return {
      success: false,
      error: err.message || "Network error triggering Vobiz call."
    };
  }
}
async function fetchVobizCallRecording(callUuid, credentialsOrAuthId, rawAuthToken) {
  if (!callUuid) return null;
  let authId = process.env.VOBIZ_AUTH_ID || "MA_HOSGFZ86";
  let authToken = process.env.VOBIZ_AUTH_TOKEN || "RGoIxkVVdY9uRBngaoUSP9Jy0ylLfptistrm2ijpvtM9Yusx6sOjACyOj15FUlzU";
  if (typeof credentialsOrAuthId === "string") {
    authId = credentialsOrAuthId || authId;
    authToken = rawAuthToken || authToken;
  } else if (credentialsOrAuthId && typeof credentialsOrAuthId === "object") {
    authId = credentialsOrAuthId.authId || authId;
    authToken = credentialsOrAuthId.authToken || authToken;
  }
  try {
    const url = `https://api.vobiz.ai/api/v1/Account/${authId}/Recording/?call_uuid=${callUuid}&limit=1`;
    const res = await fetch(url, {
      headers: {
        "X-Auth-ID": authId,
        "X-Auth-Token": authToken
      }
    });
    if (res.ok) {
      const data = await res.json().catch(() => ({}));
      const recording = data.objects?.[0] || data.recordings?.[0] || data;
      return recording?.recording_url || recording?.url || recording?.mp3_url || null;
    }
  } catch (err) {
    console.warn("[VOBIZ HELPER] Error fetching call recording:", err);
  }
  return null;
}
async function terminateVobizCall(callUuid) {
  const authId = process.env.VOBIZ_AUTH_ID || "MA_HOSGFZ86";
  const authToken = process.env.VOBIZ_AUTH_TOKEN || "RGoIxkVVdY9uRBngaoUSP9Jy0ylLfptistrm2ijpvtM9Yusx6sOjACyOj15FUlzU";
  try {
    const url = `https://api.vobiz.ai/api/v1/Account/${authId}/Call/${callUuid}/`;
    const res = await fetch(url, {
      method: "DELETE",
      headers: {
        "X-Auth-ID": authId,
        "X-Auth-Token": authToken
      }
    });
    return res.ok;
  } catch (err) {
    console.error("[VOBIZ HELPER] Error terminating call:", err);
    return false;
  }
}
function getAvailableVobizNumbers() {
  return VOBIZ_NUMBER_CATALOG;
}
async function createVobizSubAccount(params) {
  const authId = process.env.VOBIZ_AUTH_ID || "MA_HOSGFZ86";
  const authToken = process.env.VOBIZ_AUTH_TOKEN || "RGoIxkVVdY9uRBngaoUSP9Jy0ylLfptistrm2ijpvtM9Yusx6sOjACyOj15FUlzU";
  const basicAuth = Buffer.from(`${authId}:${authToken}`).toString("base64");
  const kycMode = params.kycMode || "customer_use";
  const payload = {
    name: params.name,
    email: params.email,
    phone: params.phone || "",
    description: params.description || `Sub-account for ${params.name}`,
    kyc_mode: kycMode,
    business_type: params.entityType === "business" ? "private_limited" : "individual"
  };
  if (params.pan) payload.pan = params.pan;
  if (params.gstin) payload.gstin = params.gstin;
  const url = `https://api.vobiz.ai/api/v1/accounts/${authId}/sub-accounts/`;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Authorization": `Basic ${basicAuth}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok || res.status === 201) {
      const sub = data.sub_account || data;
      const subAuthId = sub.auth_id || sub.id;
      const subAuthToken = sub.auth_token || sub.token;
      console.log(`[VOBIZ SUBACCOUNT] Successfully created subaccount under ${authId}:`, subAuthId);
      return {
        success: true,
        subAuthId,
        subAuthToken,
        subAccount: sub
      };
    }
    if (res.status === 409) {
      console.log(`[VOBIZ SUBACCOUNT] Subaccount ${params.email} already exists on Vobiz. Retrieving...`);
      const listRes = await fetch(url, {
        headers: {
          "Authorization": `Basic ${basicAuth}`,
          "Content-Type": "application/json"
        }
      });
      const listData = await listRes.json().catch(() => ({}));
      const subAccounts = listData.sub_accounts || [];
      const matching = subAccounts.find((s) => s.email?.toLowerCase() === params.email.toLowerCase());
      if (matching) {
        console.log(`[VOBIZ SUBACCOUNT] Found existing subaccount on Vobiz:`, matching.auth_id);
        return {
          success: true,
          subAuthId: matching.auth_id || matching.id,
          subAuthToken: matching.auth_token || matching.token,
          subAccount: matching
        };
      }
    }
    console.warn(`[VOBIZ SUBACCOUNT] Creation error from Vobiz:`, data);
    return {
      success: false,
      error: data.message || data.error || `HTTP ${res.status}: Failed to create Vobiz subaccount.`
    };
  } catch (err) {
    console.error(`[VOBIZ SUBACCOUNT] Network error:`, err.message);
    return {
      success: false,
      error: err.message || "Unable to connect to Vobiz subaccount API."
    };
  }
}
async function getVobizSubAccount(identifier) {
  if (!identifier) return null;
  const authId = process.env.VOBIZ_AUTH_ID || "MA_HOSGFZ86";
  const authToken = process.env.VOBIZ_AUTH_TOKEN || "RGoIxkVVdY9uRBngaoUSP9Jy0ylLfptistrm2ijpvtM9Yusx6sOjACyOj15FUlzU";
  const basicAuth = Buffer.from(`${authId}:${authToken}`).toString("base64");
  const url = `https://api.vobiz.ai/api/v1/accounts/${authId}/sub-accounts/`;
  try {
    const res = await fetch(url, {
      headers: {
        "Authorization": `Basic ${basicAuth}`,
        "Content-Type": "application/json"
      }
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => ({}));
    const subAccounts = data.sub_accounts || [];
    const clean2 = identifier.toLowerCase().trim();
    return subAccounts.find(
      (s) => s.email?.toLowerCase() === clean2 || s.auth_id?.toLowerCase() === clean2 || String(s.id) === clean2
    ) || null;
  } catch (err) {
    console.warn("[VOBIZ HELPER] Error fetching subaccount status:", err.message);
    return null;
  }
}
async function releaseVobizNumber(phoneNumber, subAccountAuthId) {
  try {
    if (!phoneNumber) return false;
    const authId = process.env.VOBIZ_AUTH_ID || "MA_HOSGFZ86";
    const authToken = process.env.VOBIZ_AUTH_TOKEN || "RGoIxkVVdY9uRBngaoUSP9Jy0ylLfptistrm2ijpvtM9Yusx6sOjACyOj15FUlzU";
    let cleanNumber = phoneNumber.replace(/\D/g, "");
    if (!cleanNumber.startsWith("+")) {
      cleanNumber = cleanNumber.startsWith("91") ? "+" + cleanNumber : "+91" + cleanNumber;
    }
    if (subAccountAuthId) {
      console.log(`[VOBIZ HELPER] Unassigning number ${cleanNumber} from subaccount ${subAccountAuthId}...`);
      const res = await fetch(
        `https://api.vobiz.ai/api/v1/account/${authId}/numbers/${encodeURIComponent(cleanNumber)}/assign-subaccount`,
        {
          method: "DELETE",
          headers: {
            "X-Auth-ID": authId,
            "X-Auth-Token": authToken,
            "Content-Type": "application/json"
          }
        }
      ).catch((err) => {
        console.warn("[VOBIZ HELPER] Error unassigning number:", err.message);
        return null;
      });
      if (res && !res.ok) {
        console.warn(`[VOBIZ HELPER] Vobiz unassign response status: ${res.status}`);
      }
    }
    console.log(`[VOBIZ HELPER] Number ${cleanNumber} unassigned and released successfully.`);
    return true;
  } catch (err) {
    console.error("[VOBIZ HELPER] Error releasing Vobiz number:", err.message);
    return false;
  }
}
var init_vobiz_helper = __esm({
  "utils/vobiz-helper.ts"() {
    "use strict";
    init_voice_helper();
    init_credits();
    init_vobiz_catalog();
    init_calling_window();
    init_phone_validation();
    init_app_url();
    init_voice_channels();
  }
});

// scripts/call-bluesquare-batch.ts
var import_supabase_js2 = require("@supabase/supabase-js");
var import_dotenv = __toESM(require("dotenv"));
import_dotenv.default.config({ path: ".env.local" });
var db = (0, import_supabase_js2.createClient)(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  { auth: { persistSession: false } }
);
var PROFILE_ID = "2f62a259-f23b-48ee-a920-c436f36eaa4b";
var FROM_NUMBER = "+917965480905";
var VOBIZ_AUTH_ID = "SA_RUY0ZNCH";
var VOBIZ_AUTH_TOKEN = "kbcjLH5cXccdZkbbgkcucE2L2Jeul0vvXrhRuVQo0YxFQAfbFnQ5bzfReUSqs3oi";
var CAMPAIGN_ID = "0e4a36d9-50ad-4718-b51f-a38fde6dc082";
var VOICE = "Aoede";
var EXCLUDE_NUMBERS = /* @__PURE__ */ new Set([
  "918288835235",
  // operator (test target)
  "7965480905",
  "917965480905",
  // Blue Square DID = the caller ID itself
  "9872490091",
  "919872490091",
  // contact_number
  "9877132623",
  "919877132623"
  // whatsapp_phone_number
]);
var arg = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? Number(hit.split("=")[1]) : fallback;
};
var dryRun = process.argv.includes("--dry-run");
var MAX_CALLS = arg("max", 150);
var PACE_SEC = arg("pace", 38);
var DISPATCH_TIMEOUT_MS = arg("timeout", 30) * 1e3;
var UNTIL = String(arg("untilHour", 20)).padStart(2, "0") + ":" + String(arg("untilMin", 0)).padStart(2, "0");
var GROUP_FILTER = (process.argv.find((a) => a.startsWith("--group="))?.split("=")[1] || "").trim().toLowerCase();
var inGroup = (l) => {
  if (!GROUP_FILTER) return true;
  const csv = String(l.csv_audience || "").toLowerCase();
  if (csv.includes(GROUP_FILTER)) return true;
  const cf = cfOf(l.custom_fields);
  const groups = Array.isArray(cf?.audience_groups) ? cf.audience_groups.map((g) => String(g).toLowerCase()) : [];
  return groups.some((g) => g.includes(GROUP_FILTER));
};
var LOST_RE = /(lost|ni\b|not interested|junk|invalid|already purchased|unqualified|dropped|dead|never picked)/i;
var UNTOUCHED_RE = /^(new lead|new)$/i;
var INCLUDE_WORKED = process.argv.includes("--include-worked");
var WORKED_OK_RE = /^(new lead|new|contacted|requirement taken|plan postponed)$/i;
var JOB_AD_RE = /hiring|vacanc|job\b|career|recruit|internship|walk-?in/i;
var DIALED = /* @__PURE__ */ new Set(["completed", "no_answer", "failed", "calling", "busy", "cancelled"]);
var digits = (p) => String(p ?? "").replace(/\D/g, "");
var cfOf = (v) => {
  try {
    return typeof v === "string" ? JSON.parse(v || "{}") : v || {};
  } catch {
    return {};
  }
};
function normalisePhone(p) {
  let d = digits(p);
  if (!d) return null;
  if (d.length === 10) d = "91" + d;
  else if (d.length === 11 && d.startsWith("0")) d = "91" + d.slice(1);
  if (d.length !== 12 || !d.startsWith("91")) return null;
  if (!/[6-9]/.test(d[2])) return null;
  return "+" + d;
}
function withTimeout(p, ms, label) {
  return Promise.race([
    p,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`timeout ${ms}ms (${label})`)), ms))
  ]);
}
var sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function deadline() {
  const [h, m] = UNTIL.split(":").map(Number);
  const nowUtc = /* @__PURE__ */ new Date();
  const ist = new Date(nowUtc.getTime() + 5.5 * 36e5);
  const targetIst = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate(), h, m, 0, 0);
  return new Date(targetIst - 5.5 * 36e5);
}
async function loadCandidates() {
  const rows = [];
  const PAGE = 1e3;
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await db.from("leads").select("id,name,phone,pipeline_stage,voice_call_status,voice_call_retry_count,booked_time,last_call_at,created_at,custom_fields,opted_out,ad_name,form_name,source").eq("user_id", PROFILE_ID).order("created_at", { ascending: false }).range(from, from + PAGE - 1);
    if (error) throw new Error(`leads read failed: ${error.message}`);
    if (!data?.length) break;
    rows.push(...data);
    if (data.length < PAGE) break;
  }
  const skipped = {};
  const bump = (k) => {
    skipped[k] = (skipped[k] ?? 0) + 1;
  };
  const eligible = rows.filter((l) => {
    if (LOST_RE.test(String(l.pipeline_stage || ""))) {
      bump("lost_or_ni");
      return false;
    }
    const stage = String(l.pipeline_stage || "").trim();
    if (INCLUDE_WORKED ? !WORKED_OK_RE.test(stage) : !UNTOUCHED_RE.test(stage)) {
      bump("stage_excluded");
      return false;
    }
    if (!inGroup(l)) {
      bump("not_in_audience");
      return false;
    }
    if (JOB_AD_RE.test(String(l.ad_name || "")) || JOB_AD_RE.test(String(l.form_name || ""))) {
      bump("job_ad_lead");
      return false;
    }
    const e164 = normalisePhone(l.phone);
    if (!e164) {
      bump("bad_phone");
      return false;
    }
    if (EXCLUDE_NUMBERS.has(e164) || EXCLUDE_NUMBERS.has(digits(e164).slice(-10))) {
      bump("operator_number");
      return false;
    }
    if (l.opted_out === true) {
      bump("opted_out");
      return false;
    }
    const cf = cfOf(l.custom_fields);
    if (cf.opt_out === true || String(cf.opt_out) === "true" || cf.unsubscribed_at) {
      bump("opted_out");
      return false;
    }
    if (l.booked_time) {
      bump("already_booked");
      return false;
    }
    if ((l.voice_call_retry_count ?? 0) > 0 || l.last_call_at) {
      bump("already_contacted");
      return false;
    }
    if (DIALED.has(String(l.voice_call_status || "").toLowerCase())) {
      bump("already_contacted");
      return false;
    }
    return true;
  });
  return { rows, eligible, skipped };
}
async function main() {
  const { rows, eligible, skipped } = await loadCandidates();
  const stopAt = deadline();
  console.log(`
=== BLUE SQUARE REAL-LEAD BATCH ${dryRun ? "(DRY RUN)" : "(LIVE)"} ===`);
  console.log(`total leads            ${rows.length}`);
  console.log(`eligible to dial       ${eligible.length}`);
  console.log(`skipped                ${JSON.stringify(skipped)}`);
  console.log(`campaign               ${CAMPAIGN_ID} (default script, ${VOICE}, hinglish)`);
  console.log(`from                   ${FROM_NUMBER}`);
  console.log(`pace                   \b1 call / ${PACE_SEC}s  (line concurrency 3)`);
  console.log(`max calls              ${MAX_CALLS}`);
  console.log(`stop at                ${UNTIL} IST  ->  ${stopAt.toISOString()}`);
  console.log(`now                    ${(/* @__PURE__ */ new Date()).toISOString()}
`);
  const queue = eligible.slice(0, MAX_CALLS);
  if (dryRun) {
    console.log("[dry] would dial these, newest first:");
    queue.slice(0, 25).forEach((l, i) => {
      const cf = cfOf(l.custom_fields);
      const known = Object.keys(cf).filter((k) => /what_|which_|budget|timeline|looking|config|interested/i.test(k)).length;
      console.log(`  ${String(i + 1).padStart(3)}. ${String(l.name || "(no name)").slice(0, 22).padEnd(24)} stage=${String(l.pipeline_stage || "-").slice(0, 18).padEnd(20)} knownAnswers=${known}`);
    });
    if (queue.length > 25) console.log(`  ... and ${queue.length - 25} more`);
    const minutes = (stopAt.getTime() - Date.now()) / 6e4;
    console.log(`
[dry] window left: ${minutes.toFixed(1)} min -> approx ${Math.floor(minutes * 60 / PACE_SEC)} calls at this pace`);
    return;
  }
  const { triggerVobizOutboundCall: triggerVobizOutboundCall2 } = await Promise.resolve().then(() => (init_vobiz_helper(), vobiz_helper_exports));
  let dispatched = 0;
  let failed = 0;
  let consecutiveFailures = 0;
  const failures = [];
  for (const lead of queue) {
    if (Date.now() >= stopAt.getTime()) {
      console.log(`
STOP: reached ${UNTIL} IST.`);
      break;
    }
    if (consecutiveFailures >= 5) {
      console.log(`
ABORT: 5 consecutive dispatch failures. Last error: ${failures.at(-1)?.error}`);
      break;
    }
    const e164 = normalisePhone(lead.phone);
    let res = null;
    let attemptError = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        res = await withTimeout(
          triggerVobizOutboundCall2(db, {
            leadId: lead.id,
            profileId: PROFILE_ID,
            toPhone: e164,
            fromPhone: FROM_NUMBER,
            campaignId: CAMPAIGN_ID,
            voiceName: VOICE,
            allowAfterHours: true,
            // the 09:00-19:00 gate would otherwise reschedule everything
            skipCreditCheck: false,
            // real calls, so meter them properly
            customAuthId: VOBIZ_AUTH_ID,
            customAuthToken: VOBIZ_AUTH_TOKEN
          }),
          DISPATCH_TIMEOUT_MS,
          `lead ${lead.id} attempt ${attempt}`
        );
        attemptError = "";
        break;
      } catch (e) {
        attemptError = e?.message || "throw";
        if (attempt < 2) await sleep(3e3);
      }
    }
    if (res && (res.success || res.scheduled)) {
      dispatched++;
      consecutiveFailures = 0;
      console.log(`  ok   ${String(dispatched).padStart(3)}  ${String(lead.name || "(no name)").slice(0, 20).padEnd(22)} ${String(lead.pipeline_stage || "-").slice(0, 14).padEnd(16)} ${e164}  ${res.callUuid ?? ""}`);
    } else {
      failed++;
      consecutiveFailures++;
      const err = attemptError || String(res?.error || "unknown");
      failures.push({ lead: lead.id, error: err });
      console.log(`  FAIL ${String(lead.id).slice(0, 8)}  ${e164}  ${err.slice(0, 110)}`);
    }
    await sleep(PACE_SEC * 1e3);
  }
  console.log(`
=== BATCH SUMMARY ===`);
  console.log(`dispatched ${dispatched}   failed ${failed}   remaining in queue ${queue.length - dispatched - failed}`);
  if (failures.length) console.log(`failures: ${JSON.stringify(failures.slice(0, 8), null, 2)}`);
  console.log(`
Read back tomorrow (calls need time to finish and be summarised):
  SELECT voice_call_status, count(*) FROM leads
  WHERE voice_call_status IN ('completed','no_answer','failed','calling') 
    AND updated_at > now() - interval '2 hours'
  GROUP BY 1;

  SELECT name, voice_call_status, custom_fields->>'is_qualified' AS qualified,
         custom_fields->>'budget' AS budget, custom_fields->>'timeline' AS timeline,
         left(voice_call_summary, 200) AS summary
  FROM leads WHERE updated_at > now() - interval '2 hours'
    AND voice_call_status = 'completed' ORDER BY updated_at DESC;
`);
}
main().catch((e) => {
  console.error("FATAL", e);
  process.exit(1);
});
