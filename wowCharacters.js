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

// A single always-increasing number (full XP earned since level 1) so two
// snapshots can be diffed even when the character leveled up in between --
// comparing raw `experience` alone would look like a huge loss right after
// a level-up resets it back toward 0.
function totalXpEarned(level, experience) {
  let total = experience || 0;
  for (let lvl = 1; lvl < level; lvl++) {
    total += XP_TO_NEXT_LEVEL[lvl] || 0;
  }
  return total;
}

const WEEKLY_PROGRESS_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

let snapshotsCollection;
let maxLevelCollection;
let sessionCollection;

function initWowSnapshotsCollection(db) {
  snapshotsCollection = db.collection("wowCharacterSnapshots");
  // One snapshot per character per day -- enough resolution for a weekly
  // delta without the collection growing unbounded on every 4h poll.
  snapshotsCollection.createIndex({ key: 1, day: 1 }, { unique: true }).catch((err) => {
    console.error("Failed to create wow snapshot index:", err);
  });

  maxLevelCollection = db.collection("wowMaxLevelAchievements");
  maxLevelCollection.createIndex({ key: 1 }, { unique: true }).catch((err) => {
    console.error("Failed to create wow max-level index:", err);
  });

  sessionCollection = db.collection("wowCharacterSessions");
  sessionCollection.createIndex({ key: 1 }, { unique: true }).catch((err) => {
    console.error("Failed to create wow session index:", err);
  });
}

function dayString(date) {
  return date.toISOString().slice(0, 10);
}

async function recordDailySnapshot(key, level, experience) {
  if (!snapshotsCollection) return; // Mongo not wired up (e.g. local dev) -- progress just stays unavailable
  try {
    await snapshotsCollection.updateOne(
      { key, day: dayString(new Date()) },
      { $setOnInsert: { key, level, experience, capturedAt: new Date() } },
      { upsert: true }
    );
  } catch (err) {
    console.error(`Failed to record WoW snapshot for ${key}:`, err);
  }
}

// Progress since the oldest snapshot that's still >= 7 days old -- the
// most recent one in that older bucket is the closest available
// approximation of "a week ago" given once-a-day sampling.
async function getWeeklyProgress(key, level, experience) {
  if (!snapshotsCollection) return null;

  try {
    const baseline = await snapshotsCollection
      .find({ key, capturedAt: { $lte: new Date(Date.now() - WEEKLY_PROGRESS_WINDOW_MS) } })
      .sort({ capturedAt: -1 })
      .limit(1)
      .next();

    if (!baseline) return null; // not enough history yet

    return {
      levelsGained: level - baseline.level,
      xpGained: totalXpEarned(level, experience) - totalXpEarned(baseline.level, baseline.experience),
      since: baseline.capturedAt
    };
  } catch (err) {
    console.error(`Failed to compute WoW weekly progress for ${key}:`, err);
    return null;
  }
}

// --- Sparkline history: self-contained, flip INCLUDE_HISTORY to false (or
// delete this block + its one call site in withWeeklyProgress) to revert. ---
const INCLUDE_HISTORY = true;
const HISTORY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

async function getRecentHistory(key) {
  if (!snapshotsCollection) return [];
  try {
    const docs = await snapshotsCollection
      .find({ key, capturedAt: { $gte: new Date(Date.now() - HISTORY_WINDOW_MS) } })
      .sort({ capturedAt: 1 })
      .toArray();
    return docs.map((d) => ({ capturedAt: d.capturedAt, totalXp: totalXpEarned(d.level, d.experience) }));
  } catch (err) {
    console.error(`Failed to load WoW history for ${key}:`, err);
    return [];
  }
}
// --- end sparkline history ---

// --- Max-level (60) achievement tracking: self-contained, drop this block
// + its one call site in withWeeklyProgress to revert. Records (once,
// permanently) when each character first reached level 60, so the UI can
// show "dinged 60 on <date>" plus who got there first. ---
const MAX_LEVEL = 60;
const maxLevelCache = new Map(); // key -> achievedAt, avoids hitting Mongo every request once known

