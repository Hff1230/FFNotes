import { socket } from '@kit.NetworkKit';
import { cryptoFramework } from '@kit.CryptoArchitectureKit';
import { util } from '@kit.ArkTS';
import { common } from '@kit.AbilityKit';
import { backgroundTaskManager } from '@kit.BackgroundTasksKit';
import { wantAgent } from '@kit.AbilityKit';
import { LanDiscovery } from '../common/LanDiscovery';
import {
  MahjongCard,
  calculateScore,
  canHu,
  cardKey,
  createDeck,
  determineWildFromShown,
  isWild,
  isZhong
} from './MahjongHuEngine';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

interface WsClient {
  conn: socket.TCPSocketConnection;
  upgraded: boolean;
  buffer: Uint8Array;
  playerId: string | null;
  playerName: string | null;
  reconnectToken: string | null;
  currentTableId: string | null;
}

interface PlayerState {
  client: WsClient | null;
  id: string;
  name: string;
  seatNum: number;
  ready: boolean;
  isAI: boolean;
  reconnectToken: string;
}

class HarmonyGameTable {
  readonly id: string;
  readonly tableNumber: number;
  readonly players = new Map<string, PlayerState>();
  hostId: string | null = null;
  readonly totalScores = new Map<string, number>();
  readonly roundReady = new Set<string>();

  started = false;
  roundPhase: 'waiting' | 'dice' | 'playing' | 'ended' = 'waiting';
  currentRound = 0;
  lastWinner: string | null = null;
  dealer = 0;
  dealerSeat = 1;
  currentPlayer = 0;
  pendingGangDraw = false;

  deck: MahjongCard[] = [];
  hands = new Map<string, MahjongCard[]>();
  discarded = new Map<string, MahjongCard[]>();
  showedFa = new Map<string, MahjongCard[]>();
  showedGang = new Map<string, MahjongCard[][]>();

  shownCard: MahjongCard | null = null;
  wildCard: MahjongCard | null = null;
  shownDirection = 1;
  shownPile = 1;
  shownCardSkipped = false;
  rollPhase = 0;
  currentRoller: string | null = null;
  firstDice: number[] | null = null;
  secondDice: number[] | null = null;

  constructor(id: string, tableNumber: number) {
    this.id = id;
    this.tableNumber = tableNumber;
  }

  sortedPlayerIds(): string[] {
    return Array.from(this.players.values())
      .sort((a, b) => a.seatNum - b.seatNum)
      .map((p) => p.id);
  }

  currentPlayerId(): string | null {
    const ids = this.sortedPlayerIds();
    return ids.length > 0 ? ids[this.currentPlayer % ids.length] : null;
  }

  isSeatOccupied(seat: number): boolean {
    for (const p of this.players.values()) {
      if (p.seatNum === seat) return true;
    }
    return false;
  }

  findFreeSeat(): number {
    for (let i = 1; i <= 4; i++) {
      if (!this.isSeatOccupied(i)) return i;
    }
    return -1;
  }

  isAllHumansDisconnected(): boolean {
    for (const p of this.players.values()) {
      if (!p.isAI && p.client !== null) return false;
    }
    return true;
  }

  getTableInfo(): Record<string, Object> {
    const pArr: Record<string, Object>[] = [];
    this.players.forEach((p) => {
      pArr.push({ id: p.id, name: p.name, seatNum: p.seatNum, ready: p.ready });
    });
    return {
      id: this.id,
      tableNumber: this.tableNumber,
      playerCount: this.players.size,
      maxPlayers: 4,
      started: this.started,
      deckCount: this.deck.length,
      players: pArr
    };
  }
}

/**
 * 鸿蒙 NEXT 单端口（8081）HTTP + RFC 6455 WebSocket 局域网主机
 * 与 PC (majiang-server.js) 及 安卓 (MahjongServer.java) 协议 100% 互通。
 */
export class MahjongHostServer {
  static readonly DEFAULT_PORT = 8081;
  private static instance: MahjongHostServer | null = null;

  static getInstance(): MahjongHostServer {
    if (!MahjongHostServer.instance) {
      MahjongHostServer.instance = new MahjongHostServer();
    }
    return MahjongHostServer.instance;
  }

  private context: common.UIAbilityContext | null = null;
  private tcpServer: socket.TCPSocketServer | null = null;
  private discovery = new LanDiscovery();
  private running = false;
  private port = MahjongHostServer.DEFAULT_PORT;
  private tableCounter = 0;

  private readonly clients = new Set<WsClient>();
  private readonly tables = new Map<string, HarmonyGameTable>();
  private readonly encoder = new util.TextEncoder();
  private readonly decoder = util.TextDecoder.create('utf-8');
  private readonly base64 = new util.Base64Helper();

  isRunning(): boolean {
    return this.running;
  }

  getHostUrl(): string {
    return `http://${LanDiscovery.getLocalIpv4()}:${this.port}`;
  }

  getTableCount(): number {
    return this.tables.size;
  }

  getHumanPlayerCount(): number {
    let cnt = 0;
    this.tables.forEach((t) => {
      t.players.forEach((p) => {
        if (!p.isAI && p.client !== null) cnt++;
      });
    });
    return cnt;
  }

