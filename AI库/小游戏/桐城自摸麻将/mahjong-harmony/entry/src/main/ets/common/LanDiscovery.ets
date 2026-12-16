import { socket } from '@kit.NetworkKit';
import { wifiManager } from '@kit.ConnectivityKit';
import { util } from '@kit.ArkTS';
import { deviceInfo } from '@kit.BasicServicesKit';

export const DISCOVERY_PORT = 41234;
const DISCOVER_PAYLOAD = '{"type":"DISCOVER_MAHJONG_HOST"}';

export interface DiscoveredHost {
  hostName: string;
  platform: string;
  ip: string;
  port: number;
  playerCount: number;
  tableCount: number;
}

export interface HostStatsProvider {
  getPlayerCount: () => number;
  getTableCount: () => number;
}

export class LanDiscovery {
  private beaconSocket: socket.UDPSocket | null = null;
  private heartbeatTimer: number = -1;
  private textDecoder = util.TextDecoder.create('utf-8');

  static getLocalIpv4(): string {
    try {
      const ipInfo = wifiManager.getIpInfo();
      const ipNum = ipInfo.ipAddress;
      if (ipNum && ipNum !== 0) {
        const b1 = (ipNum >>> 24) & 0xff;
        const b2 = (ipNum >>> 16) & 0xff;
        const b3 = (ipNum >>> 8) & 0xff;
        const b4 = ipNum & 0xff;
        return `${b1}.${b2}.${b3}.${b4}`;
      }
    } catch (_) {}
    return '127.0.0.1';
  }

  static getDeviceHostName(): string {
    const name = deviceInfo.marketName || deviceInfo.productModel || 'HarmonyOS';
    return `${name} (鸿蒙主机)`;
  }

  async startHostBeacon(gamePort: number, statsProvider: HostStatsProvider): Promise<void> {
    this.stopHostBeacon();
    try {
      const udp = socket.constructUDPSocketInstance();
      this.beaconSocket = udp;
      await udp.bind({ address: '0.0.0.0', port: DISCOVERY_PORT, family: 1 });
      await udp.setExtraOptions({ broadcast: true });

      const buildPayload = (): string => JSON.stringify({
        type: 'MAHJONG_HOST_INFO',
        app: 'tongcheng-majiang',
        protocolVersion: 2,
        hostName: LanDiscovery.getDeviceHostName(),
        platform: 'harmonyos',
        ip: LanDiscovery.getLocalIpv4(),
        port: gamePort,
        playerCount: statsProvider.getPlayerCount(),
        tableCount: statsProvider.getTableCount()
      });

      udp.on('message', (value: socket.SocketMessageInfo) => {
        try {
          const text = this.textDecoder.decodeToString(new Uint8Array(value.message));
          if (text.includes('DISCOVER_MAHJONG_HOST')) {
            udp.send({
              address: { address: value.remoteInfo.address, port: value.remoteInfo.port, family: 1 },
              data: buildPayload()
            }).catch(() => {});
          }
        } catch (_) {}
      });

      this.heartbeatTimer = setInterval(() => {
        if (!this.beaconSocket) return;
        this.beaconSocket.send({
          address: { address: '255.255.255.255', port: DISCOVERY_PORT, family: 1 },
          data: buildPayload()
        }).catch(() => {});
      }, 3000);
    } catch (err) {
      console.error('Harmony UDP beacon failed:', JSON.stringify(err));
    }
  }

  stopHostBeacon(): void {
    if (this.heartbeatTimer !== -1) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = -1;
    }
    if (this.beaconSocket) {
      try { this.beaconSocket.close(); } catch (_) {}
      this.beaconSocket = null;
    }
  }

  static async scanLanHosts(timeoutMs: number = 1600): Promise<DiscoveredHost[]> {
    const found = new Map<string, DiscoveredHost>();
    const decoder = util.TextDecoder.create('utf-8');
    const udp = socket.constructUDPSocketInstance();
    try {
      await udp.bind({ address: '0.0.0.0', port: 0, family: 1 });
      await udp.setExtraOptions({ broadcast: true });

      udp.on('message', (value: socket.SocketMessageInfo) => {
        try {
          const text = decoder.decodeToString(new Uint8Array(value.message));
          const obj = JSON.parse(text) as Record<string, Object>;
          if (obj['type'] === 'MAHJONG_HOST_INFO' && obj['app'] === 'tongcheng-majiang') {
            const ip = String(obj['ip'] || value.remoteInfo.address);
            const port = Number(obj['port'] || 8081);
            found.set(`${ip}:${port}`, {
              hostName: String(obj['hostName'] || '局域网主机'),
              platform: String(obj['platform'] || 'unknown'),
              ip,
              port,
              playerCount: Number(obj['playerCount'] || 0),
              tableCount: Number(obj['tableCount'] || 1)
            });
          }
        } catch (_) {}
      });

      await udp.send({
        address: { address: '255.255.255.255', port: DISCOVERY_PORT, family: 1 },
        data: DISCOVER_PAYLOAD
      });

      await new Promise<void>((resolve) => setTimeout(() => resolve(), timeoutMs));
    } catch (err) {
      console.error('Harmony UDP scan error:', JSON.stringify(err));
    } finally {
      try { udp.close(); } catch (_) {}
    }
    return Array.from(found.values());
  }
}
