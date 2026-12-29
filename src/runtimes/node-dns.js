export function createNodeDnsResolver() {
  return {
    async resolveMx(domain) {
      const dns = await import("node:dns/promises");
      return dns.resolveMx(domain);
    },
    async resolveSrv(name) {
      const dns = await import("node:dns/promises");
      return dns.resolveSrv(name);
    }
  };
}