  async start(context: common.UIAbilityContext, port: number = MahjongHostServer.DEFAULT_PORT): Promise<void> {
    if (this.running) return;
    this.context = context;
    this.port = port;
    this.ensureEmptyTable();

    await this.startContinuousTask(context);

    const server = socket.constructTCPSocketServerInstance();
    this.tcpServer = server;
    await server.listen({ address: '0.0.0.0', port: this.port, family: 1 });
    this.running = true;

    server.on('connect', (conn: socket.TCPSocketConnection) => {
      const client: WsClient = {
        conn,
        upgraded: false,
        buffer: new Uint8Array(0),
        playerId: null,
        playerName: null,
        reconnectToken: null,
        currentTableId: null
      };
      this.clients.add(client);

      conn.on('message', (info: socket.SocketMessageInfo) => {
        this.onClientBytes(client, new Uint8Array(info.message));
      });
      conn.on('close', () => {
        this.clients.delete(client);
        this.onClientClose(client);
      });
      conn.on('error', () => {
        this.clients.delete(client);
        this.onClientClose(client);
      });
    });

    await this.discovery.startHostBeacon(this.port, {
      getPlayerCount: () => this.getHumanPlayerCount(),
      getTableCount: () => this.getTableCount()
    });
  }

  stop(): void {
    this.running = false;
    this.discovery.stopHostBeacon();
    this.clients.forEach((c) => {
      try { c.conn.close(); } catch (_) {}
    });
    this.clients.clear();
    this.tables.clear();
    if (this.tcpServer) {
      try { this.tcpServer.off('connect'); } catch (_) {}
      this.tcpServer = null;
    }
    if (this.context) {
      backgroundTaskManager.stopBackgroundRunning(this.context).catch(() => {});
    }
  }

