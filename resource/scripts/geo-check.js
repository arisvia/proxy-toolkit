/*
 * 节点地理位置检测：Quantumult X 与 Loon 共用一份脚本
 *
 *   Quantumult X  [task_local]  event-interaction .../geo-check.js, tag=GeoLocation
 *   Loon          [Script]      generic script-path=.../geo-check.js, tag=GeoLocation, timeout=15
 *
 * 为什么需要这份脚本：QX 有内置的 [general] geo_location_checker = <HTTP API>, <解析脚本>，
 * 在节点/策略组上点一下就用该节点出口查地理位置。Loon 官方 [General] 没有对应键
 * （键名清单：bypass-tun / skip-proxy / dns-server / doh-server / doq-server / doh3-server /
 *  ipv6 / allow-wifi-access / wifi-access-*-port / proxy-test-url / internet-test-url /
 *  test-timeout / switch-node-after-failure-times / resource-parser / ssid-trigger / real-ip /
 *  interface-mode / force-http-engine-hosts / disable-udp-ports / disable-stun / geoip-url），
 * geoip-url / ipasn-url 是规则数据库，不是节点地理检测。所以 Loon 侧只能用 generic 脚本自建，
 * 交互方式与 streaming-check.js 一致：在脚本页点 GeoLocation，用当前选中节点/策略组跑。
 *
 * 跨运行时契约（与 streaming-check.js 同一套，已在两端跑通）：
 *   QX  $task.fetch({url, opts:{policy, redirection:false}}) → response.statusCode / headers / body
 *       路由参数是 opts.policy（官方 sample-fetch-opts-policy.js，v1.0.25(598)+）。
 *   Loon $httpClient.get({url, node, "auto-redirect":false}, cb) → response.status（Script API §7）
 *       node 可填 DIRECT / 节点名称 / 节点描述 / 策略组，入口在 $environment.params（对象）。
 *   $environment.params 形态不同：QX event-interaction 传字符串，Loon generic 传对象。
 *
 * 输出：两端都用 $done({title, htmlMessage})——Loon 官方 generic_example.js 就是这个形态
 * （我起初按 streaming-check.js 的写法用了 content，核对官方示例后改正）。
 * QX 的 geo_location_checker 解析器契约是 title/subtitle/ip/description 四字段，那是该键专用，
 * event-interaction 面板不认，所以这里统一用面板格式。
 *
 * 数据源（2026-12 实测）：
 *   https://ip-api.com/json/?lang=zh-CN  免费档只有 HTTP、45 次/分钟，失败返回 {"status":"fail"}；
 *   https://ipwho.is/                    HTTPS 免 key，失败返回 {"success":false}。
 * 先试 HTTPS 的 ipwho.is，失败再退 ip-api，两者都失败则在面板显示「查询失败」。
 */

const IS_QX = typeof $task !== "undefined";
const TIMEOUT = 8000;

const NODE = (() => {
  const p = (typeof $environment !== "undefined" && $environment.params) || "";
  if (typeof p === "string") return p;
  return p.node || (p.nodeInfo && p.nodeInfo.name) || p.policyGroup || p.policyName || p.nodeName || "";
})();

const flag = code => {
  if (!code || code.length !== 2 || !/^[a-zA-Z]{2}$/.test(code)) return "";
  const up = code.toUpperCase();
  return String.fromCodePoint(up.charCodeAt(0) - 65 + 0x1f1e6, up.charCodeAt(1) - 65 + 0x1f1e6);
};

const join = (...parts) => parts.filter(p => p !== "" && p !== null && p !== undefined).join(" ");

function request(url) {
  if (IS_QX) {
    const opts = { redirection: false };
    if (NODE) opts.policy = NODE;
    return $task.fetch({ url, method: "GET", timeout: TIMEOUT, opts })
      .then(r => ({ status: r.statusCode, body: r.body || "" }))
      .catch(() => ({ status: 0, body: "" }));
  }
  return new Promise(resolve => {
    const options = { url, method: "GET", timeout: TIMEOUT, "auto-redirect": false };
    if (NODE) options.node = NODE;
    $httpClient.get(options, (error, response, data) => {
      resolve(error ? { status: 0, body: "" } : { status: response.status, body: String(data || "") });
    });
  });
}

// 两个源归一成同一结构
function normalize(src, o) {
  if (src === "ipwho") {
    // 必须同时有 success:true 和 ip：只判 success===false 的话，响应体形状变了（没有 success 字段）
    // 会被当成成功、字段全空，后备的 ip-api 永远不触发。
    if (o.success !== true || !o.ip) return null;
    return {
      cc: o.country_code || "",
      country: o.country || "",
      region: o.region || "",
      city: o.city || "",
      isp: (o.connection && (o.connection.isp || o.connection.org)) || "",
      org: (o.connection && o.connection.org) || "",
      as: (o.connection && o.connection.asn) ? "AS" + o.connection.asn : "",
      tz: (o.timezone && o.timezone.id) || "",
      ip: o.ip || "",
    };
  }
  if (o.status !== "success" || !o.query) return null;
  return {
    cc: o.countryCode || "",
    country: o.country || "",
    region: o.regionName || "",
    city: o.city || "",
    isp: o.isp || "",
    org: o.org || "",
    as: o.as || "",
    tz: o.timezone || "",
    ip: o.query || "",
  };
}

async function probe(src, url) {
  const r = await request(url);
  if (r.status !== 200) return null;
  try { return normalize(src, JSON.parse(r.body)); } catch (e) { return null; }
}

(async () => {
  const info = (await probe("ipwho", "https://ipwho.is/?lang=zh-CN"))
    || (await probe("ipapi", "http://ip-api.com/json/?lang=zh-CN"));

  if (!info) {
    $done({ title: "地理位置", htmlMessage: "<p style=\"text-align: center\">🛑 查询失败</p>" });
    return;
  }

  const fl = flag(info.cc);
  const head = NODE ? "节点: " + NODE : "节点: 当前路由";
  const title = join(fl, info.city || info.country || "未知位置");
  const rows = [
    ["国家", join(fl, info.country || "未知")],
    ["地区", info.region || "-"],
    ["城市", info.city || "-"],
    ["时区", info.tz || "-"],
    ["IP", info.ip || "-"],
    ["运营商", info.isp || "-"],
    ["ASN", info.as || "-"],
    ["数据中心", info.org || "-"],
  ];

  const html = rows.map(r => "<b>" + r[0] + ":</b> " + r[1]).join("<br>");
  $done({
    title: title + " · " + head,
    htmlMessage: "<p style=\"text-align: center; font-family: -apple-system; font-size: large; font-weight: thin\">"
      + "----------------------<br><br>" + html + "<br><br>----------------------<br>" + head + "</p>",
  });
})();