async function getMaxLevelAchievedAt(key, firstName, lastName, level) {
  if (level < MAX_LEVEL) return null;
  if (maxLevelCache.has(key)) return maxLevelCache.get(key);
  if (!maxLevelCollection) return null;

  try {
    const existing = await maxLevelCollection.findOne({ key });
    if (existing) {
      maxLevelCache.set(key, existing.achievedAt);
      return existing.achievedAt;
    }

    // Backfill from snapshot history in case this character hit 60 before
    // we started tracking the milestone -- otherwise everyone already at
    // max level would wrongly show today as their ding date.
    const earliestAtMax = snapshotsCollection
      ? await snapshotsCollection
          .find({ key, level: { $gte: MAX_LEVEL } })
          .sort({ capturedAt: 1 })
          .limit(1)
          .next()
      : null;
    const achievedAt = (earliestAtMax && earliestAtMax.capturedAt) || new Date();

    await maxLevelCollection.updateOne(
      { key },
      { $setOnInsert: { key, firstName, lastName, achievedAt } },
      { upsert: true }
    );
    const stored = await maxLevelCollection.findOne({ key });
    const finalAchievedAt = stored ? stored.achievedAt : achievedAt;
    maxLevelCache.set(key, finalAchievedAt);
    return finalAchievedAt;
  } catch (err) {
    console.error(`Failed to record WoW max-level achievement for ${key}:`, err);
    return null;
  }
}
// --- end max-level achievement tracking ---

// --- Last session tracking: self-contained, drop this block + its one call
// site in withWeeklyProgress to revert. A "session" is bounded by the
// character's own last_login_timestamp changing -- when a poll notices a
// new login timestamp, it finalizes the just-ended session's XP/level
// gain using whatever was last observed for the *previous* login, and only
// keeps it if something actually changed (a login with no XP/level change
// isn't a "session" worth showing, per the ask). Resolution is limited to
// the ~4h poll cadence (CACHE_MAX_AGE_MS), since that's how often we can
// even notice the login timestamp moved.
async function getLastSession(key, firstName, lastName, level, experience, loginTimestamp) {
  if (!sessionCollection || loginTimestamp == null) return null;

  try {
    const existing = await sessionCollection.findOne({ key });
    const now = new Date();

    if (!existing) {
      // First time seeing this character -- seed the baseline, nothing to report yet.
      await sessionCollection.updateOne(
        { key },
        {
          $set: {
            key, firstName, lastName, loginTimestamp,
            baselineLevel: level, baselineExperience: experience,
            lastSeenLevel: level, lastSeenExperience: experience, lastSeenAt: now
          }
        },
        { upsert: true }
      );
      return null;
    }

    if (existing.loginTimestamp === loginTimestamp) {
      // Still the same login -- not finalized yet, just roll the "last
      // seen" stats forward and keep reporting the last completed session.
      await sessionCollection.updateOne({ key }, { $set: { lastSeenLevel: level, lastSeenExperience: experience, lastSeenAt: now } });
      return existing.lastSession || null;
    }

    // Login changed since the last poll -- the previous login's session
    // just ended. Finalize it from what we last actually observed during
    // that login, not the brand-new numbers (which belong to the new one).
    const levelsGained = existing.lastSeenLevel - existing.baselineLevel;
    const xpGained = totalXpEarned(existing.lastSeenLevel, existing.lastSeenExperience) -
      totalXpEarned(existing.baselineLevel, existing.baselineExperience);

    const lastSession = levelsGained > 0 || xpGained > 0
      ? { levelsGained, xpGained, since: new Date(existing.loginTimestamp), until: existing.lastSeenAt }
      : existing.lastSession || null; // no real play happened -- keep showing whatever the last real session was

    await sessionCollection.updateOne(
      { key },
      {
        $set: {
          loginTimestamp, baselineLevel: level, baselineExperience: experience,
          lastSeenLevel: level, lastSeenExperience: experience, lastSeenAt: now, lastSession
        }
      }
    );

    return lastSession;
  } catch (err) {
    console.error(`Failed to compute WoW last session for ${key}:`, err);
    return null;
  }
}
// --- end last session tracking ---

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

