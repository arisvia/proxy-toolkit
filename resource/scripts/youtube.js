/*
 * YouTube 增强（去广告 / 后台播放 / 画中画 / DualSubs 解耦）：Quantumult X 与 Loon 共用
 *
 *   Loon         [Script]         http-response ^https:\/\/youtubei\.googleapis\.com\/youtubei\/v1\/... requires-body=1, binary-body-mode=1
 *   Quantumult X [rewrite_local]  ^https:\/\/youtubei\.googleapis\.com\/youtubei\/v1\/... url script-response-body
 *
 * 设计目标：
 *   1) 取代半停更且在 QX 上存在 $done 兼容问题的 Maasea/sgmodule，自维护精简零依赖实现；
 *   2) 原生 Protobuf wire 层按字段号定点增删，未知字段原样透传，不依赖体积庞大的 schema 运行时；
 *   3) 与 DualSubs 解耦：Loon/QX 无法安全对同一二进制响应叠加两个脚本，故本脚本在 v1/player 与
 *      v1/get_watch 去广告与解锁后台/画中画的同时，直接解锁 DualSubs 所需的 captions 翻译标记与语言表；
 *      DualSubs 仅负责请求侧与 /api/timedtext 双语合成/翻译，两端零冲突。
 *   4) 配合插件/复写里的 initplayback.+&ack.* reject-200（强制 UMP 回退 v1/player）与
 *      v1/player/ad_break reject-dict（拦截新版中插广告），不依赖第三方 CF Worker。
 *
 * 跨运行时契约：
 *   QX   读 $response.bodyBytes (ArrayBuffer)，写 $done({ bodyBytes: ArrayBuffer })；存储 $prefs
 *   Loon 读 $response.body (Uint8Array)，     写 $done({ body: Uint8Array })；     存储 $persistentStore
 */

// 底部栏过滤项（SPunlimited=Premium 推广，FEuploads=上传按钮，FEmusic_immersive=音乐选段）
const BLOCK_GUIDE_IDS = ["SPunlimited", "FEuploads", "FEmusic_immersive"];
// 是否隐藏首页/推荐流里的 Shorts 货架（默认关闭，仅去广告不误伤短视频）
const BLOCK_SHORTS_SHELF = false;

const CACHE_KEY = "proxy-toolkit.youtube.adcache";
const CACHE_VER = "1.0";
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

function readStore(key) {
  return IS_QX ? $prefs.valueForKey(key) : $persistentStore.read(key);
}

function writeStore(key, val) {
  return IS_QX ? $prefs.setValueForKey(val, key) : $persistentStore.write(val, key);
}

function getBodyBytes() {
  if (IS_QX) {
    const b = $response.bodyBytes;
    return b ? new Uint8Array(b) : null;
  }
  const b = $response.body;
  if (!b) return null;
  return b instanceof Uint8Array ? b : new Uint8Array(b);
}

function finish(bytes) {
  if (!bytes) {
    $done({});
    return;
  }
  if (IS_QX) {
    $done({ bodyBytes: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
  } else {
    $done({ body: bytes });
  }
}

// ============================================================
// UTF-8 编解码（优先原生 TextEncoder/TextDecoder，降级纯 JS）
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
// 信息流广告判定（Boyer-Moore-Horspool 扫描 ASCII "pagead" + 持久化缓存）
// ============================================================
const PAGEAD = [112, 97, 103, 101, 97, 100]; // "pagead"
const PAGEAD_SHIFT = (() => {
  const t = new Int32Array(256).fill(PAGEAD.length + 1);
  for (let i = 0; i < PAGEAD.length; i++) t[PAGEAD[i]] = PAGEAD.length - i;
  return t;
})();

function hasPageAd(bytes) {
  if (!bytes || bytes.length < 1000) return false;
  const n = PAGEAD.length;
  const end = bytes.length - n;
  for (let i = 0; i <= end; ) {
    if (
      bytes[i] === 112 &&
      bytes[i + 1] === 97 &&
      bytes[i + 2] === 103 &&
      bytes[i + 3] === 101 &&
      bytes[i + 4] === 97 &&
      bytes[i + 5] === 100
    ) {
      return true;
    }
    i += PAGEAD_SHIFT[bytes[i + n]] || n + 1;
  }
  return false;
}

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
  if (!cache.dirty) return;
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
// 1. PlayerResponse：去视频广告 + 后台播放/画中画 + DualSubs 字幕解锁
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
      // CaptionTrack: isTranslatable (7) = true
      hasCaptionTracks = true;
      const tf = setSingleField(decodeFields(f.raw), 7, fVarint(7, 1));
      fields[i] = fMsg(1, tf);
    } else if (f.no === 2 && f.wire === 2) {
      // AudioTrack: visibility (5)=2, hasDefaultTrack (6)=true, captionsInitialState (11)=3
      let af = decodeFields(f.raw);
      af = setSingleField(af, 5, fVarint(5, 2));
      af = setSingleField(af, 6, fVarint(6, 1));
      af = setSingleField(af, 11, fVarint(11, 3));
      fields[i] = fMsg(2, af);
    }
  }

  // 替换 translationLanguages (3)，解锁 iOS 端「自动翻译」菜单供 DualSubs 接管
  fields = fields.filter(f => f.no !== 3);
  for (let i = 0; i < TRANSLATION_LANG_FIELDS.length; i++) {
    fields.push(TRANSLATION_LANG_FIELDS[i]);
  }

  if (hasCaptionTracks && !findField(fields, 6, 0)) {
    fields.push(fVarint(6, 0)); // defaultCaptionTrackIndex = 0
  }
  return encodeFields(fields);
}

