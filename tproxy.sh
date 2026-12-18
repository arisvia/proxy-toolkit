#!/bin/sh

# OpenWrt TProxy NFTables（兼容 sing-box / mihomo）
# 关键约束：
#   1. prerouting 绝不能对 $PROXY_FWMARK 做 return，本机 output 回灌包依赖重入 prerouting 进 tproxy。
#   2. divert 仅对 TCP 生效（UDP 仅通配 socket，socket transparent 恒不命中，每包须走 tproxy）。
#   3. $ROUTING_MARK 用于放行代理进程自身出站，必须与 $PROXY_FWMARK 不同。

# 用法（mihomo 示例）：NFT_TABLE=mihomo PROXY_PORT=12345 DNS_PORT=1053 ./tproxy.sh start
PROXY_PORT=${PROXY_PORT:-12345}         # tproxy listen_port
DNS_PORT=${DNS_PORT:-}                  # 可选：mihomo 等无 hijack-dns 时填 dns.listen 端口（如 1053）
PROXY_FWMARK=${PROXY_FWMARK:-0x1}       # 拦截流量 mark
PROXY_TABLE=${PROXY_TABLE:-100}         # 策略路由表号
PROXY_RULE_PREF=${PROXY_RULE_PREF:-100} # ip rule 优先级（防被 mwan3/Docker 插队）
ROUTING_MARK=${ROUTING_MARK:-0xff}      # 代理自身出站 mark（sing-box default_mark / mihomo routing-mark）
NFT_TABLE=${NFT_TABLE:-sing-box}        # nft table 名

setup_policy_routing() {
  if ! ip rule show | grep -q "fwmark $PROXY_FWMARK.*lookup $PROXY_TABLE"; then
    ip rule add pref $PROXY_RULE_PREF fwmark $PROXY_FWMARK table $PROXY_TABLE
  fi
  if ! ip route show table $PROXY_TABLE | grep -q "^local 0.0.0.0/0 dev lo"; then
    ip route add local 0.0.0.0/0 dev lo table $PROXY_TABLE
  fi

  if ! ip -6 rule show | grep -q "fwmark $PROXY_FWMARK.*lookup $PROXY_TABLE"; then
    ip -6 rule add pref $PROXY_RULE_PREF fwmark $PROXY_FWMARK table $PROXY_TABLE
  fi
  if ! ip -6 route show table $PROXY_TABLE | grep -q "^local ::/0 dev lo"; then
    ip -6 route add local ::/0 dev lo table $PROXY_TABLE
  fi
}

render_nft_rules() {
  cat <<EOF
table inet $NFT_TABLE {

  # 保留地址（勿加入 198.20.0.0/16 或 198.18.0.0/15 等 fakeip 网段）
  set byp4 {
    type ipv4_addr
    flags interval
    elements = {
      0.0.0.0/8,
      10.0.0.0/8,
      100.64.0.0/10,
      127.0.0.0/8,
      169.254.0.0/16,
      172.16.0.0/12,
      192.168.0.0/16,
      192.0.0.0/24,
      192.0.2.0/24,
      198.51.100.0/24,
      203.0.113.0/24,
      224.0.0.0/4,
      240.0.0.0/4,
    }
  }

  set byp6 {
    type ipv6_addr
    flags interval
    elements = {
      ::1/128,
      fc00::/7,
      fe80::/10,
      ff00::/8,
    }
  }

  # 已建立的透明 TCP 连接直接打标放行（需 kmod-nft-socket）
  chain divert {
    meta l4proto tcp socket transparent 1 meta mark set $PROXY_FWMARK accept
  }

  chain prerouting {
    type filter hook prerouting priority mangle; policy accept;

    meta l4proto != { tcp, udp } return
    jump divert

    fib daddr type local return
    fib daddr type { multicast, broadcast } return
    ip  daddr @byp4 return
    ip6 daddr @byp6 return
EOF

  if [ -n "$DNS_PORT" ]; then
    cat <<EOF
    # 53 交下方 nat 链重定向到 :$DNS_PORT
    tcp dport 53 return
    udp dport 53 return
EOF
  fi

  cat <<EOF

    meta l4proto { tcp, udp } tproxy to :$PROXY_PORT meta mark set $PROXY_FWMARK accept
  }

  chain output {
    type route hook output priority mangle; policy accept;

    meta mark $ROUTING_MARK return
    meta l4proto != { tcp, udp } return

    fib daddr type local return
    fib daddr type { multicast, broadcast } return
    ip  daddr @byp4 return
    ip6 daddr @byp6 return
EOF

  if [ -n "$DNS_PORT" ]; then
    cat <<EOF
    # 53 交下方 nat 链重定向到 :$DNS_PORT
    tcp dport 53 return
    udp dport 53 return
EOF
  fi

  cat <<EOF

    meta l4proto { tcp, udp } meta mark set $PROXY_FWMARK accept
  }
EOF

  if [ -n "$DNS_PORT" ]; then
    cat <<EOF

  # DNS NAT：保留 fib local 给 dnsmasq，接管其上游与直连 53 到 :$DNS_PORT
  chain dns_prerouting {
    type nat hook prerouting priority dstnat; policy accept;

    meta l4proto != { tcp, udp } return
    th dport != 53 return

    fib daddr type local return
    fib daddr type { multicast, broadcast } return
    ip  daddr @byp4 return
    ip6 daddr @byp6 return

    tcp dport 53 redirect to :$DNS_PORT
    udp dport 53 redirect to :$DNS_PORT
  }

  chain dns_output {
    type nat hook output priority -100; policy accept;

    meta mark $ROUTING_MARK return
    meta l4proto != { tcp, udp } return
    th dport != 53 return

    fib daddr type local return
    fib daddr type { multicast, broadcast } return
    ip  daddr @byp4 return
    ip6 daddr @byp6 return

    tcp dport 53 redirect to :$DNS_PORT
    udp dport 53 redirect to :$DNS_PORT
  }
EOF
  fi

  printf '}\n'
}

apply_nft_rules() {
  nft delete table inet $NFT_TABLE 2>/dev/null || true
  render_nft_rules | nft -f -
}

start() {
  setup_policy_routing
  apply_nft_rules
  echo "✅ $NFT_TABLE TProxy rules applied."
}

stop() {
  nft delete table inet $NFT_TABLE 2>/dev/null || true

  while ip rule show | grep -q "fwmark $PROXY_FWMARK.*lookup $PROXY_TABLE"; do
    ip rule del fwmark $PROXY_FWMARK table $PROXY_TABLE
  done
  while ip -6 rule show | grep -q "fwmark $PROXY_FWMARK.*lookup $PROXY_TABLE"; do
    ip -6 rule del fwmark $PROXY_FWMARK table $PROXY_TABLE
  done

  # 精确删路由，避免 flush 误清同表其它项
  ip route del local 0.0.0.0/0 dev lo table $PROXY_TABLE 2>/dev/null || true
  ip -6 route del local ::/0 dev lo table $PROXY_TABLE 2>/dev/null || true

  echo "🧹 $NFT_TABLE TProxy rules cleaned."
}

case "$1" in
start) start ;;
stop) stop ;;
restart)
  stop
  start
  ;;
*) echo "Usage: $0 {start|stop|restart}" ;;
esac