// Best-effort only -- a character with no renderable portrait (or a media
// fetch hiccup) shouldn't take down the whole character lookup over it.
async function fetchAvatarUrl(slug, accessToken) {
  const url = `${PROFILE_BASE_URL}/${encodeURIComponent(slug)}/character-media?namespace=${NAMESPACE}&locale=en_US`;
  try {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
    if (!res.ok) return null;
    const data = await res.json();
    const avatar = (data.assets || []).find((a) => a.key === "avatar");
    return avatar ? avatar.value : null;
  } catch (err) {
    console.error(`Failed to fetch character media for ${slug}:`, err);
    return null;
  }
}

// Shared by class icons and profession icons: both are "detail resource
// -> media link -> icon asset" two-hop lookups, just starting from a
// different WowLink.
async function fetchIconUrlViaMediaLink(detailHref, accessToken) {
  try {
    const detailRes = await fetch(detailHref, { headers: { Authorization: `Bearer ${accessToken}` } });
    if (!detailRes.ok) return null;
    const detail = await detailRes.json();
    const mediaHref = detail.media && detail.media.key && detail.media.key.href;
    if (!mediaHref) return null;

    const mediaRes = await fetch(mediaHref, { headers: { Authorization: `Bearer ${accessToken}` } });
    if (!mediaRes.ok) return null;
    const mediaData = await mediaRes.json();
    const icon = (mediaData.assets || []).find((a) => a.key === "icon");
    return icon ? icon.value : null;
  } catch (err) {
    console.error(`Failed to fetch icon via ${detailHref}:`, err);
    return null;
  }
}

// Class icons are shared across every character of that class, so they're
// cached by class id (not per-character) -- at most 13 lookups ever per
// server run, however many characters are on the roster. Only successful
// lookups are cached, and concurrent lookups for the same class share one
// in-flight request -- otherwise two same-class characters fetched at once
// could race (one succeeds, one hits a transient failure) and whichever
// finishes last would permanently poison the shared cache with null for
// every character of that class.
const classIconCache = new Map(); // classId -> iconUrl
const classIconRequests = new Map(); // classId -> in-flight promise

async function getClassIconUrl(classId, classHref, accessToken) {
  if (classId == null || !classHref) return null;
  if (classIconCache.has(classId)) return classIconCache.get(classId);
  if (classIconRequests.has(classId)) return classIconRequests.get(classId);

  const request = fetchIconUrlViaMediaLink(classHref, accessToken).then((iconUrl) => {
    if (iconUrl != null) classIconCache.set(classId, iconUrl);
    classIconRequests.delete(classId);
    return iconUrl;
  });
  classIconRequests.set(classId, request);
  return request;
}

// Same idea for professions -- cached by profession id, shared across every
// character that has that profession.
const professionIconCache = new Map(); // professionId -> iconUrl
const professionIconRequests = new Map(); // professionId -> in-flight promise

async function getProfessionIconUrl(professionId, professionHref, accessToken) {
  if (professionId == null || !professionHref) return null;
  if (professionIconCache.has(professionId)) return professionIconCache.get(professionId);
  if (professionIconRequests.has(professionId)) return professionIconRequests.get(professionId);

  const request = fetchIconUrlViaMediaLink(professionHref, accessToken).then((iconUrl) => {
    if (iconUrl != null) professionIconCache.set(professionId, iconUrl);
    professionIconRequests.delete(professionId);
    return iconUrl;
  });
  professionIconRequests.set(professionId, request);
  return request;
}

// Item level is static per item id on this server (gear doesn't change
// level after the fact), so it's cached globally and shared across every
// character that happens to have the same item equipped. Only successful
// lookups are cached -- a transient failure (e.g. hitting Blizzard's rate
// limit while averaging a whole roster's gear at once) shouldn't poison the
// cache with a permanent null.
const itemLevelCache = new Map(); // itemId -> level

async function getItemLevel(itemId, itemHref, accessToken) {
  if (itemId == null || !itemHref) return null;
  if (itemLevelCache.has(itemId)) return itemLevelCache.get(itemId);

  try {
    const res = await fetch(itemHref, { headers: { Authorization: `Bearer ${accessToken}` } });
    if (!res.ok) return null;
    const data = await res.json();
    const level = typeof data.level === "number" ? data.level : null;
    if (level != null) itemLevelCache.set(itemId, level);
    return level;
  } catch (err) {
    console.error(`Failed to fetch item level for item ${itemId}:`, err);
    return null;
  }
}