  private async startContinuousTask(context: common.UIAbilityContext): Promise<void> {
    try {
      const wantAgentInfo: wantAgent.WantAgentInfo = {
        wants: [{ bundleName: context.abilityInfo.bundleName, abilityName: context.abilityInfo.name }],
        actionType: wantAgent.OperationType.START_ABILITY,
        requestCode: 8081,
        actionFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG]
      };
      const agent = await wantAgent.getWantAgent(wantAgentInfo);
      await backgroundTaskManager.startBackgroundRunning(
        context,
        backgroundTaskManager.BackgroundMode.DATA_TRANSFER,
        agent
      );
    } catch (err) {
      console.warn('Background continuous task skipped:', JSON.stringify(err));
    }
  }

  // ==================== HTTP + RFC 6455 WebSocket 帧解析 ====================
  private concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
    const out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
  }

  private onClientBytes(client: WsClient, chunk: Uint8Array): void {
    client.buffer = this.concatBytes(client.buffer, chunk);
    if (!client.upgraded) {
      const text = this.decoder.decodeToString(client.buffer);
      const headerEnd = text.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;
      const headerBlock = text.substring(0, headerEnd);
      const consumedBytes = this.encoder.encodeInto(headerBlock + '\r\n\r\n').length;
      client.buffer = client.buffer.slice(consumedBytes);
      this.handleHttpOrUpgrade(client, headerBlock).catch(() => {
        try { client.conn.close(); } catch (_) {}
      });
    } else {
      this.drainWsFrames(client);
    }
  }

  private async handleHttpOrUpgrade(client: WsClient, headerBlock: string): Promise<void> {
    const lines = headerBlock.split('\r\n');
    const firstLine = lines[0] || '';
    const parts = firstLine.split(' ');
    let rawPath = parts.length >= 2 ? parts[1] : '/';
    const qIdx = rawPath.indexOf('?');
    if (qIdx >= 0) rawPath = rawPath.substring(0, qIdx);

    const headers = new Map<string, string>();
    for (let i = 1; i < lines.length; i++) {
      const idx = lines[i].indexOf(':');
      if (idx > 0) {
        headers.set(lines[i].substring(0, idx).trim().toLowerCase(), lines[i].substring(idx + 1).trim());
      }
    }

    const upgrade = headers.get('upgrade') || '';
    const wsKey = headers.get('sec-websocket-key') || '';
    if (upgrade.toLowerCase() === 'websocket' && wsKey.length > 0) {
      const sha1 = cryptoFramework.createMd('SHA1');
      await sha1.update({ data: this.encoder.encodeInto(wsKey + WS_GUID) });
      const digest = await sha1.digest();
      const accept = this.base64.encodeToStringSync(digest.data);
      const resp =
        'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`;
      client.upgraded = true;
      await client.conn.send({ data: resp });
      this.drainWsFrames(client);
      return;
    }

    let pathname = '/';
    try {
      pathname = decodeURIComponent(rawPath);
    } catch (_) {
      await this.sendHttp(client, '400 Bad Request', 'text/plain; charset=utf-8', this.encoder.encodeInto('Bad Request'), 'no-store');
      try { client.conn.close(); } catch (_) {}
      return;
    }

    if (pathname === '/' || pathname === '/index.html') {
      const html = this.readRawFile('majiang-lan.html');
      if (html) {
        await this.sendHttp(client, '200 OK', 'text/html; charset=utf-8', html, 'no-store, no-cache, must-revalidate');
      } else {
        await this.sendHttp(client, '404 Not Found', 'text/plain', this.encoder.encodeInto('Not Found'), 'no-store');
      }
    } else if (pathname === '/api/host-info') {
      const info = JSON.stringify({
        app: 'tongcheng-majiang',
        protocolVersion: 2,
        hostName: LanDiscovery.getDeviceHostName(),
        platform: 'harmonyos',
        ip: LanDiscovery.getLocalIpv4(),
        port: this.port,
        playerCount: this.getHumanPlayerCount(),
        tableCount: this.tables.size
      });
      await this.sendHttp(client, '200 OK', 'application/json; charset=utf-8', this.encoder.encodeInto(info), 'no-store');
    } else if (pathname.startsWith('/Images/') && !pathname.includes('..')) {
      const img = this.readRawFile(pathname.substring(1));
      if (img) {
        const ct = pathname.toLowerCase().endsWith('.jpg') ? 'image/jpeg' : 'image/png';
        await this.sendHttp(client, '200 OK', ct, img, 'public, max-age=86400');
      } else {
        await this.sendHttp(client, '404 Not Found', 'text/plain', this.encoder.encodeInto('Not Found'), 'no-store');
      }
    } else {
      await this.sendHttp(client, '404 Not Found', 'text/plain', this.encoder.encodeInto('Not Found'), 'no-store');
    }
    try { client.conn.close(); } catch (_) {}
  }

  private async sendHttp(client: WsClient, status: string, contentType: string, body: Uint8Array, cacheControl: string): Promise<void> {
    const header =
      `HTTP/1.1 ${status}\r\n` +
      `Content-Type: ${contentType}\r\n` +
      `Content-Length: ${body.length}\r\n` +
      `Cache-Control: ${cacheControl}\r\n` +
      'Access-Control-Allow-Origin: *\r\n' +
      'Connection: close\r\n\r\n';
    const full = this.concatBytes(this.encoder.encodeInto(header), body);
    await client.conn.send({ data: full.buffer });
  }

  private readRawFile(relPath: string): Uint8Array | null {
    if (!this.context) return null;
    try {
      return this.context.resourceManager.getRawFileContentSync(relPath);
    } catch (_) {
      return null;
    }
  }

  private drainWsFrames(client: WsClient): void {
    while (client.buffer.length >= 2) {
      const b1 = client.buffer[0];
      const b2 = client.buffer[1];
      const opcode = b1 & 0x0f;
      const masked = (b2 & 0x80) !== 0;
      let payloadLen = b2 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (client.buffer.length < 4) return;
        payloadLen = (client.buffer[2] << 8) | client.buffer[3];
        offset = 4;
      } else if (payloadLen === 127) {
        if (client.buffer.length < 10) return;
        payloadLen = (client.buffer[6] << 24) | (client.buffer[7] << 16) | (client.buffer[8] << 8) | client.buffer[9];
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      const frameLen = offset + maskLen + payloadLen;
      if (client.buffer.length < frameLen) return;

      const payload = new Uint8Array(payloadLen);
      if (masked) {
        const maskKey = client.buffer.slice(offset, offset + 4);
        const start = offset + 4;
        for (let i = 0; i < payloadLen; i++) {
          payload[i] = client.buffer[start + i] ^ maskKey[i % 4];
        }
      } else {
        payload.set(client.buffer.slice(offset, offset + payloadLen));
      }
      client.buffer = client.buffer.slice(frameLen);

      if (opcode === 0x8) {
        try { client.conn.close(); } catch (_) {}
        return;
      } else if (opcode === 0x9) {
        this.sendWsFrame(client, 0xa, payload);
      } else if (opcode === 0x1) {
        this.onWsText(client, this.decoder.decodeToString(payload));
      }
    }
  }

  private sendWsText(client: WsClient | null, text: string): void {
    if (!client || !client.upgraded) return;
    this.sendWsFrame(client, 0x1, this.encoder.encodeInto(text));
  }

  private sendWsFrame(client: WsClient, opcode: number, data: Uint8Array): void {
    let header: Uint8Array;
    if (data.length < 126) {
      header = new Uint8Array([0x80 | opcode, data.length]);
    } else if (data.length <= 65535) {
      header = new Uint8Array([0x80 | opcode, 126, (data.length >> 8) & 0xff, data.length & 0xff]);
    } else {
      header = new Uint8Array([0x80 | opcode, 127, 0, 0, 0, 0,
        (data.length >> 24) & 0xff, (data.length >> 16) & 0xff, (data.length >> 8) & 0xff, data.length & 0xff]);
    }
    const frame = this.concatBytes(header, data);
    client.conn.send({ data: frame.buffer }).catch(() => {});
  }

  // ==================== 房间自动管理与麻将逻辑 ====================
  private ensureEmptyTable(): void {
    const openTables = Array.from(this.tables.values()).filter((t) => !t.started && t.players.size < 4);
    if (openTables.length === 0 && this.tables.size < 20) {
      this.tableCounter++;
      const id = `table_${this.tableCounter}`;
      this.tables.set(id, new HarmonyGameTable(id, this.tableCounter));
    } else if (openTables.length > 1) {
      openTables.sort((a, b) => (b.players.size !== a.players.size ? b.players.size - a.players.size : a.tableNumber - b.tableNumber));
      for (let i = 1; i < openTables.length; i++) {
        if (openTables[i].players.size === 0) this.tables.delete(openTables[i].id);
      }
    }
  }

  private buildTableList(): Record<string, Object>[] {
    return Array.from(this.tables.values())
      .sort((a, b) => a.tableNumber - b.tableNumber)
      .map((t) => t.getTableInfo());
  }

  private broadcastTableList(): void {
    const payload = JSON.stringify({ type: 'tableList', tables: this.buildTableList() });
    this.clients.forEach((c) => this.sendWsText(c, payload));
  }

  private onWsText(client: WsClient, raw: string): void {
    try {
      const msg = JSON.parse(raw) as Record<string, Object>;
      const type = String(msg['type'] || '');
      switch (type) {
        case 'ping':
          this.sendWsText(client, JSON.stringify({ type: 'pong', ts: Date.now() }));
          break;
        case 'login': {
          const name = String(msg['name'] || '玩家').trim().slice(0, 20) || '玩家';
          const token = String(msg['reconnectToken'] || '');
          let reconnected = false;
          if (token) {
            for (const t of this.tables.values()) {
              for (const p of t.players.values()) {
                if (!p.isAI && p.client === null && p.reconnectToken === token) {
                  p.client = client;
                  client.playerId = p.id;
                  client.playerName = p.name;
                  client.reconnectToken = p.reconnectToken;
                  client.currentTableId = t.id;
                  reconnected = true;
                  this.sendWsText(client, JSON.stringify({
                    type: 'loginSuccess', playerId: p.id, playerName: p.name, reconnectToken: p.reconnectToken
                  }));
                  this.sendPlayerList(t, client);
                  if (t.started) this.sendGameState(t, p.id);
                  if (t.roundPhase === 'dice') this.sendDiceState(t, client);
                  break;
                }
              }
              if (reconnected) break;
            }
          }
          if (!reconnected) {
            client.playerId = `player_${Date.now()}_${Math.floor(Math.random() * 99999)}`;
            client.playerName = name;
            client.reconnectToken = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
            this.sendWsText(client, JSON.stringify({
              type: 'loginSuccess', playerId: client.playerId, playerName: name, reconnectToken: client.reconnectToken
            }));
            this.sendWsText(client, JSON.stringify({ type: 'tableList', tables: this.buildTableList() }));
          }
          break;
        }
        case 'getTableList':
          this.sendWsText(client, JSON.stringify({ type: 'tableList', tables: this.buildTableList() }));
          break;
        case 'createTable':
          this.sendWsText(client, JSON.stringify({ type: 'error', message: '暂不支持手动建房，当前桌满后将自动开启新房' }));
          break;
        case 'joinTable': {
          if (!client.playerId) return;
          const t = this.tables.get(String(msg['tableId'] || ''));
          const seatReq = Number(msg['seatNum'] || -1);
          if (!t || t.started || t.players.size >= 4) {
            this.sendWsText(client, JSON.stringify({ type: 'error', message: '无法加入牌桌（已满或已开局）' }));
            return;
          }
          let seat = seatReq >= 1 && seatReq <= 4 && !t.isSeatOccupied(seatReq) ? seatReq : t.findFreeSeat();
          if (seat === -1) return;
          t.players.set(client.playerId, {
            client,
            id: client.playerId,
            name: client.playerName || '玩家',
            seatNum: seat,
            ready: false,
            isAI: false,
            reconnectToken: client.reconnectToken || ''
          });
          if (!t.hostId || !t.players.has(t.hostId)) t.hostId = client.playerId;
          client.currentTableId = t.id;
          this.broadcastPlayerList(t);
          this.ensureEmptyTable();
          this.broadcastTableList();
          break;
        }
        case 'leaveTable': {
          if (!client.currentTableId || !client.playerId) return;
          const t = this.tables.get(client.currentTableId);
          const tid = client.currentTableId;
          client.currentTableId = null;
          if (t) {
            if (!t.started) {
              t.players.delete(client.playerId);
              if (t.hostId === client.playerId) {
                const nextH = Array.from(t.players.values()).find((p) => !p.isAI);
                t.hostId = nextH ? nextH.id : null;
              }
              if (t.players.size === 0) this.tables.delete(tid);
              else this.broadcastPlayerList(t);
              this.ensureEmptyTable();
            } else {
              const p = t.players.get(client.playerId);
              if (p) { p.client = null; p.ready = false; }
              this.broadcastPlayerList(t);
              this.checkAITurn(t);
            }
          }
          this.broadcastTableList();
          break;
        }
        case 'addAI': {
          const t = client.currentTableId ? this.tables.get(client.currentTableId) : undefined;
          if (t && !t.started && client.playerId) {
            if (t.hostId !== client.playerId) {
              this.sendWsText(client, JSON.stringify({ type: 'error', message: '只有房主可以添加AI' }));
              return;
            }
            if (t.players.size >= 4) {
              this.sendWsText(client, JSON.stringify({ type: 'error', message: '当前牌桌已满4人' }));
              return;
            }
            const names = ['', '小东', '小南', '小西', '小北'];
            const seat = t.findFreeSeat();
            if (seat !== -1) {
              const aiId = `ai_${Date.now()}_${seat}_${Math.floor(Math.random() * 999)}`;
              t.players.set(aiId, { client: null, id: aiId, name: names[seat], seatNum: seat, ready: true, isAI: true, reconnectToken: '' });
              t.roundReady.add(aiId);
              this.broadcastPlayerList(t);
              this.ensureEmptyTable();
              this.broadcastTableList();
              this.checkStart(t);
            }
          }
          break;
        }
        case 'removeAI': {
          const t = client.currentTableId ? this.tables.get(client.currentTableId) : undefined;
          if (t && !t.started && client.playerId) {
            if (t.hostId !== client.playerId) {
              this.sendWsText(client, JSON.stringify({ type: 'error', message: '只有房主可以移除AI' }));
              return;
            }
            const aiList = Array.from(t.players.values()).filter((p) => p.isAI);
            if (aiList.length > 0) {
              const lastAi = aiList[aiList.length - 1];
              t.players.delete(lastAi.id);
              t.roundReady.delete(lastAi.id);
              this.broadcastPlayerList(t);
              this.ensureEmptyTable();
              this.broadcastTableList();
            }
          }
          break;
        }
        case 'ready': {
          const t = client.currentTableId ? this.tables.get(client.currentTableId) : undefined;
          if (t && client.playerId && (t.roundPhase === 'waiting' || t.roundPhase === 'ended')) {
            const p = t.players.get(client.playerId);
            if (p) {
              p.ready = Boolean(msg['ready']);
              if (t.roundPhase === 'ended') {
                if (p.ready) t.roundReady.add(p.id); else t.roundReady.delete(p.id);
              }
              this.broadcastPlayerList(t);
              this.checkStart(t);
            }
          }
          break;
        }
        case 'diceRoll': {
          const t = client.currentTableId ? this.tables.get(client.currentTableId) : undefined;
          if (t && client.playerId) this.handleDiceRoll(t, client.playerId);
          break;
        }
        case 'draw': {
          const t = client.currentTableId ? this.tables.get(client.currentTableId) : undefined;
          if (t && client.playerId) this.handleDraw(t, client.playerId);
          break;
        }
        case 'play': {
          const t = client.currentTableId ? this.tables.get(client.currentTableId) : undefined;
          if (t && client.playerId) this.handlePlay(t, client.playerId, String(msg['cardId'] || ''));
          break;
        }
        case 'changeFa': {
          const t = client.currentTableId ? this.tables.get(client.currentTableId) : undefined;
          if (t && client.playerId) this.handleChangeFa(t, client.playerId);
          break;
        }
        case 'gang': {
          const t = client.currentTableId ? this.tables.get(client.currentTableId) : undefined;
          if (t && client.playerId) this.handleGang(t, client.playerId, String(msg['cardId'] || ''));
          break;
        }
        case 'hu': {
          const t = client.currentTableId ? this.tables.get(client.currentTableId) : undefined;
          if (t && client.playerId && !this.checkAndHu(t, client.playerId)) {
            this.sendWsText(client, JSON.stringify({ type: 'error', message: '当前不能胡牌' }));
          }
          break;
        }
        case 'chat': {
          const t = client.currentTableId ? this.tables.get(client.currentTableId) : undefined;
          const text = String(msg['text'] || '').trim().slice(0, 200);
          if (t && text) this.broadcastMessage(t, `${client.playerName}: ${text}`);
          break;
        }
      }
    } catch (_) {}
  }

  private onClientClose(client: WsClient): void {
    if (!client.currentTableId || !client.playerId) return;
    const t = this.tables.get(client.currentTableId);
    if (!t) return;
    const p = t.players.get(client.playerId);
    if (p && p.client === client) {
      p.client = null;
      p.ready = false;
    }
    if (!t.started) {
      const pid = client.playerId;
      const tid = client.currentTableId;
      setTimeout(() => {
        const cur = this.tables.get(tid);
        if (cur && !cur.started) {
          const dp = cur.players.get(pid);
          if (dp && dp.client === null) {
            cur.players.delete(pid);
            if (cur.isAllHumansDisconnected()) this.tables.delete(tid);
            else this.broadcastPlayerList(cur);
            this.ensureEmptyTable();
            this.broadcastTableList();
          }
        }
      }, 5000);
    } else {
      setTimeout(() => this.checkAITurn(t), 1000);
      this.broadcastPlayerList(t);
      this.broadcastTableList();
    }
  }

  private checkStart(t: HarmonyGameTable): void {
    const allReady = t.players.size === 4 && Array.from(t.players.values()).every((p) => p.ready);
    if ((t.roundPhase === 'waiting' || !t.started) && allReady) {
      this.startDicePhase(t);
      this.ensureEmptyTable();
      this.broadcastTableList();
    } else if (t.roundPhase === 'ended' && allReady) {
      this.startDicePhase(t);
    }
  }

  private startDicePhase(t: HarmonyGameTable): void {
    t.started = true;
    t.currentRound++;
    t.roundPhase = 'dice';
    t.pendingGangDraw = false;
    const ids = t.sortedPlayerIds();
    if (t.currentRound === 1 || !t.lastWinner || !ids.includes(t.lastWinner)) {
      t.dealer = 0;
      t.dealerSeat = t.players.get(ids[0])?.seatNum || 1;
    } else {
      t.dealer = ids.indexOf(t.lastWinner);
      t.dealerSeat = t.players.get(t.lastWinner)?.seatNum || 1;
    }
    t.rollPhase = 1;
    t.firstDice = null;
    t.secondDice = null;
    t.shownCard = null;
    t.wildCard = null;
    t.currentRoller = ids[t.dealer];
    this.broadcastDiceState(t);
    this.checkAITurn(t);
  }

  private handleDiceRoll(t: HarmonyGameTable, pid: string): void {
    if (t.roundPhase !== 'dice' || t.currentRoller !== pid) return;
    const d1 = Math.floor(Math.random() * 6) + 1;
    const d2 = Math.floor(Math.random() * 6) + 1;
    const p = t.players.get(pid);
    if (t.rollPhase === 1) {
      t.firstDice = [d1, d2];
      t.rollPhase = 2;
      const ids = t.sortedPlayerIds();
      t.currentRoller = ids[(ids.indexOf(pid) + d1 + d2 - 1) % 4];
      this.broadcastMessage(t, `🎲 ${p?.name || ''} 掷出 ${d1}+${d2}=${d1 + d2} 点`);
      this.broadcastDiceState(t);
      setTimeout(() => this.checkAITurn(t), 500);
    } else if (t.rollPhase === 2) {
      t.secondDice = [d1, d2];
      t.rollPhase = 3;
      this.broadcastMessage(t, `🎲 ${p?.name || ''} 掷出 ${d1}+${d2}=${d1 + d2} 点`);
      t.deck = createDeck();
      for (let i = t.deck.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        const tmp = t.deck[i]; t.deck[i] = t.deck[j]; t.deck[j] = tmp;
      }
      t.shownCard = t.deck.pop() || null;
      t.wildCard = t.shownCard ? determineWildFromShown(t.shownCard) : null;
      t.shownDirection = t.firstDice ? (((t.firstDice[0] + t.firstDice[1] - 1) % 4) + 1) : 1;
      t.shownPile = Math.max(1, Math.min(17, d1 + d2));
      t.shownCardSkipped = false;
      this.broadcastDiceState(t);
      setTimeout(() => this.dealAndStart(t), 600);
    }
  }

  private dealAndStart(t: HarmonyGameTable): void {
    const dealMsg = JSON.stringify({ type: 'dealStart' });
    t.players.forEach((p) => this.sendWsText(p.client, dealMsg));
    const ids = t.sortedPlayerIds();
    t.hands.clear(); t.discarded.clear(); t.showedFa.clear(); t.showedGang.clear();
    ids.forEach((pid) => {
      t.hands.set(pid, []); t.discarded.set(pid, []); t.showedFa.set(pid, []); t.showedGang.set(pid, []);
    });
    for (let r = 0; r < 13; r++) {
      for (let i = 0; i < 4; i++) {
        const pid = ids[(t.dealer + i) % 4];
        const card = t.deck.shift();
        if (card) t.hands.get(pid)?.push(card);
      }
    }
    const extra = t.deck.shift();
    if (extra) t.hands.get(ids[t.dealer])?.push(extra);
    t.roundPhase = 'playing';
    t.currentPlayer = t.dealer;
    this.broadcastGameState(t);
    this.checkAITurn(t);
  }

  private isExchangeCard(t: HarmonyGameTable, card: MahjongCard): boolean {
    if (!t.wildCard) return false;
    const wildIsFa = t.wildCard.type === 'arrow' && t.wildCard.rank === '发';
    return card.type === 'arrow' && (wildIsFa ? card.rank === '中' : card.rank === '发');
  }

  private getGangableKeys(t: HarmonyGameTable, pid: string): string[] {
    const cnt = new Map<string, number>();
    for (const c of t.hands.get(pid) || []) {
      if (isWild(c, t.wildCard)) continue;
      if (isZhong(c) && t.wildCard && t.wildCard.type === 'arrow' && (t.wildCard.rank === '中' || t.wildCard.rank === '发')) continue;
      cnt.set(cardKey(c), (cnt.get(cardKey(c)) || 0) + 1);
    }
    const res: string[] = [];
    cnt.forEach((v, k) => { if (v === 4) res.push(k); });
    return res;
  }

  private handleDraw(t: HarmonyGameTable, pid: string): void {
    if (t.roundPhase !== 'playing' || t.currentPlayerId() !== pid) return;
    const hand = t.hands.get(pid) || [];
    const gangCnt = (t.showedGang.get(pid) || []).length;
    if (hand.length !== 13 - gangCnt * 3) return;
    const card = t.pendingGangDraw ? (t.pendingGangDraw = false, t.deck.pop()) : t.deck.shift();
    if (!card) { this.triggerDrawRound(t); return; }
    hand.push(card);
    this.broadcastGameState(t);
  }

  private handlePlay(t: HarmonyGameTable, pid: string, cardId: string): void {
    if (t.roundPhase !== 'playing' || t.currentPlayerId() !== pid || t.pendingGangDraw) return;
    const hand = t.hands.get(pid) || [];
    const gangCnt = (t.showedGang.get(pid) || []).length;
    if (hand.length !== 14 - gangCnt * 3) return;
    const idx = hand.findIndex((c) => c.id === cardId);
    if (idx === -1) return;
    const card = hand[idx];
    if (this.isExchangeCard(t, card)) { this.handleChangeFa(t, pid); return; }
    if (isWild(card, t.wildCard)) return;
    hand.splice(idx, 1);
    t.discarded.get(pid)?.push(card);
    t.currentPlayer = (t.currentPlayer + 1) % 4;
    this.broadcastGameState(t);
    this.checkAITurn(t);
  }

  private handleChangeFa(t: HarmonyGameTable, pid: string): void {
    if (t.roundPhase !== 'playing' || t.currentPlayerId() !== pid || t.pendingGangDraw) return;
    const hand = t.hands.get(pid) || [];
    const idx = hand.findIndex((c) => this.isExchangeCard(t, c));
    if (idx === -1) return;
    const fa = hand.splice(idx, 1)[0];
    t.showedFa.get(pid)?.push(fa);
    const drawn = t.deck.pop();
    this.broadcastMessage(t, `${t.players.get(pid)?.name || ''} 换了一张"${fa.rank}"`);
    if (!drawn) { this.triggerDrawRound(t); return; }
    hand.push(drawn);
    this.broadcastGameState(t);
  }

  private handleGang(t: HarmonyGameTable, pid: string, cardId: string): void {
    if (t.roundPhase !== 'playing' || t.currentPlayerId() !== pid || t.pendingGangDraw) return;
    const hand = t.hands.get(pid) || [];
    const gangCnt = (t.showedGang.get(pid) || []).length;
    if (hand.length !== 14 - gangCnt * 3) return;
    const target = hand.find((c) => c.id === cardId);
    if (!target || !this.getGangableKeys(t, pid).includes(cardKey(target))) return;
    const k = cardKey(target);
    const gangCards = hand.filter((c) => cardKey(c) === k);
    if (gangCards.length !== 4) return;
    t.hands.set(pid, hand.filter((c) => cardKey(c) !== k));
    t.showedGang.get(pid)?.push(gangCards);
    t.pendingGangDraw = true;
    this.broadcastMessage(t, `${t.players.get(pid)?.name || ''} 暗杠！`);
    this.broadcastGameState(t);
  }

  private checkAndHu(t: HarmonyGameTable, pid: string): boolean {
    if (t.roundPhase !== 'playing' || t.currentPlayerId() !== pid) return false;
    if (!canHu(t.hands.get(pid) || [], t.wildCard, t.showedGang.get(pid) || [])) return false;
    const base = calculateScore((t.showedFa.get(pid) || []).length, (t.showedGang.get(pid) || []).length);
    const total = base * 3;
    t.totalScores.set(pid, (t.totalScores.get(pid) || 0) + total);
    t.players.forEach((_, op) => {
      if (op !== pid) t.totalScores.set(op, (t.totalScores.get(op) || 0) - base);
    });
    t.roundPhase = 'ended';
    t.lastWinner = pid;
    t.roundReady.clear();
    t.players.forEach((p) => { p.ready = p.isAI; });
    this.broadcastRoundEnd(t, pid, t.players.get(pid)?.name || '', total);
    this.broadcastGameState(t);
    return true;
  }

  private triggerDrawRound(t: HarmonyGameTable): void {
    this.broadcastMessage(t, '牌堆已空，流局！');
    t.roundPhase = 'ended';
    t.roundReady.clear();
    t.players.forEach((p) => { p.ready = p.isAI; });
    this.broadcastRoundEnd(t, null, '无人', 0);
    this.broadcastGameState(t);
  }

  private checkAITurn(t: HarmonyGameTable): void {
    if (t.roundPhase === 'dice' && t.currentRoller) {
      const r = t.players.get(t.currentRoller);
      if (r && (r.isAI || r.client === null)) {
        const rid = t.currentRoller;
        setTimeout(() => this.handleDiceRoll(t, rid), 500);
      }
      return;
    }
    if (t.roundPhase === 'playing') {
      const pid = t.currentPlayerId();
      if (!pid) return;
      const p = t.players.get(pid);
      if (!p || (!p.isAI && p.client !== null)) return;
      setTimeout(() => this.runAITurn(t, pid), 700);
    }
  }

  private runAITurn(t: HarmonyGameTable, pid: string): void {
    if (t.roundPhase !== 'playing' || t.currentPlayerId() !== pid) return;
    const hand = t.hands.get(pid) || [];
    const gangCnt = (t.showedGang.get(pid) || []).length;
    if (hand.length < 14 - gangCnt * 3) {
      const card = t.pendingGangDraw ? (t.pendingGangDraw = false, t.deck.pop()) : t.deck.shift();
      if (!card) { this.triggerDrawRound(t); return; }
      hand.push(card);
      this.broadcastGameState(t);
    }
    if (this.checkAndHu(t, pid)) return;
    if (hand.some((c) => this.isExchangeCard(t, c))) {
      this.handleChangeFa(t, pid);
      if (t.roundPhase === 'playing') setTimeout(() => this.runAITurn(t, pid), 400);
      return;
    }
    const pick = hand.find((c) => !isWild(c, t.wildCard) && !this.isExchangeCard(t, c));
    if (pick) this.handlePlay(t, pid, pick.id);
    else {
      t.currentPlayer = (t.currentPlayer + 1) % 4;
      this.broadcastGameState(t);
      this.checkAITurn(t);
    }
  }

  private broadcastPlayerList(t: HarmonyGameTable): void {
    t.players.forEach((p) => { if (p.client) this.sendPlayerList(t, p.client); });
  }

  private sendPlayerList(t: HarmonyGameTable, client: WsClient): void {
    const players = Array.from(t.players.values()).map((p) => ({
      id: p.id, name: p.name, seatNum: p.seatNum, ready: p.ready, isAI: p.isAI,
      totalScore: t.totalScores.get(p.id) || 0
    }));
    this.sendWsText(client, JSON.stringify({
      type: 'playerList', players, hostId: t.hostId, tableNumber: t.tableNumber, started: t.started, roundPhase: t.roundPhase
    }));
  }

  private broadcastDiceState(t: HarmonyGameTable): void {
    t.players.forEach((p) => { if (p.client) this.sendDiceState(t, p.client); });
  }

  private buildWallState(t: HarmonyGameTable): Record<string, Object> {
    const ws: Record<string, Object> = {};
    const remaining = t.deck.length;
    const perSide = Math.floor(remaining / 4);
    const extra = remaining % 4;
    for (let d = 1; d <= 4; d++) {
      const cardsInDir = perSide + (d <= extra ? 1 : 0);
      const piles = Math.min(17, Math.ceil(cardsInDir / 2));
      ws[String(d)] = { start: piles > 0 ? 1 : 0, count: piles };
    }
    return ws;
  }

  private sendDiceState(t: HarmonyGameTable, client: WsClient): void {
    this.sendWsText(client, JSON.stringify({
      type: 'diceState',
      data: {
        firstRoll: t.firstDice ? { values: t.firstDice } : null,
        secondRoll: t.secondDice ? { values: t.secondDice } : null,
        currentRoller: t.currentRoller,
        rollPhase: t.rollPhase,
        roundPhase: t.roundPhase,
        shownCard: t.shownCard,
        wildCard: t.wildCard,
        drawInfo: t.rollPhase === 3 ? { shownDirection: t.shownDirection, shownPile: t.shownPile } : null
      }
    }));
  }

  private broadcastGameState(t: HarmonyGameTable): void {
    t.players.forEach((p) => { if (p.client) this.sendGameState(t, p.id); });
  }

  private sendGameState(t: HarmonyGameTable, pid: string): void {
    const target = t.players.get(pid);
    if (!target || !target.client) return;
    const ids = t.sortedPlayerIds();
    const isEnded = t.roundPhase === 'ended';
    const curPid = t.currentPlayerId() || ids[0];
    const playerInfo: Record<string, Object> = {};
    ids.forEach((idKey) => {
      const p = t.players.get(idKey)!;
      const isSelf = idKey === pid;
      const disc = t.discarded.get(idKey) || [];
      const gangs = t.showedGang.get(idKey) || [];
      const pi: Record<string, Object> = {
        name: p.name,
        seatNum: p.seatNum,
        handCount: (t.hands.get(idKey) || []).length,
        showedCards: {
          fa: t.showedFa.get(idKey) || [],
          gang: (isSelf || isEnded) ? gangs : gangs.map((g) => g.map(() => ({ hidden: true })))
        },
        discardedCards: (isSelf || isEnded) ? disc : disc.map(() => ({ hidden: true })),
        discardedCount: disc.length
      };
      if (isEnded) pi['hand'] = t.hands.get(idKey) || [];
      playerInfo[idKey] = pi;
    });

    const myHand = t.hands.get(pid) || [];
    const myGangCnt = (t.showedGang.get(pid) || []).length;
    const isMyTurn = pid === curPid && t.roundPhase === 'playing';
    this.sendWsText(target.client, JSON.stringify({
      type: 'gameState',
      data: {
        started: t.started,
        currentPlayer: t.currentPlayer,
        currentPlayerSeat: t.players.get(curPid)?.seatNum || 1,
        dealer: t.dealer,
        dealerSeat: t.dealerSeat,
        myIndex: ids.indexOf(pid),
        mySeatNum: target.seatNum,
        myHand,
        wildCard: t.wildCard,
        shownCard: t.shownCard,
        shownCardSkipped: t.shownCardSkipped,
        drawInfo: { shownDirection: t.shownDirection, shownPile: t.shownPile },
        wallState: this.buildWallState(t),
        deckCount: t.deck.length,
        playerInfo,
        roundPhase: t.roundPhase,
        currentRound: t.currentRound,
        canChangeFa: isMyTurn && myHand.some((c) => this.isExchangeCard(t, c)),
        canGang: isMyTurn && this.getGangableKeys(t, pid).length > 0,
        canHu: isMyTurn && canHu(myHand, t.wildCard, t.showedGang.get(pid) || []),
        pendingGangDraw: isMyTurn && t.pendingGangDraw,
        canDraw: isMyTurn && (t.pendingGangDraw || myHand.length === 13 - myGangCnt * 3)
      }
    }));
  }

  private broadcastRoundEnd(t: HarmonyGameTable, winnerId: string | null, winnerName: string, score: number): void {
    const scores: Record<string, number> = {};
    t.players.forEach((_, pid) => { scores[pid] = t.totalScores.get(pid) || 0; });
    const allHands = t.sortedPlayerIds().map((pid) => {
      const p = t.players.get(pid)!;
      return {
        id: pid, name: p.name, seatNum: p.seatNum, isWinner: pid === winnerId,
        hand: t.hands.get(pid) || [],
        showedCards: { fa: t.showedFa.get(pid) || [], gang: t.showedGang.get(pid) || [] }
      };
    });
    const payload = JSON.stringify({
      type: 'roundEnd',
      data: { winner: winnerId, winnerName, score, isDraw: !winnerId, totalScores: scores, allHands }
    });
    t.players.forEach((p) => this.sendWsText(p.client, payload));
  }

  private broadcastMessage(t: HarmonyGameTable, text: string): void {
    const payload = JSON.stringify({ type: 'message', text });
    t.players.forEach((p) => this.sendWsText(p.client, payload));
  }
}
