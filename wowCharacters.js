// Proxies Blizzard's WoW character profile API server-side so the OAuth
// client secret never reaches the browser. Mirrors externalData.js's
// stale-cache-is-better-than-a-hard-failure pattern, but keyed per
// character (one slow/missing character shouldn't blank out the whole
// leaderboard) and with a shorter TTL since the frontend polls every 4-8h.

const TOKEN_URL = "https://oauth.battle.net/token";
const PROFILE_BASE_URL = "https://us.api.blizzard.com/profile/wow/character";
const NAMESPACE = "profile-forever-us";

// Matches the frontend's fastest refresh option (4h) -- no point caching
// longer than the shortest interval anything will ever ask for.
const CACHE_MAX_AGE_MS = 4 * 60 * 60 * 1000;

// Blizzard tokens are typically valid ~24h; refresh a bit early so a
// request never races an about-to-expire token.
const TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;

const MAX_CONCURRENT_REQUESTS = 8;

// This server's own leveling curve (not a Blizzard-exposed value) -- XP
// needed to go from each level to the next. Level 60 is max, no next level.
const XP_TO_NEXT_LEVEL = {
  1: 400, 2: 900, 3: 1400, 4: 2100, 5: 2800, 6: 3600, 7: 4500, 8: 5400,
  9: 6500, 10: 7600, 11: 8800, 12: 10100, 13: 11400, 14: 12900, 15: 14400,
  16: 16000, 17: 17700, 18: 19400, 19: 21300, 20: 23200, 21: 25200,
  22: 27300, 23: 29400, 24: 31700, 25: 34000, 26: 36400, 27: 38900,
  28: 41400, 29: 44300, 30: 47400, 31: 50800, 32: 54500, 33: 58600,
  34: 62800, 35: 67100, 36: 71600, 37: 76100, 38: 80800, 39: 85700,
  40: 90700, 41: 95800, 42: 101000, 43: 106300, 44: 111800, 45: 117500,
  46: 123200, 47: 129100, 48: 135100, 49: 141200, 50: 147500, 51: 153900,
  52: 160400, 53: 167100, 54: 173900, 55: 180800, 56: 187900, 57: 195000,
  58: 202300, 59: 209800, 60: 0
};

function getXpProgress(level, experience) {
  const xpToNextLevel = XP_TO_NEXT_LEVEL[level];
  if (!xpToNextLevel || experience == null) return { xpToNextLevel: null, xpPercent: null };
  const xpPercent = Math.min(100, Math.round((experience / xpToNextLevel) * 1000) / 10);
  return { xpToNextLevel, xpPercent };
}

let cachedToken = null; // { accessToken, expiresAt }
let tokenRequest = null; // in-flight promise, so concurrent callers share one fetch

const characterCache = new Map(); // key -> { data, fetchedAt }

function fail(message, statusCode) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function characterKey(firstName, lastName) {
  return `${firstName}-${lastName}`.toLowerCase();
}

// Blizzard's localized fields collapse to plain strings when a `locale` is
// passed, but defend against the {en_US: "..."} shape too in case that ever
// changes server-side.
function unwrapLocalized(value) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") return value.en_US || Object.values(value)[0] || null;
  return null;
}

async function getAccessToken() {
  if (cachedToken && Date.now() < cachedToken.expiresAt - TOKEN_REFRESH_BUFFER_MS) {
    return cachedToken.accessToken;
  }

  if (!tokenRequest) {
    tokenRequest = (async () => {
      const clientId = process.env.BLIZZARD_CLIENT_ID;
      const clientSecret = process.env.BLIZZARD_CLIENT_SECRET;
      if (!clientId || !clientSecret) {
        throw fail("Missing BLIZZARD_CLIENT_ID/BLIZZARD_CLIENT_SECRET in .env", 500);
      }

      const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
      const res = await fetch(TOKEN_URL, {
        method: "POST",
        headers: {
          Authorization: `Basic ${basicAuth}`,
          "Content-Type": "application/x-www-form-urlencoded"
        },
        body: "grant_type=client_credentials"
      });

      if (!res.ok) throw fail(`Blizzard token request failed: ${res.status}`, 502);

      const data = await res.json();
      cachedToken = {
        accessToken: data.access_token,
        expiresAt: Date.now() + data.expires_in * 1000
      };
      return cachedToken.accessToken;
    })();

    try {
      return await tokenRequest;
    } finally {
      tokenRequest = null;
    }
  }

  return tokenRequest;
}

async function fetchCharacterFromBlizzard(firstName, lastName, accessToken) {
  const slug = `${firstName}-${lastName}`.toLowerCase();
  const url = `${PROFILE_BASE_URL}/${encodeURIComponent(slug)}?namespace=${NAMESPACE}&locale=en_US`;

  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` }
  });

  if (!res.ok) throw fail(`Blizzard character request failed: ${res.status}`, res.status === 404 ? 404 : 502);

  const data = await res.json();

  const { xpToNextLevel, xpPercent } = getXpProgress(data.level, data.experience);

  return {
    firstName,
    lastName,
    name: data.name,
    surname: data.surname,
    class: unwrapLocalized(data.character_class && data.character_class.name),
    level: data.level,
    experience: data.experience,
    xpToNextLevel,
    xpPercent,
    lastLoginTimestamp: data.last_login_timestamp
  };
}

// Runs `items` through `worker` with at most `limit` in flight at once --
// an "unlimited" character list shouldn't fire hundreds of simultaneous
// requests at Blizzard.
async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function runNext() {
    const i = nextIndex++;
    if (i >= items.length) return;
    results[i] = await worker(items[i], i);
    return runNext();
  }

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runNext));
  return results;
}

async function getOneCharacter(firstName, lastName, accessToken) {
  const key = characterKey(firstName, lastName);
  const cached = characterCache.get(key);
  const isStale = !cached || Date.now() - cached.fetchedAt >= CACHE_MAX_AGE_MS;

  if (!isStale) return cached.data;

  try {
    const data = await fetchCharacterFromBlizzard(firstName, lastName, accessToken);
    characterCache.set(key, { data, fetchedAt: Date.now() });
    return data;
  } catch (err) {
    if (cached) return cached.data; // serve stale rather than drop the character
    return { firstName, lastName, error: err.message || "Failed to load character" };
  }
}

// `characters` is [{ firstName, lastName }, ...], as maintained by the
// frontend page. Returns one entry per input character, in the same order;
// entries that failed and have no prior cache carry an `error` field instead
// of name/class/level/lastLoginTimestamp.
async function getCharacterLeaderboard(characters) {
  if (!Array.isArray(characters) || characters.length === 0) {
    throw fail("characters must be a non-empty array", 400);
  }

  for (const c of characters) {
    if (!c || typeof c.firstName !== "string" || typeof c.lastName !== "string" || !c.firstName || !c.lastName) {
      throw fail("Each character needs a non-empty firstName and lastName", 400);
    }
  }

  const accessToken = await getAccessToken();

  return mapWithConcurrency(characters, MAX_CONCURRENT_REQUESTS, (c) =>
    getOneCharacter(c.firstName, c.lastName, accessToken)
  );
}

module.exports = { getCharacterLeaderboard };
