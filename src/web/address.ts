import { lookup } from "node:dns";
import { BlockList, isIPv4, isIPv6, type LookupFunction } from "node:net";
import { AgentError } from "../errors.ts";

/** Plages IPv4 qui désignent la machine, son réseau ou un usage réservé. */
const PRIVATE = new BlockList();
for (const range of [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "224.0.0.0/3",
]) {
  const [network, prefix] = range.split("/");
  PRIVATE.addSubnet(network!, Number(prefix), "ipv4");
}

/** IPv6 public : 2000::/3, sauf 6to4 et Teredo qui peuvent contenir une adresse IPv4 privée. */
const GLOBAL_IPV6 = new BlockList();
GLOBAL_IPV6.addSubnet("2000::", 3, "ipv6");
const EMBEDDED_IPV4 = new BlockList();
EMBEDDED_IPV4.addSubnet("2002::", 16, "ipv6");
EMBEDDED_IPV4.addSubnet("2001::", 32, "ipv6");

export type AddressFilter = (address: string) => boolean;

/** Vrai pour une adresse d'Internet. Un modèle ne doit pas atteindre le réseau local par une page web. */
export const isPublicAddress: AddressFilter = (address) => {
  if (isIPv4(address)) return !PRIVATE.check(address, "ipv4");
  if (!isIPv6(address)) return false;
  return GLOBAL_IPV6.check(address, "ipv6") && !EMBEDDED_IPV4.check(address, "ipv6");
};

export const forbidden = (host: string): AgentError =>
  new AgentError("private_address", `adresse locale ou réservée refusée : ${host}`);

/** Résout un nom et vérifie les adresses au moment même de la connexion : elles ne peuvent plus changer. */
export function filteredLookup(isAllowed: AddressFilter): LookupFunction {
  return (hostname, options, callback) => {
    lookup(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) return callback(error, "", 0);
      if (!addresses.every(({ address }) => isAllowed(address))) return callback(forbidden(hostname), "", 0);
      if (options.all) return callback(null, addresses);
      callback(null, addresses[0]!.address, addresses[0]!.family);
    });
  };
}