// Mirrors Blizzard's own average item level calc: averages equipped gear,
// counting two-handed weapons twice (they fill both hand slots) and
// skipping the purely cosmetic shirt/tabard slots.
async function computeItemLevel(equipmentHref, accessToken) {
  if (!equipmentHref) return null;

  let equipmentData;
  try {
    const res = await fetch(equipmentHref, { headers: { Authorization: `Bearer ${accessToken}` } });
    if (!res.ok) return null;
    equipmentData = await res.json();
  } catch (err) {
    console.error(`Failed to fetch equipment via ${equipmentHref}:`, err);
    return null;
  }

  const equippedItems = Array.isArray(equipmentData.equipped_items) ? equipmentData.equipped_items : [];
  const relevant = equippedItems.filter(
    (eq) => eq.slot && eq.slot.type !== "SHIRT" && eq.slot.type !== "TABARD"
  );
  if (relevant.length === 0) return null;

  const weighted = await mapWithConcurrency(relevant, MAX_CONCURRENT_REQUESTS, async (eq) => {
    const itemId = eq.item && eq.item.id;
    const itemHref = eq.item && eq.item.key && eq.item.key.href;
    const level = await getItemLevel(itemId, itemHref, accessToken);
    if (level == null) return null;
    const weight = eq.inventory_type && eq.inventory_type.type === "TWOHWEAPON" ? 2 : 1;
    return { level, weight };
  });

  const valid = weighted.filter(Boolean);
  if (valid.length === 0) return null;

  const totalWeight = valid.reduce((sum, v) => sum + v.weight, 0);
  const weightedSum = valid.reduce((sum, v) => sum + v.level * v.weight, 0);
  return Math.round(weightedSum / totalWeight);
}

// Item icons are also static per item id -- cached globally like item
// level, and likewise only cached on success (see getItemLevel).
const itemIconCache = new Map(); // itemId -> iconUrl

async function getItemIconUrl(itemId, mediaHref, accessToken) {
  if (itemId == null || !mediaHref) return null;
  if (itemIconCache.has(itemId)) return itemIconCache.get(itemId);

  try {
    const res = await fetch(mediaHref, { headers: { Authorization: `Bearer ${accessToken}` } });
    if (!res.ok) return null;
    const mediaData = await res.json();
    const icon = (mediaData.assets || []).find((a) => a.key === "icon");
    const iconUrl = icon ? icon.value : null;
    if (iconUrl != null) itemIconCache.set(itemId, iconUrl);
    return iconUrl;
  } catch (err) {
    console.error(`Failed to fetch icon for item ${itemId}:`, err);
    return null;
  }
}

// Equipped-item slot order, for displaying gear in a sensible reading order
// rather than whatever order Blizzard happens to return.
const SLOT_ORDER = [
  "HEAD", "NECK", "SHOULDER", "BACK", "CHEST", "SHIRT", "TABARD", "WRIST",
  "HANDS", "WAIST", "LEGS", "FEET", "FINGER_1", "FINGER_2", "TRINKET_1",
  "TRINKET_2", "MAIN_HAND", "OFF_HAND", "RANGED"
];

// Builds a plain-text, newline-joined tooltip (requirements, armor/weapon
// stats, enchant bonuses, proc effects) straight from fields the equipment
// response already includes -- no extra API call needed.
function buildItemTooltip(eq, level) {
  const lines = [];
  if (level != null) lines.push(`Item Level ${level}`);
  if (eq.requirements && eq.requirements.level && eq.requirements.level.display_string) {
    lines.push(eq.requirements.level.display_string);
  }
  if (eq.armor && eq.armor.display && eq.armor.display.display_string) {
    lines.push(eq.armor.display.display_string);
  }
  if (eq.weapon) {
    const { damage, attack_speed: attackSpeed, dps } = eq.weapon;
    if (damage && damage.display_string) lines.push(damage.display_string);
    if (attackSpeed && attackSpeed.display_string) lines.push(attackSpeed.display_string);
    if (dps && dps.display_string) lines.push(dps.display_string);
  }
  (eq.stats || []).forEach((s) => {
    if (s.display && s.display.display_string) lines.push(s.display.display_string);
  });
  (eq.spells || []).forEach((s) => {
    if (s.description) lines.push(s.description);
  });
  return lines.join("\n");
}

