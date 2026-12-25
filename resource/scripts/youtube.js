/*
 * YouTube 增强（去广告 / 锁屏后台播放 / 画中画 / DualSubs 解耦）：Quantumult X 与 Loon 共用
 *
 * 覆盖四类钩子（同一份脚本自动识别请求/响应与 Loon/QX 运行时，零外部依赖）：
 *   1) 请求应答 initplayback POST（QX/Loon 均由脚本返回空白无轨 MP4；Loon 请求头条件重写在 HTTP/2 下不可靠，弃用）
 *      → 迫使新版 YouTube / YouTube Music App 从加密 Onesie/UMP 回退到可解密的 v1/player 与 v1/get_watch；
 *   2) 请求应答 v1/player/ad_break → 返回 HTTP 200 空 Protobuf（拦截 20.43+/21.x 中插广告）；
 *   3) 请求改写 v1/player & v1/get_watch（清理广告协商 + 写入 DualSubs 标志）与 v1/browse（仅 YT Music
 *      MPLYt_ 歌词请求追加 subtype=Translate，主 App 首页请求零改动直通、不重编码请求体）；
 *   4) 响应改写 v1/player / get_watch / browse / next / search / reel_watch_sequence / account/get_setting / guide
 *      → 清理视频与信息流/伴随/延迟插入/Shorts 广告；开启 playabilityStatus.playableInBackground(4) +
 *      backgroundAbility(11->64657230) + PiP(21->151635310) 与设置页开关；解锁 DualSubs 字幕翻译菜单。
 *
 * 跨运行时契约：
 *   QX   $request/$response.bodyBytes (ArrayBuffer)，$done({ bodyBytes }) / $done({ path, url }) / $done({ status, headers, body/bodyBytes })，$prefs
 *   Loon $request/$response.body (Uint8Array)，      $done({ body }) / $done({ url }) / $done({ response: { status, headers, body } })，$persistentStore
 */

// 底部栏过滤项（SPunlimited=Premium 推广，FEuploads=上传按钮，FEmusic_immersive=音乐选段）
const BLOCK_GUIDE_IDS = ["SPunlimited", "FEuploads", "FEmusic_immersive"];
// 是否隐藏首页/搜索里的 Shorts 货架（默认关闭，仅去广告）
const BLOCK_SHORTS_SHELF = false;

const CACHE_KEY = "proxy-toolkit.youtube.adcache";
const CACHE_VER = "2.0";
const CACHE_LIMIT = 200;

// 供 YouTube iOS App 字幕「自动翻译」菜单使用的语言列表（触发 DualSubs 拦截 /api/timedtext）
const TRANSLATION_LANGS = [
  ["zh-Hans", "中文（简体）"],
  ["zh-Hant", "中文（繁體）"],
  ["en", "English"],
  ["ja", "日本語"],
  ["ko", "한국어"],
  ["fr", "Français"],
  ["de", "Deutsch"],
  ["es", "Español"],
  ["ru", "Русский"],
  ["pt", "Português"],
  ["it", "Italiano"],
  ["vi", "Tiếng Việt"],
  ["th", "ไทย"],
  ["id", "Bahasa Indonesia"],
  ["ar", "العربية"],
];

const IS_QX = typeof $task !== "undefined";
const IS_RESP = typeof $response !== "undefined" && $response !== null;

function readStore(key) {
  try {
    return IS_QX ? $prefs.valueForKey(key) : $persistentStore.read(key);
  } catch (e) {
    return null;
  }
}

function writeStore(key, val) {
  try {
    return IS_QX ? $prefs.setValueForKey(val, key) : $persistentStore.write(val, key);
  } catch (e) {
    return false;
  }
}

function getHeader(headers, name) {
  if (!headers) return "";
  const target = name.toLowerCase();
  const keys = Object.keys(headers);
  for (let i = 0; i < keys.length; i++) {
    if (keys[i].toLowerCase() === target) return String(headers[keys[i]]);
  }
  return "";
}

function getBodyBytes(obj) {
  if (!obj) return null;
  const b = IS_QX ? obj.bodyBytes : obj.body;
  if (!b) return null;
  if (b instanceof Uint8Array) return b;
  if (ArrayBuffer.isView(b)) return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  if (b instanceof ArrayBuffer || Object.prototype.toString.call(b) === "[object ArrayBuffer]") {
    return new Uint8Array(b);
  }
  return null;
}

