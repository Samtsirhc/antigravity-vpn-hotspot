/**
 * Clash Verge Rev Global Extension Script template for VPN Hotspot Plugin.
 *
 * Copy into Clash Verge Rev -> Profiles -> Global Extension Script (全局扩展脚本)
 * or merge into your existing main(config) function.
 *
 * What this enables:
 * 1. Dedicated `Hotspot` selector group populated with all real nodes (excluding info entries).
 * 2. `SRC-IP-CIDR,192.168.137.0/24,Hotspot` rule so mobile hotspot clients route 100% through
 *    the chosen country node while the host PC stays in normal `rule` mode.
 * 3. Local-only `hotspot-probe` listener on 127.0.0.1:17897 bound directly to `Hotspot` for
 *    real-time exit IP & geo verification.
 * 4. Anti-leak overseas DoH routed via `#Hotspot` with DNS IPv6 disabled (`gvisor` TUN stack).
 */
function main(config) {
  const infoNodePattern = /(剩余流量|套餐到期|过期时间|官网|重置|Traffic|Expire)/i;
  const allProxies = Array.isArray(config.proxies)
    ? config.proxies.map((p) => p && p.name).filter((n) => n && !infoNodePattern.test(n))
    : [];

  config["proxy-groups"] = Array.isArray(config["proxy-groups"]) ? config["proxy-groups"] : [];
  if (!config["proxy-groups"].some((g) => g && g.name === "Hotspot") && allProxies.length > 0) {
    const usFirst = allProxies.filter((n) => /美国|\bUS\b/i.test(n));
    const others = allProxies.filter((n) => !/美国|\bUS\b/i.test(n));
    config["proxy-groups"].unshift({
      name: "Hotspot",
      type: "select",
      proxies: [...usFirst, ...others],
    });
  }

  config.tun = config.tun || {};
  config.tun.stack = "gvisor";
  config.tun["dns-hijack"] = ["any:53", "tcp://any:53"];

  config.listeners = Array.isArray(config.listeners) ? config.listeners : [];
  if (allProxies.length > 0 && !config.listeners.some((l) => l && l.name === "hotspot-probe")) {
    config.listeners.push({
      name: "hotspot-probe",
      type: "mixed",
      port: 17897,
      listen: "127.0.0.1",
      proxy: "Hotspot",
    });
  }

  config.dns = config.dns || {};
  config.dns.enable = true;
  config.dns.ipv6 = false;
  config.dns["enhanced-mode"] = "redir-host";
  config.dns["respect-rules"] = true;
  config.dns["default-nameserver"] = ["223.5.5.5", "119.29.29.29", "114.114.114.114"];
  config.dns["proxy-server-nameserver"] = [
    "https://doh.pub/dns-query",
    "https://dns.alidns.com/dns-query",
  ];
  config.dns["direct-nameserver"] = [
    "https://doh.pub/dns-query",
    "https://dns.alidns.com/dns-query",
  ];
  const dnsGroup = allProxies.length > 0 ? "#Hotspot" : "";
  config.dns.nameserver = [
    `https://1.1.1.1/dns-query${dnsGroup}`,
    `https://8.8.8.8/dns-query${dnsGroup}`,
  ];
  config.dns["nameserver-policy"] = {
    "geosite:cn,private": [
      "https://doh.pub/dns-query",
      "https://dns.alidns.com/dns-query",
    ],
  };

  const hotspotRules =
    allProxies.length > 0
      ? [
          "IP-CIDR,192.168.137.1/32,DIRECT,no-resolve",
          "SRC-IP-CIDR,192.168.137.0/24,Hotspot",
        ]
      : [];

  config.rules = [
    ...hotspotRules,
    ...(Array.isArray(config.rules) ? config.rules : []),
  ];

  return config;
}