async function mapEquippedItem(eq, accessToken) {
  const itemId = eq.item && eq.item.id;
  const itemHref = eq.item && eq.item.key && eq.item.key.href;
  const mediaHref = eq.media && eq.media.key && eq.media.key.href;

  const [level, iconUrl] = await Promise.all([
    getItemLevel(itemId, itemHref, accessToken),
    getItemIconUrl(itemId, mediaHref, accessToken)
  ]);

  return {
    slot: eq.slot && eq.slot.type,
    slotName: unwrapLocalized(eq.slot && eq.slot.name),
    name: unwrapLocalized(eq.name),
    quality: eq.quality && eq.quality.type,
    itemLevel: level,
    iconUrl,
    tooltip: buildItemTooltip(eq, level)
  };
}

// Gear: fetched lazily (one extra request) only when a player clicks into a
// character, cached the same way as professions.
const gearCache = new Map(); // key -> { data, fetchedAt }

async function fetchGearFromBlizzard(firstName, lastName, accessToken) {
  const slug = `${firstName}-${lastName}`.toLowerCase();
  const url = `${PROFILE_BASE_URL}/${encodeURIComponent(slug)}/equipment?namespace=${NAMESPACE}&locale=en_US`;

  const res = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!res.ok) throw fail(`Blizzard equipment request failed: ${res.status}`, res.status === 404 ? 404 : 502);

  const data = await res.json();
  const equippedItems = Array.isArray(data.equipped_items) ? data.equipped_items : [];

  const items = await mapWithConcurrency(equippedItems, MAX_CONCURRENT_REQUESTS, (eq) =>
    mapEquippedItem(eq, accessToken)
  );
  items.sort((a, b) => SLOT_ORDER.indexOf(a.slot) - SLOT_ORDER.indexOf(b.slot));

  return { items };
}

async function getCharacterGear(firstName, lastName) {
  if (!firstName || !lastName) throw fail("firstName and lastName are required", 400);

  const key = characterKey(firstName, lastName);
  const cached = gearCache.get(key);
  const isStale = !cached || Date.now() - cached.fetchedAt >= CACHE_MAX_AGE_MS;

  if (!isStale) return cached.data;

  try {
    const accessToken = await getAccessToken();
    const data = await fetchGearFromBlizzard(firstName, lastName, accessToken);
    gearCache.set(key, { data, fetchedAt: Date.now() });
    return data;
  } catch (err) {
    if (cached) return cached.data; // serve stale rather than a hard failure
    throw err;
  }
}