function toArrayBuffer(bytes) {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

function doneBody(bytes) {
  if (!bytes) {
    $done({});
    return;
  }
  if (IS_QX) {
    $done({ bodyBytes: toArrayBuffer(bytes) });
  } else {
    $done({ body: bytes });
  }
}

function doneUrl(nextUrl) {
  if (!nextUrl) {
    $done({});
    return;
  }
  if (IS_QX) {
    const m = /^https?:\/\/[^/?#]+(\/[^#]*)?/i.exec(nextUrl);
    if (!m) {
      $done({});
      return;
    }
    $done({ path: m[1] || "/", url: nextUrl });
  } else {
    $done({ url: nextUrl });
  }
}

function doneAnswer(status, headers, bodyBytes) {
  if (IS_QX) {
    const res = {
      status: "HTTP/1.1 " + status + (status === 200 ? " OK" : " Status"),
      headers: headers || {},
    };
    if (bodyBytes && bodyBytes.length) res.bodyBytes = toArrayBuffer(bodyBytes);
    else res.body = "";
    $done(res);
  } else {
    $done({
      response: {
        status: status,
        headers: headers || {},
        body: bodyBytes || new Uint8Array(0),
      },
    });
  }
}

// ============================================================
// 最小无轨 MP4（144B：28B ftyp + 116B moov/108B mvhd，用于 initplayback POST 回退）
// ============================================================
function mp4Box(type, payload) {
  const len = 8 + payload.length;
  const out = new Uint8Array(len);
  out[0] = (len >>> 24) & 255;
  out[1] = (len >>> 16) & 255;
  out[2] = (len >>> 8) & 255;
  out[3] = len & 255;
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  return out;
}

const EMPTY_MP4 = (() => {
  // mvhd v0 payload = 100B（12B head + 4B timescale + 4B dur + 6B rate/vol + 10B rsv + 36B matrix + 24B pre + 4B next_track_ID）
  const mvhd = new Uint8Array(100);
  mvhd[14] = 3;
  mvhd[15] = 232; // timescale = 1000
  mvhd[21] = 1; // rate = 1.0
  mvhd[24] = 1; // volume = 1.0
  mvhd[37] = 1; // matrix[0]
  mvhd[53] = 1; // matrix[4]
  mvhd[68] = 64; // matrix[8]
  mvhd[99] = 1; // next_track_ID = 1
  const ftyp = mp4Box("ftyp", new Uint8Array([105, 115, 111, 109, 0, 0, 2, 0, 105, 115, 111, 109, 105, 115, 111, 50, 109, 112, 52, 49]));
  const moov = mp4Box("moov", mp4Box("mvhd", mvhd));
  const out = new Uint8Array(ftyp.length + moov.length);
  out.set(ftyp, 0);
  out.set(moov, ftyp.length);
  return out;
})();

// ============================================================
// UTF-8 编解码（优先原生，降级纯 JS）
// ============================================================
const _enc = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;
const _dec = typeof TextDecoder !== "undefined" ? new TextDecoder("utf-8") : null;

function utf8Encode(str) {
  if (_enc) return _enc.encode(str);
  const out = [];
  for (let i = 0; i < str.length; i++) {
    let cp = str.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < str.length) {
      const lo = str.charCodeAt(++i);
      cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
    }
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  }
  return new Uint8Array(out);
}

function utf8Decode(bytes) {
  if (_dec) return _dec.decode(bytes);
  let out = "";
  for (let i = 0; i < bytes.length; ) {
    const b0 = bytes[i++];
    if (b0 < 0x80) out += String.fromCharCode(b0);
    else if ((b0 & 0xe0) === 0xc0) out += String.fromCharCode(((b0 & 0x1f) << 6) | (bytes[i++] & 0x3f));
    else if ((b0 & 0xf0) === 0xe0) out += String.fromCharCode(((b0 & 0x0f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f));
    else {
      const cp = (((b0 & 0x07) << 18) | ((bytes[i++] & 0x3f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f)) - 0x10000;
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    }
  }
  return out;
}

// ============================================================
// 零依赖无损 Protobuf Wire 编解码（算术 varint，避开 32 位移位溢出）
// ============================================================
function encodeVarint(n) {
  const out = [];
  let v = n;
  while (v >= 128) {
    out.push((v % 128) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return new Uint8Array(out);
}

function readVarintNum(buf, state) {
  let val = 0;
  let mult = 1;
  while (state.pos < buf.length) {
    const b = buf[state.pos++];
    val += (b & 0x7f) * mult;
    if ((b & 0x80) === 0) return val;
    mult *= 128;
    if (mult > 0x20000000000000) throw new Error("varint overflow");
  }
  throw new Error("truncated varint");
}

function skipVarintRaw(buf, state) {
  const start = state.pos;
  while (state.pos < buf.length) {
    const b = buf[state.pos++];
    if ((b & 0x80) === 0) return buf.subarray(start, state.pos);
    if (state.pos - start >= 10) throw new Error("invalid varint");
  }
  throw new Error("truncated varint");
}

function readGroupRaw(buf, state, groupNo) {
  const start = state.pos;
  while (state.pos < buf.length) {
    const tagStart = state.pos;
    const tag = readVarintNum(buf, state);
    const wire = tag % 8;
    const no = Math.floor(tag / 8);
    if (wire === 4) {
      if (no !== groupNo) throw new Error("mismatched end group");
      return buf.subarray(start, tagStart);
    }
    if (wire === 0) skipVarintRaw(buf, state);
    else if (wire === 1) state.pos += 8;
    else if (wire === 2) state.pos += readVarintNum(buf, state);
    else if (wire === 3) readGroupRaw(buf, state, no);
    else if (wire === 5) state.pos += 4;
    else throw new Error("invalid wire type " + wire);
    if (state.pos > buf.length) throw new Error("truncated group");
  }
  throw new Error("unterminated group");
}

function decodeFields(buf) {
  const fields = [];
  const state = { pos: 0 };
  while (state.pos < buf.length) {
    const tag = readVarintNum(buf, state);
    const wire = tag % 8;
    const no = Math.floor(tag / 8);
    if (no <= 0 || wire > 5 || wire === 4) throw new Error("illegal tag " + no + "/" + wire);
    let raw;
    if (wire === 0) {
      raw = skipVarintRaw(buf, state);
    } else if (wire === 1) {
      if (state.pos + 8 > buf.length) throw new Error("truncated bit64");
      raw = buf.subarray(state.pos, state.pos + 8);
      state.pos += 8;
    } else if (wire === 2) {
      const len = readVarintNum(buf, state);
      if (state.pos + len > buf.length) throw new Error("truncated bytes");
      raw = buf.subarray(state.pos, state.pos + len);
      state.pos += len;
    } else if (wire === 3) {
      raw = readGroupRaw(buf, state, no);
    } else {
      if (state.pos + 4 > buf.length) throw new Error("truncated bit32");
      raw = buf.subarray(state.pos, state.pos + 4);
      state.pos += 4;
    }
    fields.push({ no, wire, raw });
  }
  return fields;
}

function encodeFields(fields) {
  const parts = [];
  let total = 0;
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    const tag = encodeVarint(f.no * 8 + f.wire);
    parts.push(tag);
    total += tag.length;
    if (f.wire === 2) {
      const len = encodeVarint(f.raw.length);
      parts.push(len, f.raw);
      total += len.length + f.raw.length;
    } else if (f.wire === 3) {
      const endTag = encodeVarint(f.no * 8 + 4);
      parts.push(f.raw, endTag);
      total += f.raw.length + endTag.length;
    } else {
      parts.push(f.raw);
      total += f.raw.length;
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < parts.length; i++) {
    out.set(parts[i], offset);
    offset += parts[i].length;
  }
  return out;
}

const fVarint = (no, n) => ({ no, wire: 0, raw: encodeVarint(n) });
const fString = (no, str) => ({ no, wire: 2, raw: utf8Encode(str) });
const fMsg = (no, fields) => ({ no, wire: 2, raw: encodeFields(fields) });

function varintValue(raw) {
  return readVarintNum(raw, { pos: 0 });
}

function findField(fields, no, wire) {
  for (let i = 0; i < fields.length; i++) {
    if (fields[i].no === no && (wire === undefined || fields[i].wire === wire)) return fields[i];
  }
  return null;
}

function setSingleField(fields, no, newField) {
  let replaced = false;
  const out = [];
  for (let i = 0; i < fields.length; i++) {
    if (fields[i].no === no) {
      if (!replaced) {
        out.push(newField);
        replaced = true;
      }
    } else {
      out.push(fields[i]);
    }
  }
  if (!replaced) out.push(newField);
  return out;
}

function mapMsgFields(fields, no, fn) {
  let changed = false;
  for (let i = 0; i < fields.length; i++) {
    if (fields[i].no === no && fields[i].wire === 2) {
      const next = fn(fields[i].raw);
      if (next) {
        fields[i] = { no, wire: 2, raw: next };
        changed = true;
      }
    }
  }
  return changed;
}

// ============================================================
// 字节串搜索（用于广告标记扫描）
// ============================================================
function makeBMH(str) {
  const needle = new Uint8Array(str.length);
  const shift = new Int32Array(256).fill(str.length + 1);
  for (let i = 0; i < str.length; i++) {
    needle[i] = str.charCodeAt(i);
    shift[needle[i]] = str.length - i;
  }
  return { needle, shift };
}

function containsBMH(bytes, bmh, minLen) {
  if (!bytes || bytes.length < (minLen || bmh.needle.length)) return false;
  const needle = bmh.needle;
  const shift = bmh.shift;
  const n = needle.length;
  const end = bytes.length - n;
  for (let i = 0; i <= end; ) {
    let ok = true;
    for (let j = 0; j < n; j++) {
      if (bytes[i + j] !== needle[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
    i += shift[bytes[i + n]] || n + 1;
  }
  return false;
}

const BMH_PAGEAD = makeBMH("pagead");
const BMH_SKIP_AD = makeBMH("skip_ad_on_block");
const BMH_AD_WEBVIEW = makeBMH("yt-ads-web-view-id");
const BMH_GOOGLE_PAGEAD = makeBMH("googleadservices.com/pagead/");
const BMH_YT_PAGEAD = makeBMH("youtube.com/pagead/");

function hasAdBytes(bytes) {
  if (!bytes || bytes.length < 64) return false;
  if (containsBMH(bytes, BMH_SKIP_AD, 64) || containsBMH(bytes, BMH_AD_WEBVIEW, 64)) return true;
  return containsBMH(bytes, BMH_PAGEAD, 1000);
}

// ============================================================
// 广告字段/模板持久化缓存
// ============================================================
function loadAdCache() {
  try {
    const o = JSON.parse(readStore(CACHE_KEY) || "null");
    if (o && o.version === CACHE_VER && Array.isArray(o.blackEml)) {
      return {
        whiteNo: o.whiteNo || [],
        blackNo: o.blackNo || [],
        whiteEml: o.whiteEml || [],
        blackEml: o.blackEml,
        dirty: false,
      };
    }
  } catch (e) {}
  return {
    whiteNo: [],
    blackNo: [],
    whiteEml: [],
    blackEml: ["inline_injection_entrypoint_layout.eml"],
    dirty: false,
  };
}

function saveAdCache(cache) {
  if (!cache || !cache.dirty) return;
  const trim = arr => (arr.length > CACHE_LIMIT ? arr.slice(-CACHE_LIMIT) : arr);
  writeStore(
    CACHE_KEY,
    JSON.stringify({
      version: CACHE_VER,
      whiteNo: trim(cache.whiteNo),
      blackNo: trim(cache.blackNo),
      whiteEml: trim(cache.whiteEml),
      blackEml: trim(cache.blackEml),
    })
  );
}

// ============================================================
// A. 请求侧处理：initplayback / player/ad_break / player & get_watch 广告协商清理
// ============================================================
function patchRequestContext(raw) {
  const fields = decodeFields(raw);
  const out = fields.filter(f => !(f.no === 9 && f.wire === 2)); // 删除 adSignalsInfo(9)
  return out.length !== fields.length ? encodeFields(out) : null;
}

function patchRequestContentPlayback(raw, setDualSubsFlags) {
  let fields = decodeFields(raw);
  let changed = false;

  // 删除 adParams(12) 与 forceAdParameters(25)
  const filtered = fields.filter(f => !((f.no === 12 || f.no === 25) && f.wire === 2));
  if (filtered.length !== fields.length) {
    fields = filtered;
    changed = true;
  }

  // inlineNoAd(50) = 1
  const f50 = findField(fields, 50, 0);
  if (!f50 || varintValue(f50.raw) !== 1) {
    fields = setSingleField(fields, 50, fVarint(50, 1));
    changed = true;
  }

  // 对齐 DualSubs/YouTube/src/request.js：在 player 请求上置位 id4/id6/id8/id9=1，实现请求侧解耦
  if (setDualSubsFlags) {
    const ids = [4, 6, 8, 9];
    for (let i = 0; i < ids.length; i++) {
      const no = ids[i];
      const existing = findField(fields, no, 0);
      if (!existing || varintValue(existing.raw) !== 1) {
        fields = setSingleField(fields, no, fVarint(no, 1));
        changed = true;
      }
    }
  }

  return changed ? encodeFields(fields) : null;
}

function patchRequestPlaybackContext(raw, setDualSubsFlags) {
  const fields = decodeFields(raw);
  return mapMsgFields(fields, 1, r => patchRequestContentPlayback(r, setDualSubsFlags)) ? encodeFields(fields) : null;
}

function patchPlayerRequest(buf, setDualSubsFlags) {
  const fields = decodeFields(buf);
  let changed = false;
  if (mapMsgFields(fields, 1, patchRequestContext)) changed = true;
  if (mapMsgFields(fields, 4, r => patchRequestPlaybackContext(r, setDualSubsFlags))) changed = true;
  return changed ? encodeFields(fields) : null;
}

function patchGetWatchRequest(buf) {
  const fields = decodeFields(buf);
  let changed = false;
  if (mapMsgFields(fields, 1, patchRequestContext)) changed = true;
  if (mapMsgFields(fields, 2, r => patchPlayerRequest(r, true))) changed = true;
  return changed ? encodeFields(fields) : null;
}

function appendQueryParam(url, key, val) {
  const hashIdx = url.indexOf("#");
  const base = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
  const hash = hashIdx >= 0 ? url.slice(hashIdx) : "";
  const sep = base.indexOf("?") < 0 ? "?" : base.endsWith("?") || base.endsWith("&") ? "" : "&";
  return base + sep + key + "=" + val + hash;
}

function extractBrowseId(bytes) {
  if (!bytes || !bytes.length) return "";
  if (bytes[0] === 0x7b) {
    try {
      const obj = JSON.parse(utf8Decode(bytes));
      return obj && typeof obj.browseId === "string" ? obj.browseId : "";
    } catch (e) {
      return "";
    }
  }
  const state = { pos: 0 };
  while (state.pos < bytes.length) {
    const tag = readVarintNum(bytes, state);
    const wire = tag % 8;
    const no = Math.floor(tag / 8);
    if (no <= 0 || wire > 5 || wire === 4) return "";
    if (wire === 0) {
      skipVarintRaw(bytes, state);
    } else if (wire === 1) {
      state.pos += 8;
    } else if (wire === 2) {
      const len = readVarintNum(bytes, state);
      if (state.pos + len > bytes.length) return "";
      if (no === 2) return utf8Decode(bytes.subarray(state.pos, state.pos + len));
      state.pos += len;
    } else if (wire === 3) {
      readGroupRaw(bytes, state, no);
    } else {
      state.pos += 4;
    }
  }
  return "";
}

function dispatchRequest(url, method, headers, bytes) {
  // 1) initplayback POST（YouTube / YouTube Music iOS App）：返回最小空白无轨 MP4，强制退回 v1/player
  if (/\.googlevideo\.com\/initplayback(?:\?|$)/i.test(url)) {
    const ua = getHeader(headers, "user-agent");
    if (String(method || "").toUpperCase() === "POST" && /(?:^|\s)(?:com\.google\.ios\.youtube(?:music)?|YouTubeMusic)\//i.test(ua)) {
      return {
        kind: "answer",
        tag: "initplayback->mp4",
        status: 200,
        headers: { "Content-Type": "video/mp4", "Cache-Control": "no-store" },
        body: EMPTY_MP4,
      };
    }
    return null;
  }

  // 2) player/ad_break：直接返回 HTTP 200 空 Protobuf（拦截 20.43+/21.x 中插广告）
  if (/\/youtubei\/v1\/player\/ad_break(?:\?|$)/i.test(url)) {
    return {
      kind: "answer",
      tag: "ad_break->empty-proto",
      status: 200,
      headers: { "Content-Type": "application/x-protobuf", "Cache-Control": "no-store" },
      body: new Uint8Array(0),
    };
  }

  // 3) browse 请求：仅 YouTube Music 歌词（browseId 为 MPLYt_ 开头）追加 subtype=Translate，
  //    主 App 首页/普通浏览直接放行且绝不重编码请求体
  if (/\/youtubei\/v1\/browse(?:\?|$)/i.test(url)) {
    const ua = getHeader(headers, "user-agent");
    if (/(?:^|\s)com\.google\.ios\.youtube\//i.test(ua)) return null;
    if (/[?&]subtype=/i.test(url) || !bytes || !bytes.length) return null;
    const browseId = extractBrowseId(bytes);
    if (browseId && browseId.startsWith("MPLYt_")) {
      return { kind: "url", tag: "req:ytm-lyrics", url: appendQueryParam(url, "subtype", "Translate") };
    }
    return null;
  }

  // 4) player / get_watch 请求体：清理广告协商字段 + 对齐 DualSubs 请求标志
  if (!bytes || !bytes.length) return null;
  if (bytes[0] === 0x7b || bytes[0] === 0x5b) return null;
  if (/\/youtubei\/v1\/get_watch(?:\?|$)/i.test(url)) {
    const out = patchGetWatchRequest(bytes);
    return out ? { kind: "body", tag: "req:get_watch", body: out } : null;
  }
  if (/\/youtubei\/v1\/player(?:\?|$)/i.test(url)) {
    const out = patchPlayerRequest(bytes, true);
    return out ? { kind: "body", tag: "req:player", body: out } : null;
  }
  return null;
}

// ============================================================
// B. 响应侧 1：PlayerResponse（去视频广告 + 锁屏后台/画中画 + DualSubs 字幕）
// ============================================================
const TRANSLATION_LANG_FIELDS = TRANSLATION_LANGS.map(([code, name]) =>
  fMsg(3, [fString(1, code), fMsg(2, [fMsg(1, [fString(1, name)])])])
);

function patchCaptionsTracklist(buf) {
  let fields = decodeFields(buf);
  let hasCaptionTracks = false;

  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    if (f.no === 1 && f.wire === 2) {
      hasCaptionTracks = true;
      const tf = setSingleField(decodeFields(f.raw), 7, fVarint(7, 1));
      fields[i] = fMsg(1, tf);
    } else if (f.no === 2 && f.wire === 2) {
      let af = decodeFields(f.raw);
      af = setSingleField(af, 5, fVarint(5, 2)); // visibility = ON
      af = setSingleField(af, 6, fVarint(6, 1)); // hasDefaultTrack = true
      af = setSingleField(af, 11, fVarint(11, 3)); // captionsInitialState = ON_RECOMMENDED
      fields[i] = fMsg(2, af);
    }
  }

  fields = fields.filter(f => f.no !== 3);
  for (let i = 0; i < TRANSLATION_LANG_FIELDS.length; i++) {
    fields.push(TRANSLATION_LANG_FIELDS[i]);
  }

  if (hasCaptionTracks && !findField(fields, 6, 0)) {
    fields.push(fVarint(6, 0));
  }
  return encodeFields(fields);
}

function patchNestedAbility(raw, extNo, extraFields) {
  let fields = decodeFields(raw);
  const existing = findField(fields, extNo, 2);
  let inner = existing ? decodeFields(existing.raw) : [];
  inner = setSingleField(inner, 1, fVarint(1, 1));
  if (extraFields) {
    for (let i = 0; i < extraFields.length; i++) {
      inner = setSingleField(inner, extraFields[i].no, extraFields[i]);
    }
  }
  return encodeFields(setSingleField(fields, extNo, fMsg(extNo, inner)));
}

function patchPlayabilityStatus(raw) {
  let ps = decodeFields(raw);
  // 关键：YouTube 21.x 锁屏/后台播放需要直属字段 4 (playableInBackground = true)
  ps = setSingleField(ps, 4, fVarint(4, 1));

  // backgroundPlayerRender(11 -> 64657230)：保留字段 11 内其它未知子字段
  if (!mapMsgFields(ps, 11, r => patchNestedAbility(r, 64657230, null))) {
    ps.push(fMsg(11, [fMsg(64657230, [fVarint(1, 1)])]));
  }

  // pictureInPictureRender(21 -> 151635310)：保留字段 21 内其它未知子字段
  if (!mapMsgFields(ps, 21, r => patchNestedAbility(r, 151635310, [fVarint(8, 1)]))) {
    ps.push(fMsg(21, [fMsg(151635310, [fVarint(1, 1), fVarint(8, 1)])]));
  }

  return encodeFields(ps);
}

function patchPlayer(buf) {
  let fields = decodeFields(buf);
  let changed = false;

  // 1) 移除视频广告位：adPlacements(7)、adSlots(68)
  const beforeLen = fields.length;
  fields = fields.filter(f => f.no !== 7 && f.no !== 68);
  if (fields.length !== beforeLen) changed = true;

  // 2) playbackTracking(9)：移除 pageadViewthroughconversion(18)
  if (
    mapMsgFields(fields, 9, raw => {
      const sub = decodeFields(raw);
      const next = sub.filter(f => f.no !== 18);
      return next.length !== sub.length ? encodeFields(next) : null;
    })
  ) {
    changed = true;
  }

  // 3) playabilityStatus(2)：解锁锁屏后台播放 + 画中画
  if (mapMsgFields(fields, 2, patchPlayabilityStatus)) changed = true;

  // 4) captions(10 -> 51621377)：对齐 DualSubs setCaptions，免除双脚本冲突
  if (
    mapMsgFields(fields, 10, raw => {
      const sub = decodeFields(raw);
      return mapMsgFields(sub, 51621377, patchCaptionsTracklist) ? encodeFields(sub) : null;
    })
  ) {
    changed = true;
  }

  return changed ? encodeFields(fields) : null;
}

// ============================================================
// C. 响应侧 2：Browse / Next / Search（2026 信息流、伴随面板、延迟插入广告）
// ============================================================
const DIRECT_AD_FIELDS = {
  424701016: true, // adSlotRenderer
  55514441: true,  // promoted / display ad section
  73920376: true,  // promoted item renderer
};

function isElementAd(elemRaw, cache) {
  if (containsBMH(elemRaw, BMH_SKIP_AD, 32) || containsBMH(elemRaw, BMH_AD_WEBVIEW, 32)) {
    return true;
  }
  const elem = decodeFields(elemRaw);
  const vrcField = findField(elem, 172660663, 2);
  if (!vrcField) return hasAdBytes(elemRaw);
  const vrc = decodeFields(vrcField.raw);

  // 优先提取新版 eml-fe 模板名：1 -> 168777401 -> 3 -> 172035250 -> 1；再兜底旧版 2 -> 183314536 -> 1
  let eml = "";
  const vi = findField(vrc, 1, 2);
  let vc = null;
  if (vi) {
    const vcField = findField(decodeFields(vi.raw), 168777401, 2);
    if (vcField) {
      vc = decodeFields(vcField.raw);
      const tt = findField(vc, 3, 2);
      if (tt) {
        const tpl = findField(decodeFields(tt.raw), 172035250, 2);
        if (tpl) {
          const id = findField(decodeFields(tpl.raw), 1, 2);
          if (id) eml = utf8Decode(id.raw).split("|")[0];
        }
      }
    }
  }
  if (!eml) {
    const ri = findField(vrc, 2, 2);
    if (ri) {
      const lr = findField(decodeFields(ri.raw), 183314536, 2);
      if (lr) {
        const ef = findField(decodeFields(lr.raw), 1, 2);
        if (ef) eml = utf8Decode(ef.raw).split("|")[0];
      }
    }
  }

  if (eml) {
    if (cache.whiteEml.includes(eml)) return false;
    if (cache.blackEml.includes(eml)) return true;
    if (BLOCK_SHORTS_SHELF && /shorts(?!_pivot_item)/.test(eml)) return true;
  }

  const content = vc ? findField(vc, 5, 2) : null;
  const isAd = hasAdBytes(content ? content.raw : elemRaw);
  if (eml && !eml.endsWith(".eml-fe")) {
    // eml-fe 模板名可能复用于普通卡与广告卡，仅缓存传统 eml 名称
    (isAd ? cache.blackEml : cache.whiteEml).push(eml);
    cache.dirty = true;
  }
  return isAd;
}

function isRichItemAd(itemRaw, cache) {
  let fields;
  try {
    fields = decodeFields(itemRaw);
  } catch (e) {
    return false;
  }
  if (!fields.length) return false;

  for (let i = 0; i < fields.length; i++) {
    if (DIRECT_AD_FIELDS[fields[i].no]) return true;
  }

  const elemField = findField(fields, 153515154, 2);
  if (elemField) return isElementAd(elemField.raw, cache);

  const f0 = fields[0];
  if (cache.whiteNo.includes(f0.no)) return false;
  if (cache.blackNo.includes(f0.no)) return true;
  const isAd = hasAdBytes(f0.raw);
  (isAd ? cache.blackNo : cache.whiteNo).push(f0.no);
  cache.dirty = true;
  return isAd;
}

function patchItemSection(raw, cache) {
  const fields = decodeFields(raw);
  const out = [];
  let changed = false;
  let totalItems = 0;
  let keptItems = 0;
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    if (f.no === 1 && f.wire === 2) {
      totalItems++;
      if (isRichItemAd(f.raw, cache)) {
        changed = true;
      } else {
        keptItems++;
        out.push(f);
      }
    } else {
      out.push(f);
    }
  }
  if (!changed) return null;
  // 若该 ItemSection 下原本全部条目均为广告且被清空，标记整段移除避免空白卡片
  const dropSection = totalItems > 0 && keptItems === 0 && fields.every(f => f.no === 1 || f.no === 4 || f.no === 8);
  return { bytes: encodeFields(out), drop: dropSection };
}

function patchSectionItem(entryRaw, cache) {
  const ef = decodeFields(entryRaw);
  for (let i = 0; i < ef.length; i++) {
    if (DIRECT_AD_FIELDS[ef[i].no]) return { drop: true };
  }
  let dirty = false;
  let dropWhole = false;
  for (let i = 0; i < ef.length; i++) {
    const f = ef[i];
    if (f.no === 50195462 && f.wire === 2) {
      const res = patchItemSection(f.raw, cache);
      if (res) {
        if (res.drop) dropWhole = true;
        ef[i] = { no: 50195462, wire: 2, raw: res.bytes };
        dirty = true;
      }
    } else if (f.no === 51845067 && f.wire === 2) {
      const sf = decodeFields(f.raw);
      const shelfDirty = mapMsgFields(sf, 5, rscRaw => {
        const rscf = decodeFields(rscRaw);
        return mapMsgFields(rscf, 51431404, r => {
          const res = patchItemSection(r, cache);
          return res ? res.bytes : null;
        })
          ? encodeFields(rscf)
          : null;
      });
      if (shelfDirty) {
        ef[i] = { no: 51845067, wire: 2, raw: encodeFields(sf) };
        dirty = true;
      }
    }
  }
  if (dropWhole) return { drop: true };
  return dirty ? { bytes: encodeFields(ef), drop: false } : null;
}

function patchDeferredUpdate(raw, cache) {
  const fields = decodeFields(raw);
  const changed = mapMsgFields(fields, 1, itemsRaw => {
    const ifs = decodeFields(itemsRaw);
    const out = [];
    let dirty = false;
    for (let i = 0; i < ifs.length; i++) {
      const f = ifs[i];
      if (f.no === 1 && f.wire === 2) {
        const res = patchItemSection(f.raw, cache);
        if (res) {
          dirty = true;
          if (!res.drop) out.push({ no: 1, wire: 2, raw: res.bytes });
        } else {
          out.push(f);
        }
      } else if (f.no === 6 && f.wire === 2) {
        // deferredInsert：停留后延迟插入单个卡片（1=待插入项）
        const ins = decodeFields(f.raw);
        let insDrop = false;
        let insDirty = false;
        for (let j = 0; j < ins.length; j++) {
          if (ins[j].no === 1 && ins[j].wire === 2) {
            const res = patchSectionItem(ins[j].raw, cache);
            if (res) {
              insDirty = true;
              if (res.drop) insDrop = true;
              else ins[j] = { no: 1, wire: 2, raw: res.bytes };
            }
          }
        }
        if (insDrop) {
          dirty = true;
        } else if (insDirty) {
          dirty = true;
          out.push({ no: 6, wire: 2, raw: encodeFields(ins) });
        } else {
          out.push(f);
        }
      } else {
        out.push(f);
      }
    }
    return dirty ? encodeFields(out) : null;
  });
  return changed ? encodeFields(fields) : null;
}

function patchSectionList(raw, cache) {
  const fields = decodeFields(raw);
  const out = [];
  let changed = false;
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    if (f.no === 1 && f.wire === 2) {
      const res = patchSectionItem(f.raw, cache);
      if (res) {
        changed = true;
        if (!res.drop) out.push({ no: 1, wire: 2, raw: res.bytes });
      } else {
        out.push(f);
      }
    } else if (f.no === 32 && f.wire === 2) {
      const next = patchDeferredUpdate(f.raw, cache);
      if (next) {
        changed = true;
        out.push({ no: 32, wire: 2, raw: next });
      } else {
        out.push(f);
      }
    } else {
      out.push(f);
    }
  }
  return changed ? encodeFields(out) : null;
}

function patchContent(raw, cache) {
  const fields = decodeFields(raw);
  let changed = false;
  if (
    mapMsgFields(fields, 58173949, scRaw => {
      const sc = decodeFields(scRaw);
      return mapMsgFields(sc, 1, tabWrapRaw => {
        const tw = decodeFields(tabWrapRaw);
        return mapMsgFields(tw, 58174010, tabRaw => {
          const tb = decodeFields(tabRaw);
          return mapMsgFields(tb, 4, cRaw => patchContent(cRaw, cache)) ? encodeFields(tb) : null;
        })
          ? encodeFields(tw)
          : null;
      })
        ? encodeFields(sc)
        : null;
    })
  ) {
    changed = true;
  }
  if (mapMsgFields(fields, 49399797, r => patchSectionList(r, cache))) changed = true;
  if (mapMsgFields(fields, 51779776, r => patchSectionList(r, cache))) changed = true; // secondaryList
  return changed ? encodeFields(fields) : null;
}

function walkRoute(raw, route) {
  let cur = raw;
  for (let i = 0; i < route.length; i++) {
    const f = findField(decodeFields(cur), route[i], 2);
    if (!f) return null;
    cur = f.raw;
  }
  return cur;
}

function isNextTopAd(f, cache) {
  if (f.wire !== 2) return false;
  if (f.no === 14) {
    const overlay = findField(decodeFields(f.raw), 62960614, 2);
    if (!overlay) return false;
    return (
      containsBMH(overlay.raw, BMH_GOOGLE_PAGEAD, 28) ||
      containsBMH(overlay.raw, BMH_YT_PAGEAD, 20) ||
      containsBMH(overlay.raw, BMH_AD_WEBVIEW, 18)
    );
  }
  if (f.no === 15) {
    const r = walkRoute(f.raw, [361588638, 2, 153515154]);
    return !!(r && isElementAd(r, cache));
  }
  if (f.no === 37) {
    const r = walkRoute(f.raw, [253885845, 1, 153515154]);
    return !!(r && isElementAd(r, cache));
  }
  if (f.no === 42) {
    const r = walkRoute(f.raw, [357104971, 2, 361256913, 1, 138681066, 2, 194605894, 1, 153515154]);
    return !!(r && isElementAd(r, cache));
  }
  return false;
}

function patchBrowse(buf, cache) {
  const fields = decodeFields(buf);
  let changed = false;
  if (mapMsgFields(fields, 9, r => patchContent(r, cache))) changed = true;
  if (mapMsgFields(fields, 10, r => patchContent(r, cache))) changed = true;
  return changed ? encodeFields(fields) : null;
}

function patchNext(buf, cache) {
  let fields = decodeFields(buf);
  let changed = false;

  // 播放页顶层伴随广告覆盖层/行动卡片
  const filtered = fields.filter(f => !isNextTopAd(f, cache));
  if (filtered.length !== fields.length) {
    fields = filtered;
    changed = true;
  }

  if (
    mapMsgFields(fields, 7, cRaw => {
      const cf = decodeFields(cRaw);
      return mapMsgFields(cf, 51779735, nrRaw => {
        const nrf = decodeFields(nrRaw);
        let dirty = false;
        if (mapMsgFields(nrf, 1, r => patchContent(r, cache))) dirty = true;
        if (mapMsgFields(nrf, 8, r => patchContent(r, cache))) dirty = true;
        return dirty ? encodeFields(nrf) : null;
      })
        ? encodeFields(cf)
        : null;
    })
  ) {
    changed = true;
  }
  if (mapMsgFields(fields, 8, r => patchContent(r, cache))) changed = true;
  return changed ? encodeFields(fields) : null;
}

function patchSearch(buf, cache) {
  const fields = decodeFields(buf);
  let changed = false;
  if (mapMsgFields(fields, 4, r => patchContent(r, cache))) changed = true;
  if (
    mapMsgFields(fields, 7, cmdRaw => {
      const cf = decodeFields(cmdRaw);
      let dirty = false;
      if (mapMsgFields(cf, 50195462, r => { const res = patchItemSection(r, cache); return res ? res.bytes : null; })) dirty = true;
      if (mapMsgFields(cf, 49399797, r => patchSectionList(r, cache))) dirty = true;
      return dirty ? encodeFields(cf) : null;
    })
  ) {
    changed = true;
  }
  return changed ? encodeFields(fields) : null;
}

// ============================================================
// D. 响应侧 3：get_watch / Shorts / Setting / Guide
// ============================================================
function patchWatch(buf, cache) {
  const fields = decodeFields(buf);
  const changed = mapMsgFields(fields, 1, entryRaw => {
    const ef = decodeFields(entryRaw);
    let dirty = false;
    if (mapMsgFields(ef, 2, patchPlayer)) dirty = true;
    if (mapMsgFields(ef, 3, r => patchNext(r, cache))) dirty = true;
    return dirty ? encodeFields(ef) : null;
  });
  return changed ? encodeFields(fields) : null;
}

function isShortAd(entryRaw) {
  const entry = decodeFields(entryRaw);
  const cmd = findField(entry, 1, 2);
  if (!cmd) return false;
  const rwe = findField(decodeFields(cmd.raw), 139608561, 2);
  if (!rwe) return false;
  const acp = findField(decodeFields(rwe.raw), 16, 2);
  if (!acp) return false;
  const isAd = findField(decodeFields(acp.raw), 1, 0);
  return !!(isAd && varintValue(isAd.raw) !== 0);
}

function patchShorts(buf) {
  const fields = decodeFields(buf);
  const out = [];
  let changed = false;
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    if (f.no === 2 && f.wire === 2 && isShortAd(f.raw)) {
      changed = true;
    } else {
      out.push(f);
    }
  }
  return changed ? encodeFields(out) : null;
}

const PIP_SUB_SETTING = fMsg(3, [
  fMsg(61331416, [
    fMsg(5, [fMsg(81212182, [fMsg(1, [fMsg(1, [fVarint(1, 151)]), fVarint(3, 1)])])]),
    fMsg(6, [fMsg(81212182, [fMsg(1, [fMsg(1, [fVarint(1, 151)])])])]),
  ]),
]);

const BG_PLAY_SETTING = fMsg(6, [
  fMsg(88478200, [
    fVarint(2, 1),
    fVarint(3, 1),
    fVarint(9, 1),
    fVarint(10, 1),
    fMsg(14, [fVarint(1, 1093)]),
  ]),
]);

function patchSetting(buf) {
  const fields = decodeFields(buf);
  mapMsgFields(fields, 6, itemRaw => {
    const item = decodeFields(itemRaw);
    const changed = mapMsgFields(item, 66930374, catRaw => {
      const cat = decodeFields(catRaw);
      const cid = findField(cat, 4, 0);
      if (!cid || varintValue(cid.raw) !== 10135) return null;
      cat.push(PIP_SUB_SETTING);
      return encodeFields(cat);
    });
    return changed ? encodeFields(item) : null;
  });
  fields.push(BG_PLAY_SETTING);
  return encodeFields(fields);
}

function isBlockedGuideItem(itemRaw) {
  const item = decodeFields(itemRaw);
  const target = findField(item, 318370163, 2) || findField(item, 117501096, 2);
  if (!target) return false;
  const bid = findField(decodeFields(target.raw), 1, 2);
  return !!(bid && BLOCK_GUIDE_IDS.includes(utf8Decode(bid.raw)));
}

function patchGuide(buf) {
  if (!BLOCK_GUIDE_IDS.length) return null;
  const fields = decodeFields(buf);
  const patchList = itemRaw => {
    const item = decodeFields(itemRaw);
    const changed = mapMsgFields(item, 117866661, secRaw => {
      const sec = decodeFields(secRaw);
      const out = [];
      let dirty = false;
      for (let i = 0; i < sec.length; i++) {
        const f = sec[i];
        if (f.no === 1 && f.wire === 2 && isBlockedGuideItem(f.raw)) dirty = true;
        else out.push(f);
      }
      return dirty ? encodeFields(out) : null;
    });
    return changed ? encodeFields(item) : null;
  };
  let changed = false;
  if (mapMsgFields(fields, 4, patchList)) changed = true;
  if (mapMsgFields(fields, 6, patchList)) changed = true;
  return changed ? encodeFields(fields) : null;
}

function dispatchResponse(url, bytes, cache) {
  if (!bytes || !bytes.length) return null;
  if (bytes[0] === 0x7b || bytes[0] === 0x5b) return null;
  // 放行 YouTube Music 歌词翻译请求，交给 DualSubs/Universal
  if (url.includes("subtype=Translate")) return null;
  if (url.includes("/youtubei/v1/get_watch")) return { tag: "resp:get_watch", body: patchWatch(bytes, cache) };
  if (url.includes("/youtubei/v1/player")) return { tag: "resp:player", body: patchPlayer(bytes) };
  if (url.includes("/youtubei/v1/browse")) return { tag: "resp:browse", body: patchBrowse(bytes, cache) };
  if (url.includes("/youtubei/v1/next")) return { tag: "resp:next", body: patchNext(bytes, cache) };
  if (url.includes("/youtubei/v1/search")) return { tag: "resp:search", body: patchSearch(bytes, cache) };
  if (url.includes("/youtubei/v1/reel/reel_watch_sequence")) return { tag: "resp:shorts", body: patchShorts(bytes) };
  if (url.includes("/youtubei/v1/account/get_setting")) return { tag: "resp:setting", body: patchSetting(bytes) };
  if (url.includes("/youtubei/v1/guide")) return { tag: "resp:guide", body: patchGuide(bytes) };
  return null;
}

// ============================================================
// 入口（支持 Node.js 单测导入）
// ============================================================
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    EMPTY_MP4,
    decodeFields,
    encodeFields,
    encodeVarint,
    fVarint,
    fString,
    fMsg,
    extractBrowseId,
    dispatchRequest,
    dispatchResponse,
    patchPlayer,
    patchWatch,
    patchBrowse,
    patchNext,
    patchSearch,
    patchShorts,
    patchSetting,
    patchGuide,
  };
} else {
  try {
    const url = ($request && $request.url) || "";
    if (!IS_RESP) {
      const res = dispatchRequest(url, $request.method, $request.headers, getBodyBytes($request));
      if (!res) {
        $done({});
      } else if (res.kind === "answer") {
        console.log("[YouTube] " + res.tag);
        doneAnswer(res.status, res.headers, res.body);
      } else if (res.kind === "url") {
        console.log("[YouTube] " + res.tag);
        doneUrl(res.url);
      } else {
        console.log("[YouTube] " + res.tag + " (" + res.body.length + "B)");
        doneBody(res.body);
      }
    } else {
      const bytes = getBodyBytes($response);
      const cache = loadAdCache();
      const res = dispatchResponse(url, bytes, cache);
      saveAdCache(cache);
      if (res && res.body) {
        console.log("[YouTube] " + res.tag + " (" + bytes.length + "B -> " + res.body.length + "B)");
        doneBody(res.body);
      } else {
        $done({});
      }
    }
  } catch (e) {
    console.log("[YouTube] error: " + e);
    $done({});
  }
}
