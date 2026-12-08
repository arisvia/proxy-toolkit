/*
 * Quantumult X 地理位置解析器（[general] geo_location_checker 的第二个参数）
 *
 *   geo_location_checker = http://ip-api.com/json/?lang=zh-CN, https://raw.githubusercontent.com/arisvia/proxy-toolkit/main/resource/scripts/geo-checker.js
 *
 * 取代旧的 resource/ip.min.js。旧版把 230 条「两位国家码 → 国旗 emoji」硬编成 Map，占了 2.5KB 里的 2.1KB；
 * 国旗本来就是 ISO 3166-1 alpha-2 的区域指示符对，按码点算出来即可，不用维护表。
 * 顺带修掉旧版两个真问题：
 *   1) statusCode != 200 时 $done(null) 后没有 return，仍会继续 JSON.parse($response.body)；
 *   2) ip-api 返回 {"status":"fail",...} 时会把 undefined 拼进标题和描述。
 * 输出字段名 (title/subtitle/ip/description) 与旧版保持一致，不改 QX 侧的展示契约。
 */
const flag = code => {
  if (!code || code.length !== 2 || !/^[a-zA-Z]{2}$/.test(code)) return "";
  const up = code.toUpperCase();
  return String.fromCodePoint(up.charCodeAt(0) - 65 + 0x1f1e6, up.charCodeAt(1) - 65 + 0x1f1e6);
};

let obj = null;
if ($response.statusCode === 200) {
  try { obj = JSON.parse($response.body); } catch (e) { obj = null; }
}

if (!obj || obj.status === "fail") {
  $done(null);
} else {
  const cc = obj.countryCode || "";
  const fl = flag(cc);
  const join = (...parts) => parts.filter(p => p !== "" && p !== null && p !== undefined).join(" ");
  $done({
    title: join(fl, obj.city || obj.country || "未知位置"),
    subtitle: obj.as || "",
    ip: obj.query || "",
    description: [
      "国家: " + join(fl, obj.country || "未知"),
      "地区: " + (obj.regionName || "-"),
      "时区: " + (obj.timezone || "-"),
      "IP: " + (obj.query || "-"),
      "运营商: " + (obj.isp || "-"),
      "数据中心: " + (obj.org || "-"),
    ].join("\n"),
  });
}
