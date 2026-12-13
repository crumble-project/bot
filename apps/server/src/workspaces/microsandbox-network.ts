import { Rule } from "microsandbox";
import type { NetworkPolicy } from "microsandbox";

export const TCP_THROUGH_PROXY_VERSION = 1;

export const TCP_THROUGH_PROXY: NetworkPolicy = {
  defaultEgress: "allow",
  defaultIngress: "allow",
  rules: [
    Rule.allowDns(),
    { ...Rule.denyEgress({ kind: "any" }), protocols: ["udp"] },
  ],
};
