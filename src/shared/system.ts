// Pi-hole's Settings → System screen and its DHCP leases list, per instance.

export interface PiVersionPart {
  // The installed version; null when Pi-hole doesn't know it.
  local: string | null;
  // The newest release Pi-hole knows of; null when it hasn't checked.
  remote: string | null;
}

export interface PiVersions {
  core: PiVersionPart;
  web: PiVersionPart;
  ftl: PiVersionPart;
  // Only set when Pi-hole runs in its Docker image.
  docker: PiVersionPart;
}

export interface PiHostInfo {
  // nodename, plus the domain when there is one.
  hostname: string;
  // uname: system, release, version, machine.
  kernel: string;
  // Device tree model (e.g. "Raspberry Pi 4 Model B"); null when not known.
  model: string | null;
}

export interface PiSystemInfo {
  // Seconds since the host booted.
  uptime: number;
  procs: number;
  cpu: {
    cores: number;
    percent: number;
    // 1, 5 and 15 minute load averages.
    load: [number, number, number];
  };
  // KiB.
  memory: { total: number; used: number; available: number; percentUsed: number };
  swap: { total: number; used: number; percentUsed: number };
}

export interface PiSensors {
  // CPU temperature in `unit`; null when the host has no CPU sensor.
  cpuTemp: number | null;
  hotLimit: number;
  unit: 'C' | 'F' | 'K';
}

export interface PiFtlInfo {
  pid: number;
  // Seconds since FTL started.
  uptime: number;
  cpuPercent: number;
  memPercent: number;
  privacyLevel: number;
  queryFrequency: number;
  clients: { total: number; active: number };
  gravity: number;
  // webserver.api.allow_destructive: whether restarts and flushes are allowed.
  allowDestructive: boolean;
}

export interface PiCacheContent {
  type: number;
  name: string;
  valid: number;
  stale: number;
}

export interface PiMetrics {
  cache: {
    size: number;
    inserted: number;
    evicted: number;
    expired: number;
    immortal: number;
    content: PiCacheContent[];
  };
  replies: { local: number; forwarded: number; optimized: number; unanswered: number; auth: number; sum: number };
  dhcp: {
    discover: number;
    offer: number;
    request: number;
    ack: number;
    nak: number;
    decline: number;
    inform: number;
    release: number;
    noanswer: number;
    bootp: number;
    pxe: number;
    leases: { allocated4: number; pruned4: number; allocated6: number; pruned6: number };
  };
}

export interface InstanceSystem {
  host: PiHostInfo;
  system: PiSystemInfo;
  sensors: PiSensors;
  versions: PiVersions;
  ftl: PiFtlInfo;
  metrics: PiMetrics;
}

export interface SystemOverview {
  instances: string[];
  systems: Record<string, InstanceSystem>;
  // Instances whose information could not be read.
  errors: Record<string, string>;
}

export interface DhcpLease {
  // Unix time in seconds when the lease ends; 0 = never.
  expires: number;
  hwaddr: string;
  ip: string;
  // null when the client sent none (Pi-hole shows "*").
  name: string | null;
  clientid: string | null;
}

export interface FleetDhcpLease extends DhcpLease {
  instance: string;
}

export interface DhcpLeases {
  instances: string[];
  // Sorted by instance, then IP address.
  leases: FleetDhcpLease[];
  // dhcp.active of each instance that answered.
  dhcpActive: Record<string, boolean>;
  errors: Record<string, string>;
}
