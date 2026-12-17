export type TransportKind = "lan" | "tunnel";
export type ComputerConnectionStatus = "online" | "offline" | "reconnecting" | "auth_error";

export type HostProfile = {
  hostId: string;
  name: string;
  nickname?: string;
  lanUrls: string[];
  tunnelUrl?: string;
  deviceId: string;
  deviceName: string;
  pairedAt: string;
  lastSeen?: string;
  lastTransport?: TransportKind;
  readOnly: boolean;
  fullWorkspace: boolean;
  permissions: string[];
};

export type DiscoveredHost = {
  name: string;
  hostId?: string;
  hostName?: string;
  urls: string[];
};

export type PairingClaimMe = {
  device_id: string;
  name: string;
  status: "pending" | "active";
  read_only: boolean;
  full_workspace?: boolean;
  permissions: string[];
  host_id?: string;
  host_name?: string;
  transport?: TransportKind;
  tunnel_url?: string;
  lan_urls?: string[];
};
