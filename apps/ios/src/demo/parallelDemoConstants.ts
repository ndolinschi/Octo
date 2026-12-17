import type { HostProfile } from "../hosts/types";

export const DEMO_HOSTS: readonly HostProfile[] = [
  {
    hostId: "demo_mac_1",
    name: "Mac",
    lanUrls: ["http://192.168.1.20:8799"],
    deviceId: "demo_ipad",
    deviceName: "iPad",
    pairedAt: "2026-12-16T00:00:00Z",
    lastSeen: "2026-12-16T00:00:00Z",
    lastTransport: "lan",
    readOnly: false,
    fullWorkspace: true,
    permissions: ["read", "send", "answer", "stop", "workspace"],
  },
  {
    hostId: "demo_mac_2",
    name: "Mac",
    lanUrls: ["http://192.168.1.21:8799"],
    deviceId: "demo_ipad",
    deviceName: "iPad",
    pairedAt: "2026-12-16T00:00:00Z",
    lastSeen: "2026-12-16T00:00:00Z",
    lastTransport: "lan",
    readOnly: false,
    fullWorkspace: true,
    permissions: ["read", "send", "answer", "stop", "workspace"],
  },
];