async function fetchCharacterFromBlizzard(firstName, lastName, accessToken) {
  const slug = `${firstName}-${lastName}`.toLowerCase();
  const url = `${PROFILE_BASE_URL}/${encodeURIComponent(slug)}?namespace=${NAMESPACE}&locale=en_US`;

  const [res, avatarUrl] = await Promise.all([
    fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } }),
    fetchAvatarUrl(slug, accessToken)
  ]);

  if (!res.ok) throw fail(`Blizzard character request failed: ${res.status}`, res.status === 404 ? 404 : 502);

  const data = await res.json();

  const { xpToNextLevel, xpPercent } = getXpProgress(data.level, data.experience);
  const key = characterKey(firstName, lastName);
  await recordDailySnapshot(key, data.level, data.experience);

  const classIconUrl = await getClassIconUrl(
    data.character_class && data.character_class.id,
    data.character_class && data.character_class.key && data.character_class.key.href,
    accessToken
  );

  const itemLevel = await computeItemLevel(data.equipment && data.equipment.href, accessToken);

  return {
    firstName,
    lastName,
    name: data.name,
    surname: data.surname,
    class: unwrapLocalized(data.character_class && data.character_class.name),
    classIconUrl,
    level: data.level,
    experience: data.experience,
    xpToNextLevel,
    xpPercent,
    itemLevel,
    lastLoginTimestamp: data.last_login_timestamp,
    avatarUrl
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

async function withWeeklyProgress(data) {
  if (data.error) return data;
  const key = characterKey(data.firstName, data.lastName);
  const weekly = await getWeeklyProgress(key, data.level, data.experience);
  // See the "Sparkline history" block above -- drop this one line to revert.
  const history = INCLUDE_HISTORY ? await getRecentHistory(key) : [];
  const maxLevelAchievedAt = await getMaxLevelAchievedAt(key, data.firstName, data.lastName, data.level);
  const lastSession = await getLastSession(key, data.firstName, data.lastName, data.level, data.experience, data.lastLoginTimestamp);
  return {
    ...data,
    weeklyLevelsGained: weekly ? weekly.levelsGained : null,
    weeklyXpGained: weekly ? weekly.xpGained : null,
    history,
    maxLevelAchievedAt,
    lastSession
  };
}

async function getOneCharacter(firstName, lastName, accessToken) {
  const key = characterKey(firstName, lastName);
  const cached = characterCache.get(key);
  const isStale = !cached || Date.now() - cached.fetchedAt >= CACHE_MAX_AGE_MS;

  if (!isStale) return withWeeklyProgress(cached.data);

  try {
    const data = await fetchCharacterFromBlizzard(firstName, lastName, accessToken);
    characterCache.set(key, { data, fetchedAt: Date.now() });
    return withWeeklyProgress(data);
  } catch (err) {
    if (cached) return withWeeklyProgress(cached.data); // serve stale rather than drop the character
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

// Professions aren't part of the leaderboard payload -- they're fetched
// lazily (one extra request) only when a player clicks into a character,
// cached the same way as the main profile so repeat clicks are free.
const professionsCache = new Map(); // key -> { data, fetchedAt }

async function mapProfessionTier(tier, accessToken) {
  const iconUrl = await getProfessionIconUrl(
    tier.profession && tier.profession.id,
    tier.profession && tier.profession.key && tier.profession.key.href,
    accessToken
  );

  return {
    name: tier.profession && tier.profession.name,
    skillPoints: tier.tiers ? tier.tiers[tier.tiers.length - 1].skill_points : tier.skill_points,
    maxSkillPoints: tier.tiers ? tier.tiers[tier.tiers.length - 1].max_skill_points : tier.max_skill_points,
    iconUrl
  };
}

async function fetchProfessionsFromBlizzard(firstName, lastName, accessToken) {
  const slug = `${firstName}-${lastName}`.toLowerCase();
  const url = `${PROFILE_BASE_URL}/${encodeURIComponent(slug)}/professions?namespace=${NAMESPACE}&locale=en_US`;

  const res = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!res.ok) throw fail(`Blizzard professions request failed: ${res.status}`, res.status === 404 ? 404 : 502);

  const data = await res.json();

  const [primaries, secondaries] = await Promise.all([
    Promise.all((data.primaries || []).map((p) => mapProfessionTier(p, accessToken))),
    Promise.all((data.secondaries || []).map((p) => mapProfessionTier(p, accessToken)))
  ]);

  return { primaries, secondaries };
}

async function getCharacterProfessions(firstName, lastName) {
  if (!firstName || !lastName) throw fail("firstName and lastName are required", 400);

  const key = characterKey(firstName, lastName);
  const cached = professionsCache.get(key);
  const isStale = !cached || Date.now() - cached.fetchedAt >= CACHE_MAX_AGE_MS;

  if (!isStale) return cached.data;

  try {
    const accessToken = await getAccessToken();
    const data = await fetchProfessionsFromBlizzard(firstName, lastName, accessToken);
    professionsCache.set(key, { data, fetchedAt: Date.now() });
    return data;
  } catch (err) {
    if (cached) return cached.data; // serve stale rather than a hard failure
    throw err;
  }
}

module.exports = { getCharacterLeaderboard, getCharacterProfessions, getCharacterGear, initWowSnapshotsCollection };