function patchPlayer(buf) {
  let fields = decodeFields(buf);
  let changed = false;

  // 1) 移除视频前贴片/中插广告位：adPlacements(7)、adSlots(68)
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

  // 3) playabilityStatus(2)：解锁后台播放(11->64657230)与画中画(21->151635310)
  if (
    mapMsgFields(fields, 2, raw => {
      let ps = decodeFields(raw);
      ps = setSingleField(ps, 11, fMsg(11, [fMsg(64657230, [fVarint(1, 1)])]));
      ps = setSingleField(ps, 21, fMsg(21, [fMsg(151635310, [fVarint(1, 1), fVarint(8, 1)])]));
      return encodeFields(ps);
    })
  ) {
    changed = true;
  }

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
// 2. Browse / Next / Search：过滤首页、播放页推荐与搜索流广告
// ============================================================
function isElementAd(elemRaw, cache) {
  const elem = decodeFields(elemRaw);
  const vrcField = findField(elem, 172660663, 2);
  if (!vrcField) return false;
  const vrc = decodeFields(vrcField.raw);

  // 读取 renderInfo(2) -> layoutRender(183314536) -> eml(1)
  let eml = "";
  const ri = findField(vrc, 2, 2);
  if (ri) {
    const lr = findField(decodeFields(ri.raw), 183314536, 2);
    if (lr) {
      const ef = findField(decodeFields(lr.raw), 1, 2);
      if (ef) eml = utf8Decode(ef.raw).split("|")[0];
    }
  }

  if (eml) {
    if (cache.whiteEml.includes(eml)) return false;
    if (cache.blackEml.includes(eml)) return true;
    if (BLOCK_SHORTS_SHELF && /shorts(?!_pivot_item)/.test(eml)) return true;
  }

  // 扫描 videoInfo(1) -> videoContext(168777401) -> videoContent(5) 原始字节
  const vi = findField(vrc, 1, 2);
  if (!vi) return false;
  const vc = findField(decodeFields(vi.raw), 168777401, 2);
  if (!vc) return false;
  const content = findField(decodeFields(vc.raw), 5, 2);
  if (!content) return false;

  const isAd = hasPageAd(content.raw);
  if (eml) {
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

  const elemField = findField(fields, 153515154, 2);
  if (elemField) {
    return isElementAd(elemField.raw, cache);
  }

  // 非 ElementRenderer（传统广告 renderer 字段号）按字段号缓存判定
  const f0 = fields[0];
  if (cache.whiteNo.includes(f0.no)) return false;
  if (cache.blackNo.includes(f0.no)) return true;
  const isAd = hasPageAd(f0.raw);
  (isAd ? cache.blackNo : cache.whiteNo).push(f0.no);
  cache.dirty = true;
  return isAd;
}

function patchItemSection(raw, cache) {
  const fields = decodeFields(raw);
  const out = [];
  let changed = false;
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    if (f.no === 1 && f.wire === 2 && isRichItemAd(f.raw, cache)) {
      changed = true;
    } else {
      out.push(f);
    }
  }
  return changed ? encodeFields(out) : null;
}

function patchSectionList(raw, cache) {
  const fields = decodeFields(raw);
  const changed = mapMsgFields(fields, 1, entryRaw => {
    const ef = decodeFields(entryRaw);
    let dirty = false;
    if (mapMsgFields(ef, 50195462, r => patchItemSection(r, cache))) dirty = true;
    if (
      mapMsgFields(ef, 51845067, shelfRaw => {
        const sf = decodeFields(shelfRaw);
        return mapMsgFields(sf, 5, rscRaw => {
          const rscf = decodeFields(rscRaw);
          return mapMsgFields(rscf, 51431404, r => patchItemSection(r, cache)) ? encodeFields(rscf) : null;
        })
          ? encodeFields(sf)
          : null;
      })
    ) {
      dirty = true;
    }
    return dirty ? encodeFields(ef) : null;
  });
  return changed ? encodeFields(fields) : null;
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
  return changed ? encodeFields(fields) : null;
}

function patchBrowse(buf, cache) {
  const fields = decodeFields(buf);
  let changed = false;
  if (mapMsgFields(fields, 9, r => patchContent(r, cache))) changed = true;
  if (mapMsgFields(fields, 10, r => patchContent(r, cache))) changed = true;
  return changed ? encodeFields(fields) : null;
}

function patchNext(buf, cache) {
  const fields = decodeFields(buf);
  let changed = false;
  if (
    mapMsgFields(fields, 7, cRaw => {
      const cf = decodeFields(cRaw);
      return mapMsgFields(cf, 51779735, nrRaw => {
        const nrf = decodeFields(nrRaw);
        return mapMsgFields(nrf, 1, r => patchContent(r, cache)) ? encodeFields(nrf) : null;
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
      if (mapMsgFields(cf, 50195462, r => patchItemSection(r, cache))) dirty = true;
      if (mapMsgFields(cf, 49399797, r => patchSectionList(r, cache))) dirty = true;
      return dirty ? encodeFields(cf) : null;
    })
  ) {
    changed = true;
  }
  return changed ? encodeFields(fields) : null;
}

// ============================================================
// 3. get_watch：聚合 player(2) + next(3)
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

// ============================================================
// 4. Shorts (reel_watch_sequence)：移除插入广告条目
// ============================================================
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

// ============================================================
// 5. account/get_setting：在 App 设置页开启后台播放与画中画开关
// ============================================================
const PIP_SUB_SETTING = fMsg(3, [
  fMsg(61331416, [
    fMsg(5, [fMsg(81212182, [fMsg(1, [fMsg(1, [fVarint(1, 151)]), fVarint(3, 1)])])]),
    fMsg(6, [fMsg(81212182, [fMsg(1, [fMsg(1, [fVarint(1, 151)])])])]),
  ]),
]);

const BG_PLAY_SETTING = fMsg(6, [
  fMsg(88478200, [
    fVarint(2, 1), // backgroundPlayback
    fVarint(3, 1), // download
    fVarint(9, 1), // downloadQualitySelection
    fVarint(10, 1), // smartDownload
    fMsg(14, [fVarint(1, 1093)]), // icon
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

// ============================================================
// 6. guide：移除底部栏推广/多余按钮
// ============================================================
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

// ============================================================
// 路由分发与入口（支持 Node.js 单测导入）
// ============================================================
function dispatch(url, bytes, cache) {
  if (!bytes || !bytes.length) return null;
  // 非 protobuf（如 JSON 响应）直接跳过
  if (bytes[0] === 0x7b || bytes[0] === 0x5b) return null;
  if (url.includes("/youtubei/v1/get_watch")) return patchWatch(bytes, cache);
  if (url.includes("/youtubei/v1/player")) return patchPlayer(bytes);
  if (url.includes("/youtubei/v1/browse")) return patchBrowse(bytes, cache);
  if (url.includes("/youtubei/v1/next")) return patchNext(bytes, cache);
  if (url.includes("/youtubei/v1/search")) return patchSearch(bytes, cache);
  if (url.includes("/youtubei/v1/reel/reel_watch_sequence")) return patchShorts(bytes);
  if (url.includes("/youtubei/v1/account/get_setting")) return patchSetting(bytes);
  if (url.includes("/youtubei/v1/guide")) return patchGuide(bytes);
  return null;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    decodeFields,
    encodeFields,
    encodeVarint,
    fVarint,
    fString,
    fMsg,
    hasPageAd,
    dispatch,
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
    const bytes = getBodyBytes();
    const cache = loadAdCache();
    const out = dispatch(url, bytes, cache);
    saveAdCache(cache);
    finish(out);
  } catch (e) {
    console.log("youtube.js error: " + e);
    $done({});
  }
}
