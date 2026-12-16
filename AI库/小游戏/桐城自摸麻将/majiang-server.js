// 桐城自摸麻将 - 局域网服务器
// 运行方式: node majiang-server.js

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const dgram = require('dgram');
const os = require('os');
const WebSocket = require('ws');

const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 8081;
const DISCOVERY_PORT = process.env.DISCOVERY_PORT ? parseInt(process.env.DISCOVERY_PORT, 10) : 41234;
const HOST_NAME = process.env.HOST_NAME || `${os.hostname()} (电脑主机)`;
const DEBUG = process.env.DEBUG === '1' || process.env.DEBUG === 'true';
const PROJECT_ROOT = path.resolve(__dirname);

function debugLog(...args) {
    if (DEBUG) console.log(...args);
}

// ==================== HTTP服务器 ====================
const server = http.createServer((req, res) => {
    let pathname;
    try {
        const parsedUrl = new URL(req.url || '/', 'http://localhost');
        pathname = decodeURIComponent(parsedUrl.pathname);
    } catch (e) {
        res.writeHead(400);
        res.end('Bad Request');
        return;
    }

    debugLog(`HTTP请求: ${pathname}`);

    if (pathname === '/' || pathname === '/index.html') {
        const htmlPath = path.join(PROJECT_ROOT, 'majiang-lan.html');
        fs.readFile(htmlPath, (err, data) => {
            if (err) {
                res.writeHead(404);
                res.end('游戏文件未找到');
                return;
            }
            const acceptEncoding = req.headers['accept-encoding'] || '';
            if (/\bgzip\b/i.test(acceptEncoding)) {
                zlib.gzip(data, (gzipErr, compressed) => {
                    if (gzipErr) {
                        res.writeHead(200, {
                            'Content-Type': 'text/html; charset=utf-8',
                            'Vary': 'Accept-Encoding',
                            'Cache-Control': 'no-store, no-cache, must-revalidate'
                        });
                        res.end(data);
                        return;
                    }
                    res.writeHead(200, {
                        'Content-Type': 'text/html; charset=utf-8',
                        'Content-Encoding': 'gzip',
                        'Vary': 'Accept-Encoding',
                        'Cache-Control': 'no-store, no-cache, must-revalidate'
                    });
                    res.end(compressed);
                });
            } else {
                res.writeHead(200, {
                    'Content-Type': 'text/html; charset=utf-8',
                    'Vary': 'Accept-Encoding',
                    'Cache-Control': 'no-store, no-cache, must-revalidate'
                });
                res.end(data);
            }
        });
    } else if (pathname === '/api/host-info') {
        const localIP = getLocalIP();
        const tableList = Array.from(tables.values()).map(t => t.getTableInfo());
        const humanCount = Array.from(tables.values()).reduce((sum, t) => {
            return sum + Array.from(t.players.values()).filter(p => !p.isAI && p.ws && p.ws.readyState === WebSocket.OPEN).length;
        }, 0);
        res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'Access-Control-Allow-Origin': '*'
        });
        res.end(JSON.stringify({
            app: 'tongcheng-majiang',
            protocolVersion: 2,
            hostName: HOST_NAME,
            platform: 'pc',
            ip: localIP,
            port: PORT,
            playerCount: humanCount,
            tableCount: tableList.length,
            tables: tableList
        }));
    } else if (pathname === '/favicon.ico') {
        res.writeHead(204);
        res.end();
    } else if (/\.(jpg|jpeg|png|gif)$/i.test(pathname)) {
        // 处理图片文件（严格校验路径仍在项目目录内）
        const normalizedRel = pathname.replace(/\\/g, '/').replace(/^\/+/, '');
        const imagePath = path.resolve(PROJECT_ROOT, normalizedRel);
        if (imagePath !== PROJECT_ROOT && !imagePath.startsWith(PROJECT_ROOT + path.sep)) {
            res.writeHead(403);
            res.end('Forbidden');
            return;
        }
        fs.stat(imagePath, (statErr, stats) => {
            if (statErr || !stats.isFile()) {
                debugLog(`图片未找到: ${imagePath}`);
                res.writeHead(404);
                res.end('图片未找到');
                return;
            }
            const etag = `"${Math.floor(stats.mtimeMs)}-${stats.size}"`;
            const ifNoneMatch = req.headers['if-none-match'];
            if (ifNoneMatch) {
                const tags = ifNoneMatch.split(',').map(t => t.trim());
                if (tags.includes(etag) || tags.includes(`W/${etag}`) || tags.includes('*')) {
                    res.writeHead(304, {
                        'ETag': etag,
                        'Cache-Control': 'public, max-age=86400'
                    });
                    res.end();
                    return;
                }
            }
            fs.readFile(imagePath, (err, data) => {
                if (err) {
                    debugLog(`图片未找到: ${imagePath}`);
                    res.writeHead(404);
                    res.end('图片未找到');
                    return;
                }
                const ext = path.extname(imagePath).toLowerCase();
                const contentTypes = {
                    '.jpg': 'image/jpeg',
                    '.jpeg': 'image/jpeg',
                    '.png': 'image/png',
                    '.gif': 'image/gif'
                };
                res.writeHead(200, {
                    'Content-Type': contentTypes[ext] || 'application/octet-stream',
                    'ETag': etag,
                    'Cache-Control': 'public, max-age=86400'
                });
                res.end(data);
            });
        });
    } else {
        res.writeHead(404);
        res.end('Not Found');
    }
});

// ==================== WebSocket服务器 ====================
const wss = new WebSocket.Server({ server, maxPayload: 64 * 1024 });

// 游戏房间管理
const tables = new Map();
const playerToTable = new Map();
let tableCounter = 0;

// ==================== 牌面常量 ====================
const SUITS = ['筒', '条', '万'];
const RANKS = [1, 2, 3, 4, 5, 6, 7, 8, 9];
const WINDS = ['东', '南', '西', '北'];
const ARROWS = ['中', '发', '白'];

// 创建一副麻将牌
function createDeck() {
    const deck = [];

    // 筒条万 (每种4张)
    for (const suit of SUITS) {
        for (const rank of RANKS) {
            for (let i = 0; i < 4; i++) {
                deck.push({
                    suit,
                    rank,
                    type: 'number',
                    id: `${suit}${rank}_${i}`
                });
            }
        }
    }

    // 风牌 (每种4张)
    for (const wind of WINDS) {
        for (let i = 0; i < 4; i++) {
            deck.push({
                suit: '风',
                rank: wind,
                type: 'wind',
                id: `风${wind}_${i}`
            });
        }
    }

    // 箭牌 (每种4张)
    for (const arrow of ARROWS) {
        for (let i = 0; i < 4; i++) {
            deck.push({
                suit: '箭',
                rank: arrow,
                type: 'arrow',
                id: `箭${arrow}_${i}`
            });
        }
    }

    return deck; // 136张
}

// 洗牌
function shuffle(deck) {
    const shuffled = [...deck];
    for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    return shuffled;
}

// 牌的显示名称
function cardName(card) {
    if (card.type === 'number') {
        return `${card.rank}${card.suit}`;
    } else {
        return card.rank;
    }
}

// ==================== 牌桌类 ====================
class GameTable {
    constructor(id, tableNumber) {
        this.id = id;
        this.tableNumber = tableNumber;
        this.players = new Map(); // playerId -> player info
        this.spectators = new Map();
        this.maxPlayers = 4;
        this.hostId = null; // 房主 playerId（首位入座真人，离席自动顺延）
        this.gameTimer = null; // 游戏计时器
        this.destroyed = false;
        this.timers = new Set(); // 追踪所有延时定时器，销毁时统一清理
        this.aiCheckTimer = null;
        this.disconnectCleanupTimer = null;

        // 周期（头）相关属性
        this.cycleStartTime = null; // 周期开始时间
        this.cycleDuration = 60 * 60 * 1000; // 1小时（毫秒）

        // 游戏流程相关属性
        this.currentRound = 0; // 当前局数
        this.lastWinner = null; // 上一局赢家 playerId
        this.roundReadyPlayers = new Set(); // 每局结束后已准备的玩家
        this.totalScores = {}; // 累积得分 playerId -> totalScore

        // 骰子状态
        this.diceState = {
            firstRoll: null, // 第一次骰子结果 { playerId, values: [d1, d2] }
            secondRoll: null, // 第二次骰子结果 { playerId, values: [d1, d2] }
            currentRoller: null, // 当前应该掷骰子的人
            rollPhase: 0 // 0=未开始, 1=等待第一次, 2=等待第二次, 3=完成
        };

        this.gameState = {
            started: false,
            currentPlayer: 0, // 0-3, 当前出牌玩家索引
            dealer: 0, // 庄家索引
            dealerSeat: 1, // 庄家座位号（1-4）
            deck: [], // 牌堆
            hands: {}, // playerId -> cards[]
            wildCard: null, // 万能牌
            discardedPile: [], // 打出的牌（全局，用于记录）
            discardedCards: {}, // 各玩家打出的牌 { playerId: [cards] }
            showedCards: {}, // playerId -> { fa: [], gang: [] }
            faUsed: {}, // playerId -> 玩家是否已换过发
            lastDrawn: null, // 最后摸的牌
            gameStartTime: null, // 游戏开始时间
            totalGameTime: 0, // 游戏总时长（秒）
            roundPhase: 'waiting' // waiting=等待准备, dice=掷骰子阶段, playing=游戏中, ended=本局结束
        };
    }

    // 调度可清理的定时器
    scheduleTimeout(fn, delay) {
        if (this.destroyed) return null;
        const t = setTimeout(() => {
            this.timers.delete(t);
            if (!this.destroyed) fn();
        }, delay);
        this.timers.add(t);
        return t;
    }

    // 销毁牌桌并清理所有定时器，防止内存泄漏
    destroy() {
        this.destroyed = true;
        if (this.gameTimer) {
            clearInterval(this.gameTimer);
            this.gameTimer = null;
        }
        if (this.aiCheckTimer) {
            clearTimeout(this.aiCheckTimer);
            this.aiCheckTimer = null;
        }
        if (this.disconnectCleanupTimer) {
            clearTimeout(this.disconnectCleanupTimer);
            this.disconnectCleanupTimer = null;
        }
        for (const t of this.timers) {
            clearTimeout(t);
        }
        this.timers.clear();
    }

    // 获取按座位排序的玩家ID数组
    getSortedPlayerIds() {
        return Array.from(this.players.entries())
            .sort((a, b) => a[1].seatNum - b[1].seatNum)
            .map(([id]) => id);
    }

    // 添加玩家
    addPlayer(ws, playerId, playerName, seatNum = null, reconnectToken = null) {
        if (this.players.size >= this.maxPlayers) return false;
        if (this.gameState.started) return false;

        let actualSeat;
        if (seatNum !== null && seatNum !== undefined) {
            if (!Number.isInteger(seatNum) || seatNum < 1 || seatNum > 4) return false;
            const occupied = Array.from(this.players.values()).some(p => p.seatNum === seatNum);
            if (occupied) return false;
            actualSeat = seatNum;
        } else {
            const occupiedSeats = new Set(Array.from(this.players.values()).map(p => p.seatNum));
            for (let i = 1; i <= 4; i++) {
                if (!occupiedSeats.has(i)) {
                    actualSeat = i;
                    break;
                }
            }
        }

        this.players.set(playerId, {
            ws,
            id: playerId,
            name: playerName,
            seatNum: actualSeat,
            ready: false,
            isAI: false,
            reconnectToken: reconnectToken || crypto.randomBytes(16).toString('hex')
        });

        // 首位入座真人自动成为房主
        if (!this.hostId || !this.players.has(this.hostId)) {
            this.hostId = playerId;
        }

        return true;
    }

    // 移除玩家（若房主离开则自动将房主顺延给下一位真人）
    removePlayer(playerId) {
        this.players.delete(playerId);
        if (this.hostId === playerId) {
            const nextHuman = Array.from(this.players.values()).find(p => !p.isAI);
            this.hostId = nextHuman ? nextHuman.id : null;
        }
        return this.players.size === 0;
    }

    // 房主移除最后添加的一个AI
    removeOneAI() {
        if (this.gameState.started) return false;
        const aiList = Array.from(this.players.values()).filter(p => p.isAI);
        if (aiList.length === 0) return false;
        const lastAi = aiList[aiList.length - 1];
        this.players.delete(lastAi.id);
        this.roundReadyPlayers.delete(lastAi.id);
        return true;
    }

    // 检查是否所有玩家都已断开连接
    isAllPlayersDisconnected() {
        if (this.players.size === 0) return true;
        // 只检查真人玩家，AI玩家始终视为在线
        const humans = Array.from(this.players.values()).filter(p => !p.isAI);
        if (humans.length === 0) return false; // 全AI桌不会断线
        for (const player of humans) {
            if (player.ws && player.ws.readyState === WebSocket.OPEN) {
                return false;
            }
        }
        return true;
    }

    // 设置准备状态
    setPlayerReady(playerId, ready) {
        if (this.gameState.roundPhase !== 'waiting' && this.gameState.roundPhase !== 'ended') {
            return;
        }
        const player = this.players.get(playerId);
        if (player) {
            player.ready = !!ready;

            // 局间准备：同步更新 roundReadyPlayers
            if (this.gameState.roundPhase === 'ended' && player.ready) {
                this.roundReadyPlayers.add(playerId);
            } else if (this.gameState.roundPhase === 'ended' && !player.ready) {
                this.roundReadyPlayers.delete(playerId);
            }

            this.broadcastPlayerList();
            this.checkStartGame();
        }
    }

    // 检查是否可以开始游戏（不再自动补AI，由房主手动添加AI或等待4名真人）
    checkStartGame() {
        const humans = Array.from(this.players.values()).filter(p => !p.isAI);
        const humanCount = humans.length;
        const allReady = this.players.size === 4 && Array.from(this.players.values()).every(p => p.ready);

        debugLog(`checkStartGame: allReady=${allReady}, players=${this.players.size}, humans=${humanCount}, roundPhase=${this.gameState.roundPhase}`);

        if (this.gameState.roundPhase === 'waiting' || !this.gameState.started) {
            // 新游戏或新一周期的开始
            // 需要4个玩家（至少1个真人），且所有人都准备好
            if (allReady && this.players.size >= 4 && humanCount >= 1) {
                // 检查是否是新周期（跨小时时才换座，第一局不换）
                if (this.cycleStartTime && (Date.now() - this.cycleStartTime >= this.cycleDuration)) {
                    this.cycleStartTime = Date.now();
                    this.currentRound = 0;
                    this.randomizeSeats(); // 跨小时时随机换座
                    console.log(`牌桌${this.tableNumber} 开始新周期，座位已随机更换`);
                } else if (!this.cycleStartTime) {
                    // 第一个周期开始，不换座
                    this.cycleStartTime = Date.now();
                    this.currentRound = 0;
                    console.log(`牌桌${this.tableNumber} 第一个周期开始，保持原座位`);
                }
                console.log(`牌桌${this.tableNumber} 所有人已准备，开始掷骰子阶段`);
                this.startDicePhase();
                // 游戏开始后自动补充新空桌并广播牌桌列表
                ensureEmptyTable();
                broadcastTableList();
            }
        } else if (this.gameState.roundPhase === 'ended') {
            // 局间准备，检查所有人是否都准备了
            const allRoundReady = this.roundReadyPlayers.size === this.players.size;
            if (allRoundReady) {
                // 检查1小时周期（头）是否到期，到期后开启新周期并随机换座
                if (this.cycleStartTime && (Date.now() - this.cycleStartTime >= this.cycleDuration)) {
                    this.cycleStartTime = Date.now();
                    this.currentRound = 0;
                    this.lastWinner = null;
                    this.randomizeSeats();
                    console.log(`牌桌${this.tableNumber} 周期已满1小时，开启新周期并随机换座`);
                }
                this.startDicePhase();
            }
        }
    }

    // 开始掷骰子阶段
    startDicePhase() {
        // 先初始化牌堆和庄家
        this.initDeckAndDealer();

        this.gameState.roundPhase = 'dice';
        this.diceState = {
            firstRoll: null,
            secondRoll: null,
            currentRoller: null,
            rollPhase: 1
        };

        // 确定第一次掷骰子的人
        const firstRollerId = this.getFirstRoller();
        const firstRoller = this.players.get(firstRollerId);
        this.diceState.currentRoller = firstRollerId;

        this.broadcastMessage(`🎲 第${this.currentRound + 1}局开始！请 ${firstRoller.name} 掷骰子`);

        // 通知所有人骰子状态
        this.broadcastDiceState();

        // 检查是否轮到AI掷骰子
        setTimeout(() => this.checkAITurn(), 500);
    }

    // 获取第一次掷骰子的人
    getFirstRoller() {
        const playerIds = this.getSortedPlayerIds();
        // 座位映射：1=东(庄家), 2=南, 3=西, 4=北

        if (this.currentRound === 0) {
            // 周期第一局：东边玩家（座位1）掷骰子
            const dongPlayer = Array.from(this.players.values()).find(p => p.seatNum === 1);
            if (dongPlayer) {
                this.gameState.dealerSeat = 1;
                this.gameState.dealer = playerIds.indexOf(dongPlayer.id);
                console.log(`周期第一局：东边玩家 ${dongPlayer.name} 掷骰子`);
                return dongPlayer.id;
            }
        }

        // 后续局：庄家掷骰子
        if (this.lastWinner) {
            // 上局赢家成为庄家
            const winner = this.players.get(this.lastWinner);
            if (winner) {
                this.gameState.dealerSeat = winner.seatNum;
                this.gameState.dealer = playerIds.indexOf(this.lastWinner);
                console.log(`后续局：庄家 ${winner.name} 掷骰子`);
                return this.lastWinner;
            }
        }

        // 如果上局没人胡牌（流局），庄家继续
        if (this.gameState.dealerSeat) {
            const dealerPlayer = Array.from(this.players.values()).find(p => p.seatNum === this.gameState.dealerSeat);
            if (dealerPlayer) {
                console.log(`流局后：庄家 ${dealerPlayer.name} 继续掷骰子`);
                return dealerPlayer.id;
            }
        }

        // 默认返回东边玩家（座位1）
        const dongPlayer = Array.from(this.players.values()).find(p => p.seatNum === 1);
        return dongPlayer ? dongPlayer.id : playerIds[0];
    }

    // 获取第二次掷骰子的人（根据第一次骰子点数和，逆时针数）
    getSecondRoller(firstSum) {
        const playerIds = this.getSortedPlayerIds();
        const firstRollerIndex = playerIds.indexOf(this.diceState.firstRoll.playerId);

        // playerIds 是 [座位1, 座位2, 座位3, 座位4]（逆时针：东→南→西→北）
        // 逆时针顺序：东(0)→南(1)→西(2)→北(3)→东(0)
        // 数firstSum步，从1开始数（所以-1）
        const secondRollerIndex = (firstRollerIndex + firstSum - 1) % 4;
        return playerIds[secondRollerIndex];
    }

    // 掷骰子（服务器生成随机值，忽略客户端传来的值）
    rollDice(playerId) {
        console.log(`rollDice 被调用: playerId=${playerId}, currentRoller=${this.diceState.currentRoller}, rollPhase=${this.diceState.rollPhase}`);

        if (this.diceState.currentRoller !== playerId) {
            console.log(`不是你的回合掷骰子: currentRoller=${this.diceState.currentRoller}, playerId=${playerId}`);
            return { success: false, message: '不是你的回合掷骰子' };
        }

        const player = this.players.get(playerId);
        if (!player) {
            console.log(`找不到玩家: ${playerId}`);
            return { success: false, message: '玩家不存在' };
        }

        // 服务器端生成随机骰子值（防作弊）
        const values = [Math.floor(Math.random() * 6) + 1, Math.floor(Math.random() * 6) + 1];

        if (this.diceState.rollPhase === 1) {
            // 第一次掷骰子
            console.log(`第一次掷骰子: ${player.name}`);
            this.diceState.firstRoll = { playerId, playerName: player.name, values };
            this.diceState.rollPhase = 2;

            // 根据第一次骰子点数和，确定第二次掷骰子的人
            const firstSum = values[0] + values[1];
            console.log(`计算第二次掷骰者: firstSum=${firstSum}`);
            const secondRollerId = this.getSecondRoller(firstSum);
            console.log(`第二次掷骰者ID: ${secondRollerId}`);

            if (!secondRollerId) {
                console.error(`无法确定第二次掷骰者!`);
                return { success: false, message: '无法确定第二次掷骰者' };
            }

            this.diceState.currentRoller = secondRollerId;
            const secondRoller = this.players.get(secondRollerId);

            if (!secondRoller) {
                console.error(`找不到第二次掷骰者: ${secondRollerId}`);
                return { success: false, message: '找不到第二次掷骰者' };
            }

            this.broadcastMessage(`🎲 ${player.name} 掷出 ${values[0]}+${values[1]}=${firstSum} 点`);
            this.broadcastMessage(`🎲 从${player.name}逆时针数${firstSum}步，请 ${secondRoller.name} 掷第二次骰子`);

            this.broadcastDiceState();

            // 检查是否轮到AI掷第二次骰子
            this.scheduleTimeout(() => this.checkAITurn(), 500);

            return { success: true, phase: 1, values };

        } else if (this.diceState.rollPhase === 2) {
            // 第二次掷骰子
            this.diceState.secondRoll = { playerId, playerName: player.name, values };
            this.diceState.rollPhase = 3;

            this.broadcastMessage(`🎲 ${player.name} 掷出 ${values[0]}+${values[1]}=${values[0]+values[1]} 点`);

            // 确定抓牌位置和癞子
            this.determineWildCard();

            // 开始发牌
            this.scheduleTimeout(() => {
                this.startDealCards();
            }, 1000);

            this.broadcastDiceState();

            return { success: true, phase: 2, values };
        }

        return { success: false, message: '骰子阶段错误' };
    }

    // 根据亮牌确定癞子（下一张牌）
    getWildCardFromShown(shownCard) {
        // 普通牌（筒条万）：1-9循环
        if (shownCard.type === 'number') {
            const nextRank = shownCard.rank >= 9 ? 1 : shownCard.rank + 1;
            return {
                suit: shownCard.suit,
                rank: nextRank,
                type: 'number'
            };
        }
        // 风牌：东南西北循环
        if (shownCard.type === 'wind') {
            const windOrder = ['东', '南', '西', '北'];
            const currentIndex = windOrder.indexOf(shownCard.rank);
            const nextIndex = (currentIndex + 1) % 4;
            return {
                suit: '风',
                rank: windOrder[nextIndex],
                type: 'wind'
            };
        }
        // 箭牌：中发白循环
        if (shownCard.type === 'arrow') {
            const arrowOrder = ['中', '发', '白'];
            const currentIndex = arrowOrder.indexOf(shownCard.rank);
            const nextIndex = (currentIndex + 1) % 3;
            return {
                suit: '箭',
                rank: arrowOrder[nextIndex],
                type: 'arrow'
            };
        }
        return null;
    }

    // 确定万能牌（癞子）和抓牌位置 - 根据骰子结果
    determineWildCard() {
        const firstSum = this.diceState.firstRoll.values[0] + this.diceState.firstRoll.values[1];
        const secondSum = this.diceState.secondRoll.values[0] + this.diceState.secondRoll.values[1];
        const total = firstSum + secondSum;

        console.log(`第1次骰子: ${firstSum}, 第2次骰子: ${secondSum}, 总计: ${total}`);

        // 座位映射：1=东, 2=南, 3=西, 4=北
        const seatToDirection = { 1: '东', 2: '南', 3: '西', 4: '北' };
        // 逆时针沿牌桌方向：东(1) → 南(2) → 西(3) → 北(4) → 东
        const directionOrder = [1, 2, 3, 4];

        // 第1次掷骰者的座位
        const firstRollerSeat = this.players.get(this.diceState.firstRoll.playerId)?.seatNum || 1;

        // 第1次骰子点数决定第2次掷骰者：从庄家开始，按东南西北循环数 firstSum 个玩家
        const firstRollerIdx = directionOrder.indexOf(firstRollerSeat);
        const secondRollerIdx = (firstRollerIdx + firstSum - 1) % 4;
        const secondRollerSeat = directionOrder[secondRollerIdx];

        console.log(`第1次掷骰者: ${seatToDirection[firstRollerSeat]}(座位${firstRollerSeat}), 东南西北数${firstSum}个后是: ${seatToDirection[secondRollerSeat]}(座位${secondRollerSeat})`);

        // ========== 正确规则 ==========
        // 1. 抓牌起点：从第2次掷骰者开始，逆时针数 total 墩
        // 2. 亮牌位置：在抓牌起始点的上一家牌墙上，从序号1开始数 firstSum

        // 从第2次掷骰者开始，逆时针数 total 墩，找到"数到的位置"
        // 抓牌从"数到位置的下一墩"开始
        let remainingPiles = total;
        let currentDirIdx = directionOrder.indexOf(secondRollerSeat);
        let stopPile = 0; // 数到的墩号

        while (remainingPiles > 0) {
            if (remainingPiles > 17) {
                remainingPiles -= 17;
                currentDirIdx = (currentDirIdx + 1) % 4;
            } else {
                stopPile = remainingPiles;
                remainingPiles = 0;
            }
        }

        const stopDirection = directionOrder[currentDirIdx];
        console.log(`数${total}墩后，停在: ${seatToDirection[stopDirection]}方第${stopPile}墩`);

        // 抓牌从数到位置的下一墩开始
        // 如果停在X墩（X<17），抓牌从同一方位的(X+1)墩开始
        // 如果停在17墩，抓牌从下一个方位的第1墩开始
        let drawDirection, drawPile;
        if (stopPile === 17) {
            // 停在最后一墩，下一墩是下一个方位的第1墩
            const nextDirIdx = (currentDirIdx + 1) % 4;
            drawDirection = directionOrder[nextDirIdx];
            drawPile = 1;
        } else {
            drawDirection = stopDirection;
            drawPile = stopPile + 1;
        }

        console.log(`抓牌起始: ${seatToDirection[drawDirection]}方第${drawPile}墩`);

        // 亮牌在抓牌方位的上一个方位（按逆时针顺序倒退：东←北←西←南←东）
        // directionOrder = [东, 南, 西, 北] = [座位1, 座位2, 座位3, 座位4]
        // 东(0)→北(3), 南(1)→东(0), 西(2)→南(1), 北(3)→西(2)
        // 所以用 -1 (即 +3 mod 4)
        const drawDirIdx = directionOrder.indexOf(drawDirection);
        const shownDirIdx = (drawDirIdx + 3) % 4;
        const shownDirection = directionOrder[shownDirIdx];
        const shownPile = 18 - firstSum; // 从序号17往1数firstSum下，即 17-firstSum+1

        console.log(`亮牌位置: ${seatToDirection[shownDirection]}方第${shownPile}墩（从17往1数${firstSum}下）`);

        // 计算牌堆中的实际索引
        // 牌墙按 [东17墩][南17墩][西17墩][北17墩] 排列（逆时针沿牌桌）
        const directionToOffset = { 1: 0, 2: 17, 3: 34, 4: 51 };
        // 序号转索引：序号1对应索引0，序号17对应索引16
        let shownPileIndex = directionToOffset[shownDirection] + (shownPile - 1);

        // 每墩2张牌，取上面那张（索引*2）
        const shownCardIndex = shownPileIndex * 2;

        // 获取亮牌（不移除，只记录位置）
        let shownCard = null;
        if (shownCardIndex >= 0 && shownCardIndex < this.gameState.deck.length) {
            shownCard = this.gameState.deck[shownCardIndex];
            console.log(`亮牌索引: ${shownCardIndex}, 亮牌: ${cardName(shownCard)}`);

            // 记录亮牌信息（暂不从牌堆移除，等发牌时跳过）
            this.gameState.shownCard = shownCard;
            this.gameState.shownCardIndex = shownCardIndex; // 记录原始索引
            this.gameState.shownCardSkipped = false; // 是否已被跳过
            console.log(`亮牌已记录，牌堆保持${this.gameState.deck.length}张`);

            // 根据亮牌确定癞子
            const wildCardInfo = this.getWildCardFromShown(shownCard);
            if (wildCardInfo) {
                this.gameState.wildCard = wildCardInfo;
                console.log(`癞子: ${cardName(this.gameState.wildCard)} (根据亮牌${cardName(shownCard)}确定)`);
            }
        } else {
            // 备用：随机选择
            const wildIndex = total % this.gameState.deck.length;
            this.gameState.wildCard = this.gameState.deck[wildIndex];
            console.log(`亮牌索引超出范围，使用备用计算: ${cardName(this.gameState.wildCard)}`);
        }

        // 保存抓牌信息用于发牌
        this.gameState.drawInfo = {
            startDirection: secondRollerSeat, // 从第2次掷骰者开始
            drawDirection,
            drawPile,
            totalPiles: total,
            shownCard,
            shownDirection,
            shownPile,
            shownCardIndex // 保存亮牌原始索引
        };
    }

    // 广播骰子状态
    broadcastDiceState() {
        const message = JSON.stringify({
            type: 'diceState',
            data: {
                firstRoll: this.diceState.firstRoll,
                secondRoll: this.diceState.secondRoll,
                currentRoller: this.diceState.currentRoller,
                rollPhase: this.diceState.rollPhase,
                roundPhase: this.gameState.roundPhase,
                shownCard: this.gameState.shownCard || null,
                wildCard: this.gameState.wildCard || null,
                drawInfo: this.gameState.drawInfo || null
            }
        });

        console.log(`广播骰子状态: rollPhase=${this.diceState.rollPhase}, currentRoller=${this.diceState.currentRoller}`);

        for (const player of this.players.values()) {
            if (player.ws && player.ws.readyState === WebSocket.OPEN) {
                player.ws.send(message);
            }
        }
    }

    // 开始发牌（带动画）
    async startDealCards() {
        this.currentRound++;
        this.gameState.roundPhase = 'dealing'; // 发牌阶段
        this.roundReadyPlayers.clear();

        // 重置玩家准备状态（局间准备用）
        for (const player of this.players.values()) {
            player.ready = false;
        }

        // 通知客户端清空上一局界面
        this.broadcastDealStart();

        // 重置每局游戏状态
        this.gameState.discardedPile = [];
        this.gameState.discardedCards = {}; // 各玩家打出的牌
        this.gameState.showedCards = {};
        this.gameState.faUsed = {};
        this.gameState.lastDrawn = null;
        this.gameState.pendingGangDraw = false; // 杠后补牌标志
        this.gameState.reverseDrawnCount = 0; // 反向取牌计数

        // 初始化手牌
        const playerIds = this.getSortedPlayerIds();
        for (const pid of playerIds) {
            this.gameState.hands[pid] = [];
            this.gameState.showedCards[pid] = { fa: [], gang: [] };
            this.gameState.faUsed[pid] = false;
            this.gameState.discardedCards[pid] = []; // 初始化弃牌
        }

        // 根据 drawInfo 计算抓牌起始位置
        const drawInfo = this.gameState.drawInfo;
        let shownCardNewIndex = -1;

        if (drawInfo && drawInfo.drawDirection) {
            const seatToDirection = { 1: '东', 2: '南', 3: '西', 4: '北' };
            const directionToOffset = { 1: 0, 2: 17, 3: 34, 4: 51 };
            const pileOffset = drawInfo.drawPile - 1;
            let startIndex = (directionToOffset[drawInfo.drawDirection] + pileOffset) * 2;
            startIndex = Math.max(0, Math.min(startIndex, this.gameState.deck.length - 1));

            const originalShownIndex = this.gameState.shownCardIndex;
            if (originalShownIndex !== undefined && originalShownIndex >= 0) {
                if (originalShownIndex < startIndex) {
                    shownCardNewIndex = this.gameState.deck.length - startIndex + originalShownIndex;
                } else {
                    shownCardNewIndex = originalShownIndex - startIndex;
                }
                console.log(`亮牌原始索引: ${originalShownIndex}, 重排后索引: ${shownCardNewIndex}`);
            }

            if (startIndex > 0) {
                const before = this.gameState.deck.slice(0, startIndex);
                const after = this.gameState.deck.slice(startIndex);
                this.gameState.deck = [...after, ...before];
                console.log(`牌堆重排，剩余${this.gameState.deck.length}张`);
            }

            // 预计算 shift 取牌顺序对应的牌墙位置
            // 重排后 deck = [...after, ...before]，shift 顺序（正向取牌）：
            // 1) after 正序：原始索引 startIndex, startIndex+1, ..., totalCards-1
            // 2) before 正序：原始索引 0, 1, ..., startIndex-1
            const totalCards = this.gameState.deck.length; // 136
            const shiftOrder = [];
            // after 正序
            for (let i = startIndex; i < totalCards; i++) {
                const dir = Math.floor(i / 34) + 1;       // 方位 1-4
                const pile = Math.floor((i % 34) / 2) + 1; // 墩号 1-17
                shiftOrder.push({ dir, pile });
            }
            // before 正序
            for (let i = 0; i < startIndex; i++) {
                const dir = Math.floor(i / 34) + 1;
                const pile = Math.floor((i % 34) / 2) + 1;
                shiftOrder.push({ dir, pile });
            }
            this.gameState.wallDrawOrder = shiftOrder;
            console.log(`牌墙取牌顺序(正向): ${shiftOrder.length}条, startFrom=${startIndex}`);
        } else {
            // 未重排时，shift 顺序就是原始正序：索引 0, 1, 2, ..., 135
            const shiftOrder = [];
            for (let i = 0; i < this.gameState.deck.length; i++) {
                const dir = Math.floor(i / 34) + 1;
                const pile = Math.floor((i % 34) / 2) + 1;
                shiftOrder.push({ dir, pile });
            }
            this.gameState.wallDrawOrder = shiftOrder;
        }

        this.gameState.shownCardIndex = shownCardNewIndex;
        this.gameState.wallState = { 1: { start: 1, count: 17 }, 2: { start: 1, count: 17 }, 3: { start: 1, count: 17 }, 4: { start: 1, count: 17 } };

        // 从头家（庄家）开始逆时针发牌（playerIds 已按座位号 1→2→3→4 逆时针排序）
        const dIdx = this.gameState.dealer >= 0 && this.gameState.dealer < playerIds.length
            ? this.gameState.dealer : 0;
        const dealOrder = [...playerIds.slice(dIdx), ...playerIds.slice(0, dIdx)];

        // 辅助函数：发牌时跳过亮牌（使用 shift 从头部取牌，正向抓牌）
        const drawCardSkipShown = () => {
            // 亮牌在牌堆头部（索引0），需要跳过
            if (this.gameState.shownCardIndex >= 0 &&
                this.gameState.shownCardIndex === 0 &&
                !this.gameState.shownCardSkipped) {
                console.log(`发牌跳过亮牌: ${cardName(this.gameState.shownCard)}`);
                this.gameState.shownCardSkipped = true;
                this.gameState.deck.shift(); // 移除亮牌
                this.gameState.shownCardIndex = -1;
            }
            const card = this.gameState.deck.shift();
            if (!this.gameState.shownCardSkipped && this.gameState.shownCardIndex >= 0) {
                this.gameState.shownCardIndex--;
            }
            return card;
        };

        // 广播发牌进度的函数
        const broadcastDealProgress = (step, total) => {
            const message = JSON.stringify({
                type: 'dealProgress',
                data: {
                    step,
                    total,
                    hands: Object.fromEntries(
                        Object.entries(this.gameState.hands).map(([pid, cards]) => [pid, cards.length])
                    ),
                    wallState: this.gameState.wallState,
                    deckCount: this.gameState.deck.length
                }
            });
            for (const player of this.players.values()) {
                if (player.ws && player.ws.readyState === WebSocket.OPEN) {
                    player.ws.send(message);
                }
            }
        };

        // 发牌动画：每人4张×3轮
        let dealStep = 0;
        const totalSteps = 3 * 4 + 4 + 1; // 3轮×4人 + 每人1张 + 庄家1张

        for (let round = 0; round < 3; round++) {
            for (const pid of dealOrder) {
                if (this.destroyed) return;
                for (let i = 0; i < 4; i++) {
                    const card = drawCardSkipShown();
                    if (card) this.gameState.hands[pid].push(card);
                }
                dealStep++;
                this.updateWallState(); // 使用统一的牌墙更新逻辑
                broadcastDealProgress(dealStep, totalSteps);
                await new Promise(r => this.scheduleTimeout(r, 150)); // 延迟150ms
            }
        }

        // 每人1张
        for (const pid of dealOrder) {
            if (this.destroyed) return;
            const card = drawCardSkipShown();
            if (card) this.gameState.hands[pid].push(card);
            dealStep++;
            this.updateWallState(); // 使用统一的牌墙更新逻辑
            broadcastDealProgress(dealStep, totalSteps);
            await new Promise(r => this.scheduleTimeout(r, 100));
        }

        if (this.destroyed) return;

        // 庄家多拿1张
        const dealerPid = playerIds[this.gameState.dealer];
        const extraCard = drawCardSkipShown();
        if (extraCard) this.gameState.hands[dealerPid].push(extraCard);
        dealStep++;
        this.updateWallState(); // 使用统一的牌墙更新逻辑
        broadcastDealProgress(dealStep, totalSteps);

        console.log(`发牌完成，牌堆剩余: ${this.gameState.deck.length}张`);

        // 进入游戏阶段
        this.gameState.roundPhase = 'playing';
        this.gameState.currentPlayer = this.gameState.dealer;

        // 排序手牌
        for (const pid of playerIds) {
            this.sortHand(pid);
        }

        console.log(`牌桌${this.tableNumber} 第${this.currentRound}局开始，万能牌: ${cardName(this.gameState.wildCard)}`);

        // 发送最终游戏状态
        this.broadcastGameState();
        this.checkAITurn();
    }

    // 随机换座位（周期开始时调用）
    randomizeSeats() {
        const playerList = Array.from(this.players.values());
        const seats = [1, 2, 3, 4];

        // 洗牌座位
        for (let i = seats.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [seats[i], seats[j]] = [seats[j], seats[i]];
        }

        // 分配新座位
        const seatToName = { 1: '小东', 2: '小南', 3: '小西', 4: '小北' };
        playerList.forEach((player, index) => {
            player.seatNum = seats[index];
            // 更新AI名称以匹配新座位方位
            if (player.isAI) {
                player.name = seatToName[seats[index]] || player.name;
            }
        });

        console.log(`牌桌${this.tableNumber} 座位已随机更换`);
        this.broadcastPlayerList();
    }

    // 初始化牌局（洗牌、确定庄家等）
    initDeckAndDealer() {
        this.gameState.started = true;
        this.gameState.gameStartTime = Date.now();
        this.gameState.totalGameTime = 0;

        // 启动游戏计时器（每秒更新）
        if (this.gameTimer) clearInterval(this.gameTimer);
        this.gameTimer = setInterval(() => {
            if (this.gameState.started) {
                this.gameState.totalGameTime = Math.floor((Date.now() - this.gameState.gameStartTime) / 1000);
            }
        }, 1000);

        // 洗牌
        this.gameState.deck = shuffle(createDeck());

        // 确定庄家
        const playerIds = this.getSortedPlayerIds();

        if (this.currentRound === 0) {
            // 周期第一局：座东的玩家坐庄
            const dongPlayer = Array.from(this.players.values()).find(p => p.seatNum === 1);
            if (dongPlayer) {
                this.gameState.dealerSeat = 1; // 东（1号位）是庄家
                this.gameState.dealer = playerIds.indexOf(dongPlayer.id);
            } else {
                this.gameState.dealerSeat = 1;
                this.gameState.dealer = 0;
            }
        } else {
            // 后续局：上一局胡牌者坐庄（已在胡牌时设置）
            // 如果 lastWinner 存在，使用它；否则保持庄家不变
            if (this.lastWinner) {
                const winnerIndex = playerIds.indexOf(this.lastWinner);
                if (winnerIndex >= 0) {
                    this.gameState.dealer = winnerIndex;
                    const winner = this.players.get(this.lastWinner);
                    if (winner) this.gameState.dealerSeat = winner.seatNum;
                }
            }
        }

        console.log(`牌桌${this.tableNumber} 第${this.currentRound}局，庄家座位: ${this.gameState.dealerSeat}`);
    }

    // 检查并执行胡牌
    checkAndHu(playerId) {
        // 必须是当前出牌的玩家才能胡牌
        if (this.getCurrentPlayerId() !== playerId) return false;
        // 必须在游戏进行中
        if (this.gameState.roundPhase !== 'playing') return false;

        const hand = this.gameState.hands[playerId];
        const showedCards = this.gameState.showedCards[playerId] || { fa: [], gang: [] };
        const gangList = showedCards.gang || [];
        const requiredHandSize = 14 - gangList.length * 3;
        if (!hand || hand.length !== requiredHandSize) return false;

        // 使用胡牌判定引擎（暗杠作为锁定面子处理，不拆回手牌）
        if (!canHu(hand, this.gameState.wildCard, gangList)) return false;

        const player = this.players.get(playerId);
        const score = calculateScore(showedCards);

        console.log(`${player.name} 自摸胡牌！单倍: ${score}, 总得分: ${score * 3}`);

        // 更新累积得分：赢家获得 3×score，每个输家扣除 score
        const totalScore = score * 3; // 自摸胡牌，3个输家各扣score，赢家得3×score
        if (!this.totalScores[playerId]) this.totalScores[playerId] = 0;
        this.totalScores[playerId] += totalScore;
        for (const pid of this.players.keys()) {
            if (pid !== playerId) {
                if (!this.totalScores[pid]) this.totalScores[pid] = 0;
                this.totalScores[pid] -= score;
            }
        }

        // 广播胡牌结果
        this.broadcastRoundEnd(playerId, player.name, score * 3);
        this.endRound(playerId);
        this.broadcastGameState();

        return true;
    }

    // 广播一局结束结果
    broadcastRoundEnd(winnerId, winnerName, score) {
        // 收集累积分数
        const scores = {};
        for (const pid of this.players.keys()) {
            scores[pid] = this.totalScores[pid] || 0;
        }

        // 收集胡牌详细信息
        const roundDetail = {
            wildCard: this.gameState.wildCard || null
        };
        if (winnerId) {
            const showedCards = this.gameState.showedCards[winnerId] || { fa: [], gang: [] };
            const baseScore = 1 + (showedCards.fa || []).length + (showedCards.gang || []).length * 2;
            const winnerHand = this.gameState.hands[winnerId] || [];
            roundDetail.winnerHand = winnerHand;
            roundDetail.winnerHandGroups = groupHuCards(winnerHand, this.gameState.wildCard, showedCards.gang || []);
            roundDetail.winnerShowed = showedCards;
            roundDetail.baseScore = baseScore;
            roundDetail.totalScore = score;
        }

        // 收集所有玩家的手牌与展示牌（胡牌或流局时全员亮牌）
        const playerIds = this.getSortedPlayerIds();
        const allHands = playerIds.map((pid, idx) => {
            const p = this.players.get(pid);
            const rawHand = [...(this.gameState.hands[pid] || [])];
            const suitOrder = { '筒': 1, '条': 2, '万': 3, '风': 4, '箭': 5 };
            rawHand.sort((a, b) => {
                const aw = this.isWildCard(a) ? 0 : 1;
                const bw = this.isWildCard(b) ? 0 : 1;
                if (aw !== bw) return aw - bw;
                const sa = suitOrder[a.suit] || 9;
                const sb = suitOrder[b.suit] || 9;
                if (sa !== sb) return sa - sb;
                if (typeof a.rank === 'number' && typeof b.rank === 'number') return a.rank - b.rank;
                return String(a.rank).localeCompare(String(b.rank));
            });
            return {
                id: pid,
                name: p?.name || '',
                seatNum: p?.seatNum || (idx + 1),
                isWinner: pid === winnerId,
                hand: rawHand,
                showedCards: this.gameState.showedCards[pid] || { fa: [], gang: [] }
            };
        });

        // 收集所有玩家的弃牌（正面展示）
        const allDiscarded = {};
        for (const pid of this.players.keys()) {
            allDiscarded[pid] = {
                name: this.players.get(pid)?.name || '',
                cards: this.gameState.discardedCards[pid] || []
            };
        }

        const message = JSON.stringify({
            type: 'roundEnd',
            data: {
                winner: winnerId,
                winnerName: winnerName || '无人',
                score: score || 0,
                isDraw: !winnerId,
                totalScores: scores,
                roundDetail,
                allHands,
                allDiscarded
            }
        });

        for (const player of this.players.values()) {
            if (player.ws && player.ws.readyState === WebSocket.OPEN) {
                player.ws.send(message);
            }
        }
    }

    // 检查当前玩家是否可以胡牌（用于AI和UI提示）
    checkPlayerCanHu(playerId) {
        const hand = this.gameState.hands[playerId];
        const showedCards = this.gameState.showedCards[playerId] || { fa: [], gang: [] };
        const gangList = showedCards.gang || [];
        // 每个杠减少3张手牌需求：1个杠时手牌11张即可（暗杠本身算1组锁定面子）
        const requiredHandSize = 14 - gangList.length * 3;
        if (!hand || hand.length !== requiredHandSize) return false;
        return canHu(hand, this.gameState.wildCard, gangList);
    }

    // 一局结束
    endRound(winnerId) {
        this.gameState.roundPhase = 'ended';
        this.lastWinner = winnerId;
        this.roundReadyPlayers.clear();

        // 重置所有玩家的准备状态
        for (const player of this.players.values()) {
            player.ready = false;
        }

        if (winnerId) {
            const winner = this.players.get(winnerId);
            this.broadcastMessage(`🎉 ${winner ? winner.name : '未知'} 自摸胡牌！第${this.currentRound}局结束`);
        } else {
            this.broadcastMessage(`第${this.currentRound}局流局！`);
        }
        this.broadcastPlayerList();

        // AI玩家自动准备
        for (const player of this.players.values()) {
            if (player.isAI) {
                // 延迟一点时间让消息先发送
                setTimeout(() => {
                    this.setRoundReady(player.id, true);
                }, 300);
            }
        }
    }

    // 局间准备
    setRoundReady(playerId, ready) {
        if (this.gameState.roundPhase !== 'ended') return;

        if (ready) {
            this.roundReadyPlayers.add(playerId);
        } else {
            this.roundReadyPlayers.delete(playerId);
        }

        // 更新玩家的准备状态显示
        const player = this.players.get(playerId);
        if (player) {
            player.ready = ready;
        }

        this.broadcastPlayerList();
        this.checkStartGame();
    }

    // 广播发牌开始消息
    broadcastDealStart() {
        const message = JSON.stringify({ type: 'dealStart' });
        for (const player of this.players.values()) {
            if (player.ws && player.ws.readyState === WebSocket.OPEN) {
                player.ws.send(message);
            }
        }
    }

    // 排序手牌
    sortHand(playerId) {
        const hand = this.gameState.hands[playerId];
        if (!hand) return;

        const suitOrder = { '筒': 0, '条': 1, '万': 2, '风': 3, '箭': 4 };
        const windOrder = { '东': 0, '南': 1, '西': 2, '北': 3 };
        const arrowOrder = { '中': 0, '发': 1, '白': 2 };

        hand.sort((a, b) => {
            // 万能牌放最前面
            if (this.isWildCard(a) && !this.isWildCard(b)) return -1;
            if (!this.isWildCard(a) && this.isWildCard(b)) return 1;

            const suitA = suitOrder[a.suit] ?? 5;
            const suitB = suitOrder[b.suit] ?? 5;
            if (suitA !== suitB) return suitA - suitB;

            if (a.type === 'number' && b.type === 'number') {
                return a.rank - b.rank;
            } else if (a.type === 'wind' && b.type === 'wind') {
                return (windOrder[a.rank] ?? 0) - (windOrder[b.rank] ?? 0);
            } else if (a.type === 'arrow' && b.type === 'arrow') {
                return (arrowOrder[a.rank] ?? 0) - (arrowOrder[b.rank] ?? 0);
            }
            return 0;
        });
    }

    // 判断是否是癞子牌本身
    isWildCardItself(card) {
        const wild = this.gameState.wildCard;
        if (!wild) return false;
        return card.suit === wild.suit && card.rank === wild.rank;
    }

    // 判断是否是特殊牌（癞子本身）
    // 仅用于：出牌禁止、手牌排序
    isWildCard(card) {
        const wild = this.gameState.wildCard;
        if (!wild) return false;

        // 癞子牌本身（含癞子是红中的情况）
        if (card.suit === wild.suit && card.rank === wild.rank) return true;

        return false;
    }

    // 判断红中是否可以暗杠（仅4张红中自成一刻时可杠）
    // 癞子是发：红中不能杠
    // 癞子是红中：红中是癞子，不能杠
    // 癞子是其他：4张红中可杠，但不能和其他牌面混杠
    canGangZhong(playerId) {
        const wild = this.gameState.wildCard;
        if (!wild) return false;

        const hand = this.gameState.hands[playerId];
        if (!hand) return false;

        // 癞子是红中或发时，红中不能杠（癞子是白板时红中可杠）
        if (wild.type === 'arrow' && (wild.rank === '中' || wild.rank === '发')) return false;

        // 癞子是其他牌：统计红中数量，4张可杠
        let zhongCount = 0;
        for (const card of hand) {
            if (card.type === 'arrow' && card.rank === '中') zhongCount++;
        }
        return zhongCount === 4;
    }

    // 摸牌（跳过亮牌，使用 shift 从头部取牌，正向抓牌）
    drawCard(playerId) {
        if (this.gameState.deck.length === 0) {
            this.updateWallState(); // 确保牌墙状态同步
            return null; // 流局
        }

        // 检查是否遇到亮牌（亮牌在牌堆头部，索引0）
        // 亮牌永久移除，不放回牌堆
        if (this.gameState.shownCardIndex >= 0 &&
            this.gameState.shownCardIndex === 0) {
            console.log(`摸牌跳过亮牌: ${cardName(this.gameState.shownCard)}，亮牌移至桌面中央`);
            this.gameState.shownCardSkipped = true;
            this.gameState.deck.shift(); // 永久移除亮牌
            this.gameState.shownCardIndex = -1; // 不再跟踪

            // 牌堆可能为空
            if (this.gameState.deck.length === 0) {
                this.updateWallState();
                this.broadcastDrawAnimation(playerId);
                return null;
            }
        }

        // 正常抓牌（从头部取，正向方向）
        const card = this.gameState.deck.shift();

        // 更新亮牌索引（还没跳过的话）
        if (!this.gameState.shownCardSkipped && this.gameState.shownCardIndex >= 0) {
            this.gameState.shownCardIndex--;
        }

        if (card) {
            this.gameState.hands[playerId].push(card);
            this.gameState.lastDrawn = card;
            // 不自动排序，保留用户手动排列的顺序
        }

        // 更新牌墙状态
        this.updateWallState();

        // 广播摸牌动画
        this.broadcastDrawAnimation(playerId);

        return card;
    }

    // 反向摸牌（换發/杠牌用，从牌墙发牌起始点反向取牌）
    drawCardReverse(playerId) {
        this.gameState.pendingGangDraw = false;

        if (this.gameState.deck.length === 0) {
            this.updateWallState();
            return null;
        }

        // 若牌堆末尾正好是亮牌，必须跳过并永久移除（亮牌不可被摸入）
        if (!this.gameState.shownCardSkipped &&
            this.gameState.shownCardIndex >= 0 &&
            this.gameState.shownCardIndex === this.gameState.deck.length - 1) {
            debugLog(`反向摸牌跳过亮牌: ${cardName(this.gameState.shownCard)}`);
            this.gameState.shownCardSkipped = true;
            this.gameState.deck.pop();
            this.gameState.shownCardIndex = -1;
            if (!this.gameState.reverseDrawnCount) this.gameState.reverseDrawnCount = 0;
            this.gameState.reverseDrawnCount++;

            if (this.gameState.deck.length === 0) {
                this.updateWallState();
                this.broadcastDrawAnimation(playerId);
                return null;
            }
        }

        // 反向取牌：从牌堆末尾取（pop），即发牌起始点前一墩往1方向
        // 重排后 deck = [...after(抓牌方向)..., ...before(反方向)...]
        // pop 取的是 before 的最后一个 = 发牌起始点前一墩
        const beforeLen = this.gameState.reverseDrawnCount || 0;
        const drawOrder = this.gameState.wallDrawOrder;
        const reverseIndex = drawOrder ? drawOrder.length - 1 - beforeLen : -1;
        const pos = reverseIndex >= 0 && drawOrder ? drawOrder[reverseIndex] : null;
        const dirNames = { 1: '东', 2: '南', 3: '西', 4: '北' };
        debugLog(`[反向摸牌] 取牌位置: ${pos ? dirNames[pos.dir] + pos.pile + '墩' : '未知'}, 牌堆剩余: ${this.gameState.deck.length}`);

        const card = this.gameState.deck.pop();

        if (card) {
            this.gameState.hands[playerId].push(card);
            this.gameState.lastDrawn = card;
        }

        // 递增反向计数并更新牌墙状态
        if (!this.gameState.reverseDrawnCount) this.gameState.reverseDrawnCount = 0;
        this.gameState.reverseDrawnCount++;
        this.updateWallState();
        this.broadcastDrawAnimation(playerId);

        return card;
    }

    // 广播摸牌动画
    broadcastDrawAnimation(playerId) {
        const player = this.players.get(playerId);
        const seatNum = player ? player.seatNum : 0;

        // 包含亮牌信息
        const shownInfo = {
            card: this.gameState.shownCard,
            direction: this.gameState.drawInfo?.shownDirection,
            pile: this.gameState.drawInfo?.shownPile,
            skipped: this.gameState.shownCardSkipped
        };

        const message = JSON.stringify({
            type: 'drawAnimation',
            data: {
                playerId,
                seatNum,
                wallState: this.gameState.wallState,
                deckCount: this.gameState.deck.length,
                shownInfo
            }
        });

        for (const p of this.players.values()) {
            if (p.ws && p.ws.readyState === WebSocket.OPEN) {
                p.ws.send(message);
            }
        }
    }

    // 统一更新牌墙状态（同时处理正向和反向取牌）
    updateWallState() {
        const drawOrder = this.gameState.wallDrawOrder;
        if (!drawOrder || drawOrder.length === 0) {
            this.gameState.wallState = { 1: { start: 1, count: 17 }, 2: { start: 1, count: 17 }, 3: { start: 1, count: 17 }, 4: { start: 1, count: 17 } };
            return;
        }

        const reverseCount = this.gameState.reverseDrawnCount || 0;
        // 正向已取 = 总减少 - 反向已取
        const forwardDrawn = drawOrder.length - this.gameState.deck.length - reverseCount;

        // 初始化：每墩2张
        const dirPiles = { 1: {}, 2: {}, 3: {}, 4: {} };
        for (let d = 1; d <= 4; d++) {
            for (let p = 1; p <= 17; p++) {
                dirPiles[d][p] = 2;
            }
        }

        // 标记正向已取（shift，从wallDrawOrder头部开始）
        for (let i = 0; i < forwardDrawn && i < drawOrder.length; i++) {
            const { dir, pile } = drawOrder[i];
            if (dirPiles[dir] && dirPiles[dir][pile] !== undefined) {
                dirPiles[dir][pile]--;
            }
        }

        // 标记反向已取（pop，从wallDrawOrder末尾开始）
        for (let i = drawOrder.length - 1; i >= drawOrder.length - reverseCount && i >= forwardDrawn; i--) {
            const { dir, pile } = drawOrder[i];
            if (dirPiles[dir] && dirPiles[dir][pile] !== undefined) {
                dirPiles[dir][pile]--;
            }
        }

        // 转换为 wallState 格式
        const wallState = {};
        for (let d = 1; d <= 4; d++) {
            const visiblePiles = [];
            const halfPiles = [];
            for (let p = 1; p <= 17; p++) {
                if (dirPiles[d][p] > 0) {
                    visiblePiles.push(p);
                    if (dirPiles[d][p] === 1) {
                        halfPiles.push(p);
                    }
                }
            }

            if (visiblePiles.length === 0) {
                wallState[d] = { start: 0, count: 0, halfPiles: [] };
            } else if (visiblePiles.length === 17) {
                wallState[d] = { start: 1, count: 17, halfPiles };
            } else {
                const ranges = [];
                let rangeStart = visiblePiles[0];
                let rangeEnd = visiblePiles[0];
                for (let i = 1; i < visiblePiles.length; i++) {
                    if (visiblePiles[i] === visiblePiles[i-1] + 1) {
                        rangeEnd = visiblePiles[i];
                    } else {
                        ranges.push({ start: rangeStart, count: rangeEnd - rangeStart + 1 });
                        rangeStart = visiblePiles[i];
                        rangeEnd = visiblePiles[i];
                    }
                }
                ranges.push({ start: rangeStart, count: rangeEnd - rangeStart + 1 });
                wallState[d] = { start: ranges[0].start, count: ranges[0].count, halfPiles };
                if (ranges.length > 1) {
                    wallState[d].endKeep = ranges[ranges.length - 1];
                }
            }
        }

        this.gameState.wallState = wallState;
        debugLog(`牌墙状态更新: 正向${forwardDrawn}, 反向${reverseCount}, wallState:`, JSON.stringify(wallState));
    }

    // 判断一张牌是否是可换牌（打出时自动换牌而不是弃牌）
    // 发是普通牌时：发出自动换；发是癞子时：中出自动换；癞子发不可换
    isExchangeCard(card) {
        const wild = this.gameState.wildCard;
        if (!wild) return false;
        const isWildFa = wild.type === 'arrow' && wild.rank === '发';

        if (isWildFa) {
            // 发是癞子：打出"中"自动换牌
            return card.type === 'arrow' && card.rank === '中';
        } else {
            // 发是普通牌：打出"发"自动换牌
            return card.type === 'arrow' && card.rank === '发';
        }
    }

    // 出牌
    playCard(playerId, cardId) {
        const hand = this.gameState.hands[playerId];
        if (!hand) return false;

        const cardIndex = hand.findIndex(c => c.id === cardId);
        if (cardIndex === -1) return false;

        const card = hand[cardIndex];

        // 检查是否是可换牌（发或中），打出时自动换牌
        if (this.isExchangeCard(card)) {
            // 执行换牌逻辑
            const result = this.changeFa(playerId);
            if (result) {
                const player = this.players.get(playerId);
                const exchangeName = this.getExchangeCardName();
                this.broadcastMessage(`${player ? player.name : ''} 打出"${exchangeName}"自动换牌`);
                if (!result.newCard) {
                    return 'exchange_empty';
                }
                // 换牌后不出牌，当前玩家继续（需要出其他牌）
                return 'exchange';
            }
            return false;
        }

        // 禁止打出万能牌（癞子本身）
        // 红中可当普通牌打出，也可替代癞子牌面使用，不限制出牌
        if (this.isWildCard(card)) {
            return false;
        }

        hand.splice(cardIndex, 1);

        // 打出的牌背面朝上，加入弃牌堆
        this.gameState.discardedPile.push({
            playerId,
            card,
            hidden: true // 背面朝上
        });

        // 加入玩家个人的弃牌区
        if (!this.gameState.discardedCards[playerId]) {
            this.gameState.discardedCards[playerId] = [];
        }
        this.gameState.discardedCards[playerId].push(card);

        // 下一位玩家
        this.nextPlayer();

        return true;
    }

    // 换牌（发或红中），支持多张换發
    changeFa(playerId) {
        const hand = this.gameState.hands[playerId];
        if (!hand) return false;

        const wild = this.gameState.wildCard;
        const isWildFa = wild && wild.type === 'arrow' && wild.rank === '发';

        // 如果万能牌是"发"，找红中；否则找"发"
        let targetRank = isWildFa ? '中' : '发';
        const faIndex = hand.findIndex(c => c.type === 'arrow' && c.rank === targetRank);
        if (faIndex === -1) return false;

        // 移出牌到展示区
        const faCard = hand.splice(faIndex, 1)[0];
        this.gameState.showedCards[playerId].fa.push(faCard);

        // 换發从牌墙反方向取牌（规则：从牌墙发牌起始点开始反向摸牌）
        const newCard = this.drawCardReverse(playerId);

        return { faCard, newCard };
    }

    // 暗杠
    doGang(playerId, cardId) {
        const hand = this.gameState.hands[playerId];
        if (!hand) return false;

        // 找到这张牌
        const targetCard = hand.find(c => c.id === cardId);
        if (!targetCard) return false;

        // 万能牌（癞子本身）不能参与暗杠
        if (this.isWildCard(targetCard)) return false;

        // 红中暗杠限制：
        // 癞子是发或红中时，红中不能杠
        // 癞子是其他牌时，4张红中可杠，但不能和其他牌面混杠（红中单独计数，不可能混杠）
        const isZhong = targetCard.type === 'arrow' && targetCard.rank === '中';
        if (isZhong && !this.canGangZhong(playerId)) return false;

        // 找所有相同的牌（不包括万能牌替代）
        const sameCards = hand.filter(c =>
            c.suit === targetCard.suit && c.rank === targetCard.rank
        );

        if (sameCards.length !== 4) return false;

        // 移除这4张牌
        this.gameState.hands[playerId] = hand.filter(c =>
            !(c.suit === targetCard.suit && c.rank === targetCard.rank)
        );

        // 加入展示区
        this.gameState.showedCards[playerId].gang.push(sameCards);

        // 标记需要从牌墙补牌
        this.gameState.pendingGangDraw = true;

        return sameCards;
    }

    // 检查是否可以暗杠
    canGang(playerId) {
        const hand = this.gameState.hands[playerId];
        if (!hand) return [];

        const wild = this.gameState.wildCard;
        const counts = {};
        for (const card of hand) {
            // 万能牌不计入暗杠牌数
            if (this.isWildCard(card)) continue;
            // 红中：癞子是红中或发时不能杠，不计入暗杠候选
            if (card.type === 'arrow' && card.rank === '中' && wild && wild.type === 'arrow' && (wild.rank === '中' || wild.rank === '发')) continue;
            const key = `${card.suit}_${card.rank}`;
            counts[key] = (counts[key] || 0) + 1;
        }

        const gangable = [];
        for (const [key, count] of Object.entries(counts)) {
            if (count === 4) {
                const [suit, rank] = key.split('_');
                gangable.push({ suit, rank });
            }
        }

        return gangable;
    }

    // 检查是否有牌可以换（发或红中），支持多次换
    hasFa(playerId) {
        const hand = this.gameState.hands[playerId];
        if (!hand) return false;

        const wild = this.gameState.wildCard;
        const isWildFa = wild && wild.type === 'arrow' && wild.rank === '发';

        // 如果万能牌是"发"，用红中换牌；否则用"发"换牌
        if (isWildFa) {
            return hand.some(c => c.type === 'arrow' && c.rank === '中');
        } else {
            return hand.some(c => c.type === 'arrow' && c.rank === '发');
        }
    }

    // 获取当前用于换牌的牌名（发或中）
    getExchangeCardName() {
        const wild = this.gameState.wildCard;
        const isWildFa = wild && wild.type === 'arrow' && wild.rank === '发';
        return isWildFa ? '中' : '发';
    }

    // 下一位玩家
    // 出牌方向：东→南→西→北（座位1→2→3→4）= 逆时针
    // playerIds按座位号排序，所以 +1 就是逆时针下一个
    nextPlayer() {
        this.gameState.pendingGangDraw = false;
        this.gameState.currentPlayer = (this.gameState.currentPlayer + 1) % 4;
        // 每回合重置换"发"限制，允许玩家每回合换一次
        const nextPid = this.getCurrentPlayerId();
        if (nextPid) {
            this.gameState.faUsed[nextPid] = false;
        }
    }

    // 获取当前玩家ID
    getCurrentPlayerId() {
        const playerIds = this.getSortedPlayerIds();
        return playerIds[this.gameState.currentPlayer];
    }

    // ==================== AI玩家逻辑 ====================

    // 添加AI玩家
    addAIPlayer(seatNum) {
        if (this.players.size >= this.maxPlayers) return false;
        if (this.gameState.started) return false;

        // 先确定座位
        let actualSeat = seatNum;
        if (!actualSeat) {
            const occupiedSeats = new Set(Array.from(this.players.values()).map(p => p.seatNum));
            for (let i = 1; i <= 4; i++) {
                if (!occupiedSeats.has(i)) {
                    actualSeat = i;
                    break;
                }
            }
        }

        // 检查座位是否已被占用
        const occupied = Array.from(this.players.values()).some(p => p.seatNum === actualSeat);
        if (occupied) return false;

        const aiId = `ai_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
        // 座位映射：1=东(庄家), 2=南, 3=西, 4=北（逆时针：东→南→西→北）
        const seatToName = { 1: '小东', 2: '小南', 3: '小西', 4: '小北' };
        const aiName = seatToName[actualSeat] || `AI玩家${actualSeat}`;

        this.players.set(aiId, {
            ws: null, // AI没有WebSocket连接
            id: aiId,
            name: aiName,
            seatNum: actualSeat,
            ready: true, // AI默认准备
            isAI: true
        });

        console.log(`牌桌${this.tableNumber} 添加AI玩家: ${aiName} 座位${actualSeat}`);
        return aiId;
    }

    // 检查并执行AI行动（带防重入定时器）
    checkAITurn() {
        if (this.destroyed) return;
        if (this.aiCheckTimer) {
            clearTimeout(this.aiCheckTimer);
            this.aiCheckTimer = null;
        }

        // 检查骰子阶段
        if (this.gameState.roundPhase === 'dice' && this.diceState.currentRoller) {
            const rollerId = this.diceState.currentRoller;
            const roller = this.players.get(rollerId);
            if (roller && roller.isAI) {
                this.aiCheckTimer = this.scheduleTimeout(() => {
                    this.aiCheckTimer = null;
                    this.aiRollDice(rollerId);
                }, 500);
            } else if (roller && !roller.isAI && (!roller.ws || roller.ws.readyState !== WebSocket.OPEN)) {
                // 断线真人玩家自动托管
                console.log(`玩家 ${roller.name} 已断线，自动掷骰子`);
                this.aiCheckTimer = this.scheduleTimeout(() => {
                    this.aiCheckTimer = null;
                    this.aiRollDice(rollerId);
                }, 1000);
            }
            return;
        }

        // 检查游戏阶段
        if (this.gameState.roundPhase === 'playing') {
            const currentPlayerId = this.getCurrentPlayerId();
            const currentPlayer = this.players.get(currentPlayerId);
            if (currentPlayer) {
                const isAIOrDisconnected = currentPlayer.isAI || !currentPlayer.ws || currentPlayer.ws.readyState !== WebSocket.OPEN;
                if (!isAIOrDisconnected) return;

                const hand = this.gameState.hands[currentPlayerId];
                const handCount = hand ? hand.length : 0;
                const gangCount = (this.gameState.showedCards[currentPlayerId]?.gang || []).length;
                const requiredFullHand = 14 - gangCount * 3;
                const delay = currentPlayer.isAI ? 800 : 2000;

                if (!currentPlayer.isAI) {
                    console.log(`玩家 ${currentPlayer.name} 已断线，自动托管行动`);
                }

                // 已有完整手牌（含庄家首回合或补牌后）且无需杠后补牌，直接进入出牌阶段
                if (!this.gameState.pendingGangDraw && handCount >= requiredFullHand) {
                    this.aiCheckTimer = this.scheduleTimeout(() => {
                        this.aiCheckTimer = null;
                        this.aiPlayCard(currentPlayerId);
                    }, delay);
                } else {
                    this.aiCheckTimer = this.scheduleTimeout(() => {
                        this.aiCheckTimer = null;
                        this.aiDrawCard(currentPlayerId);
                    }, delay);
                }
            }
        }
    }

    // AI或断线玩家自动掷骰子
    aiRollDice(playerId) {
        if (this.destroyed || this.gameState.roundPhase !== 'dice') return;
        if (this.diceState.currentRoller !== playerId) return;

        const player = this.players.get(playerId);
        // 仅允许AI或已断线的真人玩家自动掷骰子
        if (!player || (!player.isAI && player.ws && player.ws.readyState === WebSocket.OPEN)) return;

        console.log(`${player.isAI ? 'AI' : '断线托管'} ${player.name} 掷骰子`);
        // rollDice 内部已会调度 checkAITurn()，无需重复调度
        this.rollDice(playerId);
    }

    // AI摸牌阶段（先摸牌，延迟后再出牌）
    aiDrawCard(playerId) {
        if (this.destroyed || this.gameState.roundPhase !== 'playing') return;
        const currentPlayerId = this.getCurrentPlayerId();
        if (currentPlayerId !== playerId) return;

        const player = this.players.get(playerId);
        if (!player || (!player.isAI && player.ws && player.ws.readyState === WebSocket.OPEN)) return;

        // 摸牌（杠后补牌走反向摸牌，普通回合走正向摸牌）
        const isGangDraw = this.gameState.pendingGangDraw;
        const drawnCard = isGangDraw ? this.drawCardReverse(playerId) : this.drawCard(playerId);
        if (!drawnCard) {
            // 牌堆空，流局
            this.broadcastMessage('牌堆已空，流局！');
            this.endRound(null);
            this.broadcastRoundEnd(null, null, 0);
            this.broadcastGameState();
            return;
        }

        debugLog(`AI ${player.name} 摸牌: ${drawnCard.rank}${drawnCard.suit || ''}`);

        const hand = this.gameState.hands[playerId];
        if (!hand || hand.length === 0) return;

        // AI策略：检查是否可以胡牌
        if (this.checkPlayerCanHu(playerId)) {
            console.log(`AI ${player.name} 检测到可以胡牌！`);
            if (this.checkAndHu(playerId)) {
                return; // checkAndHu 已广播结果与状态
            }
        }

        // AI策略：检查是否可以暗杠
        const gangable = this.canGang(playerId);
        if (gangable.length > 0) {
            const gangTarget = gangable[0];
            const gangCard = hand.find(c => c.suit === gangTarget.suit && String(c.rank) === String(gangTarget.rank));
            if (gangCard && Math.random() > 0.3) {
                const result = this.doGang(playerId, gangCard.id);
                if (result) {
                    console.log(`AI ${player.name} 暗杠: ${gangTarget.rank}${gangTarget.suit}`);
                    this.broadcastMessage(`AI ${player.name} 暗杠！`);
                    // 暗杠后从牌墙反方向摸一张牌补回来（drawCardReverse 会自动清除 pendingGangDraw）
                    const bonusCard = this.drawCardReverse(playerId);
                    if (!bonusCard) {
                        this.broadcastMessage('牌堆已空，流局！');
                        this.endRound(null);
                        this.broadcastRoundEnd(null, null, 0);
                        this.broadcastGameState();
                        return;
                    }
                    // 杠上开花检查：补牌后检查是否能胡
                    if (this.checkPlayerCanHu(playerId)) {
                        console.log(`AI ${player.name} 杠上开花！`);
                        this.broadcastMessage(`AI ${player.name} 杠上开花！`);
                        if (this.checkAndHu(playerId)) {
                            return;
                        }
                    }
                }
            }
        }

        this.broadcastGameState();

        // 延迟1秒后出牌
        this.scheduleTimeout(() => this.aiPlayCard(playerId), 1000);
    }

    // AI出牌阶段
    aiPlayCard(playerId) {
        if (this.destroyed || this.gameState.roundPhase !== 'playing') return;
        const currentPlayerId = this.getCurrentPlayerId();
        if (currentPlayerId !== playerId) return;

        const player = this.players.get(playerId);
        if (!player || (!player.isAI && player.ws && player.ws.readyState === WebSocket.OPEN)) return;

        const hand = this.gameState.hands[playerId];
        if (!hand || hand.length === 0) return;

        // 先检查是否已可胡牌（覆盖庄家天胡及换发补牌后胡牌）
        if (this.checkPlayerCanHu(playerId)) {
            console.log(`AI ${player.name} 检测到可以胡牌！`);
            if (this.checkAndHu(playerId)) {
                return;
            }
        }

        // AI策略：先检查是否可以换牌（发/中），优先换
        if (this.hasFa(playerId)) {
            const faResult = this.changeFa(playerId);
            if (faResult) {
                const exchangeName = this.getExchangeCardName();
                debugLog(`AI ${player.name} 自动换"${exchangeName}"`);
                this.broadcastMessage(`AI ${player.name} 打出"${exchangeName}"自动换牌`);
                if (!faResult.newCard) {
                    this.broadcastMessage('牌堆已空，流局！');
                    this.endRound(null);
                    this.broadcastRoundEnd(null, null, 0);
                    this.broadcastGameState();
                    return;
                }
                this.broadcastGameState();
                // 换牌后继续检查胡牌/出牌
                this.scheduleTimeout(() => this.aiPlayCard(playerId), 500);
                return;
            }
        }

        // AI策略：选牌出（癞子、红中、可换牌都不选）
        const wild = this.gameState.wildCard;
        const cardScores = hand.map(card => {
            let score = 0;
            // 万能牌（癞子）绝不出
            if (wild && card.suit === wild.suit && String(card.rank) === String(wild.rank) && card.type === wild.type) {
                score -= 200;
            }
            // 红中可替代万能牌，尽量不出
            if (card.type === 'arrow' && card.rank === '中') {
                score -= 100;
            }
            // 可换牌（发/中）绝不出（应通过换牌机制处理）
            if (this.isExchangeCard(card)) {
                score -= 200;
            }
            // 风牌优先出（非万能牌的风牌）
            if (card.type === 'wind') {
                score += 10;
            }
            // 随机因素
            score += Math.random() * 5;
            return { card, score };
        });

        // 按分数排序，优先选非万能牌中分数最高的
        cardScores.sort((a, b) => b.score - a.score);
        const playable = cardScores.find(item => !this.isWildCard(item.card));
        if (!playable) {
            // 极端情况：手牌全是万能牌（通常已满足胡牌条件，若仍无法出牌则跳过防卡死）
            this.nextPlayer();
            this.broadcastGameState();
            this.checkAITurn();
            return;
        }
        const selectedCard = playable.card;

        debugLog(`AI ${player.name} 出牌: ${selectedCard.rank}${selectedCard.suit || ''}`);

        const result = this.playCard(playerId, selectedCard.id);
        if (result === 'exchange_empty') {
            this.broadcastMessage('牌堆已空，流局！');
            this.endRound(null);
            this.broadcastRoundEnd(null, null, 0);
            this.broadcastGameState();
        } else if (result === 'exchange') {
            // 换牌成功，继续出牌
            this.broadcastGameState();
            this.scheduleTimeout(() => this.aiPlayCard(playerId), 500);
        } else if (result) {
            this.broadcastGameState();
            // 检查下一个是否也是AI
            this.checkAITurn();
        }
    }

    // 获取AI玩家数量
    getAIPlayerCount() {
        let count = 0;
        for (const player of this.players.values()) {
            if (player.isAI) count++;
        }
        return count;
    }

    // 广播玩家列表
    broadcastPlayerList() {
        const players = Array.from(this.players.values()).map(p => ({
            id: p.id,
            name: p.name,
            seatNum: p.seatNum,
            ready: p.ready,
            isAI: p.isAI,
            totalScore: this.totalScores[p.id] || 0
        }));

        const message = JSON.stringify({
            type: 'playerList',
            players,
            hostId: this.hostId,
            tableNumber: this.tableNumber,
            started: this.gameState.started,
            roundPhase: this.gameState.roundPhase
        });

        for (const player of this.players.values()) {
            if (player.ws && player.ws.readyState === WebSocket.OPEN) {
                player.ws.send(message);
            }
        }

        for (const spectator of this.spectators.values()) {
            if (spectator.ws && spectator.ws.readyState === WebSocket.OPEN) {
                spectator.ws.send(message);
            }
        }
    }

    // 向指定ws发送玩家列表（用于重连，不广播给所有人）
    sendPlayerList(ws) {
        const players = Array.from(this.players.values()).map(p => ({
            id: p.id,
            name: p.name,
            seatNum: p.seatNum,
            ready: p.ready,
            isAI: p.isAI,
            totalScore: this.totalScores[p.id] || 0
        }));

        ws.send(JSON.stringify({
            type: 'playerList',
            players,
            hostId: this.hostId,
            tableNumber: this.tableNumber,
            started: this.gameState.started,
            roundPhase: this.gameState.roundPhase
        }));
    }

    // 广播游戏状态
    broadcastGameState() {
        debugLog(`广播游戏状态，万能牌: ${JSON.stringify(this.gameState.wildCard)}`);

        for (const [playerId, player] of this.players) {
            if (!player.ws || player.ws.readyState !== WebSocket.OPEN) continue;

            const state = this.getPlayerGameState(playerId);
            debugLog(`发送游戏状态给 ${player.name}: 手牌数量=${state.myHand.length}, 万能牌: ${JSON.stringify(state.wildCard)}`);
            player.ws.send(JSON.stringify({
                type: 'gameState',
                data: state
            }));
        }
    }

    // 向指定玩家发送游戏状态（用于重连）
    sendGameStateToPlayer(playerId) {
        const player = this.players.get(playerId);
        if (!player || !player.ws || player.ws.readyState !== WebSocket.OPEN) return;
        const state = this.getPlayerGameState(playerId);
        player.ws.send(JSON.stringify({
            type: 'gameState',
            data: state
        }));
    }

    // 获取单个玩家视角的游戏状态
    getPlayerGameState(playerId) {
        const playerIds = this.getSortedPlayerIds();
        const myIndex = playerIds.indexOf(playerId);
        const isEnded = this.gameState.roundPhase === 'ended';

        // 构建各玩家信息（游戏进行中对其他玩家隐藏弃牌牌面与暗杠牌面，防止信息泄露）
        const playerInfo = {};
        for (let i = 0; i < playerIds.length; i++) {
            const pid = playerIds[i];
            const p = this.players.get(pid);
            const rawShowed = this.gameState.showedCards[pid] || { fa: [], gang: [] };
            const rawDiscarded = this.gameState.discardedCards[pid] || [];
            const isSelf = pid === playerId;

            const safeShowed = (isSelf || isEnded)
                ? rawShowed
                : {
                    fa: rawShowed.fa || [],
                    gang: (rawShowed.gang || []).map(g => g.map(() => ({ hidden: true })))
                };
            const safeDiscarded = (isSelf || isEnded)
                ? rawDiscarded
                : rawDiscarded.map(() => ({ hidden: true }));

            playerInfo[pid] = {
                name: p?.name || '',
                seatNum: p?.seatNum || (i + 1),
                handCount: this.gameState.hands[pid]?.length || 0,
                showedCards: safeShowed,
                discardedCards: safeDiscarded,
                discardedCount: rawDiscarded.length,
                ...(isEnded ? { hand: this.gameState.hands[pid] || [] } : {})
            };
        }

        // 只返回自己的手牌
        const myHand = this.gameState.hands[playerId] || [];

        // 获取当前玩家的座位号
        const currentPid = playerIds[this.gameState.currentPlayer];
        const currentPlayerSeat = this.players.get(currentPid)?.seatNum || 1;

        // 获取庄家的座位号
        const dealerPid = playerIds[this.gameState.dealer];
        const dealerSeat = this.players.get(dealerPid)?.seatNum || 1;

        return {
            started: this.gameState.started,
            currentPlayer: this.gameState.currentPlayer,
            currentPlayerSeat,
            dealer: this.gameState.dealer,
            dealerSeat,
            myIndex,
            mySeatNum: this.players.get(playerId)?.seatNum || 1,
            myHand,
            wildCard: this.gameState.wildCard,
            shownCard: this.gameState.shownCard || null,
            shownCardSkipped: this.gameState.shownCardSkipped || false,
            drawInfo: this.gameState.drawInfo ? {
                shownDirection: this.gameState.drawInfo.shownDirection,
                shownPile: this.gameState.drawInfo.shownPile
            } : null,
            deckCount: this.gameState.deck.length,
            totalGameTime: this.gameState.totalGameTime,
            playerInfo,
            discardedCount: this.gameState.discardedPile.length,
            wallState: this.gameState.wallState || { 1: 17, 2: 17, 3: 17, 4: 17 },
            roundPhase: this.gameState.roundPhase,
            currentRound: this.currentRound,
            canChangeFa: this.hasFa(playerId) && this.getCurrentPlayerId() === playerId && this.gameState.roundPhase === 'playing',
            canGang: this.canGang(playerId).length > 0 && this.getCurrentPlayerId() === playerId && this.gameState.roundPhase === 'playing',
            canHu: this.checkPlayerCanHu(playerId) && this.getCurrentPlayerId() === playerId && this.gameState.roundPhase === 'playing',
            pendingGangDraw: this.gameState.pendingGangDraw && this.getCurrentPlayerId() === playerId,
            canDraw: this.getCurrentPlayerId() === playerId &&
                this.gameState.roundPhase === 'playing' &&
                (this.gameState.pendingGangDraw || myHand.length === (13 - (this.gameState.showedCards[playerId]?.gang || []).length * 3))
        };
    }

    // 广播消息
    broadcastMessage(text) {
        const message = JSON.stringify({ type: 'message', text });
        for (const player of this.players.values()) {
            if (player.ws && player.ws.readyState === WebSocket.OPEN) {
                player.ws.send(message);
            }
        }
    }

    // 获取牌桌信息（用于大厅显示）
    getTableInfo() {
        return {
            id: this.id,
            tableNumber: this.tableNumber,
            playerCount: this.players.size,
            maxPlayers: this.maxPlayers,
            started: this.gameState.started,
            deckCount: this.gameState.deck ? this.gameState.deck.length : 0,
            players: Array.from(this.players.values()).map(p => ({
                name: p.name,
                seatNum: p.seatNum,
                ready: p.ready
            }))
        };
    }
}

// ==================== WebSocket连接处理 ====================
function destroyAndDeleteTable(tableId) {
    const table = tables.get(tableId);
    if (table) {
        table.destroy();
        tables.delete(tableId);
    }
}

wss.on('connection', (ws) => {
    let playerId = null;
    let playerName = null;
    let reconnectToken = null;
    let currentTableId = null;

    debugLog('新客户端连接');

    ws.on('message', (data) => {
        try {
            const msg = JSON.parse(data);
            if (!msg || typeof msg !== 'object') return;

            switch (msg.type) {
                case 'ping':
                    ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
                    break;

                case 'login': {
                    const rawName = typeof msg.name === 'string' ? msg.name.trim() : '';
                    playerName = (rawName || '玩家').slice(0, 20);
                    const clientToken = typeof msg.reconnectToken === 'string' ? msg.reconnectToken : null;

                    // 优先校验 reconnectToken 重连断线玩家（防止仅凭昵称冒领会话）
                    let reconnected = false;
                    if (clientToken) {
                        for (const [tid, table] of tables) {
                            for (const [pid, player] of table.players) {
                                if (player.reconnectToken === clientToken && player.ws === null && !player.isAI) {
                                    player.ws = ws;
                                    playerId = pid;
                                    playerName = player.name;
                                    reconnectToken = player.reconnectToken;
                                    currentTableId = tid;
                                    reconnected = true;
                                    if (table.disconnectCleanupTimer) {
                                        clearTimeout(table.disconnectCleanupTimer);
                                        table.disconnectCleanupTimer = null;
                                    }
                                    console.log(`${playerName} 通过令牌重连到牌桌 ${tid}`);
                                    ws.send(JSON.stringify({
                                        type: 'loginSuccess',
                                        playerId: pid,
                                        playerName,
                                        reconnectToken
                                    }));
                                    table.sendPlayerList(ws);
                                    if (table.gameState.started) {
                                        table.sendGameStateToPlayer(pid);
                                    }
                                    if (table.gameState.roundPhase === 'dice' && table.diceState) {
                                        player.ws.send(JSON.stringify({
                                            type: 'diceState',
                                            data: {
                                                firstRoll: table.diceState.firstRoll,
                                                secondRoll: table.diceState.secondRoll,
                                                currentRoller: table.diceState.currentRoller,
                                                rollPhase: table.diceState.rollPhase,
                                                roundPhase: table.gameState.roundPhase,
                                                shownCard: table.gameState.shownCard || null,
                                                wildCard: table.gameState.wildCard || null,
                                                drawInfo: table.gameState.drawInfo || null
                                            }
                                        }));
                                    }
                                    break;
                                }
                            }
                            if (reconnected) break;
                        }
                    }

                    if (!reconnected) {
                        playerId = `player_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
                        reconnectToken = crypto.randomBytes(16).toString('hex');
                        ws.send(JSON.stringify({
                            type: 'loginSuccess',
                            playerId,
                            playerName,
                            reconnectToken
                        }));
                        sendTableList(ws);
                    }
                    break;
                }

                case 'getTableList':
                    sendTableList(ws);
                    break;

                case 'createTable':
                    // 不允许用户手动建房，由服务端在已有桌子人满或开局后自动创建新桌
                    ws.send(JSON.stringify({ type: 'error', message: '暂不支持手动建房，当前桌满后将自动开启新房' }));
                    break;

                case 'joinTable':
                    if (!playerId) {
                        ws.send(JSON.stringify({ type: 'error', message: '请先登录' }));
                        break;
                    }
                    if (currentTableId && tables.has(currentTableId)) {
                        ws.send(JSON.stringify({ type: 'error', message: '您已在牌桌中' }));
                        break;
                    }
                    if (joinTable(ws, playerId, playerName, msg.tableId, msg.seatNum, reconnectToken)) {
                        currentTableId = msg.tableId;
                        debugLog(`[joinTable] ${playerName} 加入 ${msg.tableId}`);
                        // 若该桌已坐满4人，自动创建下一间空房
                        ensureEmptyTable();
                        broadcastTableList();
                    }
                    break;

                case 'leaveTable':
                    if (currentTableId && playerId) {
                        const table = tables.get(currentTableId);
                        const leavingTableId = currentTableId;
                        currentTableId = null;
                        playerToTable.delete(playerId);
                        if (table) {
                            if (!table.gameState.started) {
                                table.removePlayer(playerId);
                                if (table.isAllPlayersDisconnected()) {
                                    destroyAndDeleteTable(leavingTableId);
                                } else {
                                    table.broadcastPlayerList();
                                }
                                ensureEmptyTable();
                            } else {
                                // 游戏已开始，标记离席并触发托管
                                const player = table.players.get(playerId);
                                if (player) {
                                    player.ws = null;
                                    player.ready = false;
                                }
                                if (table.isAllPlayersDisconnected()) {
                                    destroyAndDeleteTable(leavingTableId);
                                    ensureEmptyTable();
                                } else {
                                    table.broadcastPlayerList();
                                    table.checkAITurn();
                                }
                            }
                        }
                        broadcastTableList();
                    }
                    break;

                case 'ready':
                    if (currentTableId && playerId) {
                        const table = tables.get(currentTableId);
                        if (table && (table.gameState.roundPhase === 'waiting' || table.gameState.roundPhase === 'ended')) {
                            table.setPlayerReady(playerId, !!msg.ready);
                        }
                    }
                    break;

                case 'addAI':
                    if (currentTableId && playerId) {
                        const table = tables.get(currentTableId);
                        if (table && !table.gameState.started) {
                            if (table.hostId !== playerId) {
                                ws.send(JSON.stringify({ type: 'error', message: '只有房主可以添加AI' }));
                                break;
                            }
                            if (table.players.size >= table.maxPlayers) {
                                ws.send(JSON.stringify({ type: 'error', message: '当前牌桌已满4人' }));
                                break;
                            }
                            table.addAIPlayer();
                            table.broadcastPlayerList();
                            ensureEmptyTable();
                            broadcastTableList();
                            table.checkStartGame();
                        }
                    }
                    break;

                case 'removeAI':
                    if (currentTableId && playerId) {
                        const table = tables.get(currentTableId);
                        if (table && !table.gameState.started) {
                            if (table.hostId !== playerId) {
                                ws.send(JSON.stringify({ type: 'error', message: '只有房主可以移除AI' }));
                                break;
                            }
                            if (table.removeOneAI()) {
                                table.broadcastPlayerList();
                                ensureEmptyTable();
                                broadcastTableList();
                            }
                        }
                    }
                    break;

                case 'diceRoll':
                    if (currentTableId && playerId) {
                        const table = tables.get(currentTableId);
                        if (table && table.gameState.roundPhase === 'dice' && table.diceState.currentRoller === playerId) {
                            const result = table.rollDice(playerId);
                            if (!result.success) {
                                ws.send(JSON.stringify({ type: 'error', message: result.message }));
                            }
                        }
                    }
                    break;

                case 'play':
                    if (currentTableId && playerId) {
                        const table = tables.get(currentTableId);
                        if (table && table.gameState.roundPhase === 'playing' &&
                            table.getCurrentPlayerId() === playerId && !table.gameState.pendingGangDraw) {
                            const hand = table.gameState.hands[playerId] || [];
                            const gangCount = (table.gameState.showedCards[playerId]?.gang || []).length;
                            if (hand.length !== 14 - gangCount * 3) {
                                ws.send(JSON.stringify({ type: 'error', message: '请先摸牌后再出牌' }));
                                break;
                            }
                            const result = table.playCard(playerId, msg.cardId);
                            if (result === 'exchange_empty') {
                                table.broadcastMessage('牌堆已空，流局！');
                                table.endRound(null);
                                table.broadcastRoundEnd(null, null, 0);
                                table.broadcastGameState();
                            } else if (result === 'exchange') {
                                // 换牌成功，当前玩家继续出牌（不出其他牌就不轮转）
                                table.broadcastGameState();
                            } else if (result) {
                                table.broadcastGameState();
                                // 检查AI出牌
                                table.checkAITurn();
                            }
                        }
                    }
                    break;

                case 'changeFa':
                    if (currentTableId && playerId) {
                        const table = tables.get(currentTableId);
                        if (table && table.gameState.roundPhase === 'playing' &&
                            table.getCurrentPlayerId() === playerId && !table.gameState.pendingGangDraw) {
                            const result = table.changeFa(playerId);
                            if (result) {
                                const exchangeName = table.getExchangeCardName();
                                table.broadcastMessage(`${playerName} 换了一张"${exchangeName}"`);
                                if (!result.newCard) {
                                    table.broadcastMessage('牌堆已空，流局！');
                                    table.endRound(null);
                                    table.broadcastRoundEnd(null, null, 0);
                                }
                                table.broadcastGameState();
                            }
                        }
                    }
                    break;

                case 'gang':
                    if (currentTableId && playerId) {
                        const table = tables.get(currentTableId);
                        if (table && table.gameState.roundPhase === 'playing' &&
                            table.getCurrentPlayerId() === playerId && !table.gameState.pendingGangDraw) {
                            const hand = table.gameState.hands[playerId] || [];
                            const gangCount = (table.gameState.showedCards[playerId]?.gang || []).length;
                            if (hand.length !== 14 - gangCount * 3) {
                                break;
                            }
                            const result = table.doGang(playerId, msg.cardId);
                            if (result) {
                                table.broadcastMessage(`${playerName} 暗杠！`);
                                table.broadcastGameState();
                            }
                        }
                    }
                    break;

                case 'draw':
                    if (currentTableId && playerId) {
                        const table = tables.get(currentTableId);
                        if (table && table.gameState.roundPhase === 'playing' && table.getCurrentPlayerId() === playerId) {
                            const hand = table.gameState.hands[playerId] || [];
                            const gangCount = (table.gameState.showedCards[playerId]?.gang || []).length;
                            const isGangDraw = table.gameState.pendingGangDraw;
                            // 严格校验手牌数，防止非法重复摸牌
                            const expectedBeforeDraw = isGangDraw ? (13 - gangCount * 3) : (13 - gangCount * 3);
                            if (!isGangDraw && hand.length !== expectedBeforeDraw) {
                                break;
                            }
                            if (isGangDraw && hand.length !== expectedBeforeDraw) {
                                table.gameState.pendingGangDraw = false;
                                break;
                            }
                            // 暗杠补牌使用反向摸牌，普通摸牌使用正向摸牌
                            const card = isGangDraw ? table.drawCardReverse(playerId) : table.drawCard(playerId);
                            if (card) {
                                table.broadcastGameState();
                            } else {
                                // 流局处理
                                table.broadcastMessage('牌堆已空，流局！');
                                table.endRound(null);
                                table.broadcastRoundEnd(null, null, 0);
                                table.broadcastGameState();
                            }
                        }
                    }
                    break;

                case 'hu':
                    if (currentTableId && playerId) {
                        const table = tables.get(currentTableId);
                        if (table && table.gameState.roundPhase === 'playing') {
                            const result = table.checkAndHu(playerId);
                            if (!result) {
                                ws.send(JSON.stringify({ type: 'error', message: '当前不能胡牌' }));
                            }
                        }
                    }
                    break;

                case 'chat':
                    if (currentTableId && playerId && typeof msg.text === 'string') {
                        const text = msg.text.trim().slice(0, 200);
                        if (text) {
                            const table = tables.get(currentTableId);
                            if (table) {
                                table.broadcastMessage(`${playerName}: ${text}`);
                            }
                        }
                    }
                    break;
            }
        } catch (e) {
            console.error('消息处理错误:', e);
        }
    });

    ws.on('close', () => {
        debugLog('客户端断开:', playerName);

        if (currentTableId && playerId) {
            const tableIdAtClose = currentTableId;
            const table = tables.get(tableIdAtClose);
            if (table) {
                // 标记玩家断开
                const player = table.players.get(playerId);
                if (player && player.ws === ws) {
                    player.ws = null;
                    player.ready = false;
                }

                // 如果断线的是当前出牌/掷骰子的玩家，自动托管
                if (table.gameState.roundPhase === 'playing' || table.gameState.roundPhase === 'dice') {
                    table.scheduleTimeout(() => table.checkAITurn(), 1000);
                }

                // 如果游戏未开始，等待5秒让客户端有机会重连
                if (!table.gameState.started) {
                    table.scheduleTimeout(() => {
                        const stillDisconnected = table.players.get(playerId);
                        if (stillDisconnected && stillDisconnected.ws === null) {
                            table.removePlayer(playerId);
                            playerToTable.delete(playerId);
                            if (table.isAllPlayersDisconnected()) {
                                destroyAndDeleteTable(tableIdAtClose);
                                console.log(`牌桌 ${tableIdAtClose} 所有人已离开，自动解散`);
                                ensureEmptyTable();
                            } else {
                                table.broadcastPlayerList();
                            }
                            broadcastTableList();
                        }
                    }, 5000);
                    return;
                }

                // 游戏已开始：若所有真人断线，给予30秒宽限期以便刷新页面重连
                if (table.isAllPlayersDisconnected()) {
                    if (table.disconnectCleanupTimer) clearTimeout(table.disconnectCleanupTimer);
                    table.disconnectCleanupTimer = setTimeout(() => {
                        table.disconnectCleanupTimer = null;
                        if (tables.get(tableIdAtClose) === table && table.isAllPlayersDisconnected()) {
                            destroyAndDeleteTable(tableIdAtClose);
                            console.log(`牌桌 ${tableIdAtClose} 所有真人超时未重连，自动解散`);
                            ensureEmptyTable();
                            broadcastTableList();
                        }
                    }, 30000);
                } else {
                    table.broadcastPlayerList();
                }
            }
            playerToTable.delete(playerId);
            broadcastTableList();
        }
    });
});

// 发送牌桌列表
function sendTableList(ws) {
    const tableList = Array.from(tables.values()).map(t => t.getTableInfo());
    ws.send(JSON.stringify({
        type: 'tableList',
        tables: tableList
    }));
}

// 广播牌桌列表给所有已登录客户端
function broadcastTableList() {
    const tableList = Array.from(tables.values()).map(t => t.getTableInfo());
    console.log(`[tableList] 广播: ${tableList.length}张桌, 每桌: ${tableList.map(t => `${t.tableNumber}号(${t.playerCount}/${t.maxPlayers}, ${t.started?'开始':'未开始'})`).join(', ')}`);
    const message = JSON.stringify({
        type: 'tableList',
        tables: tableList
    });

    // 广播给所有连接的客户端
    let count = 0;
    wss.clients.forEach(client => {
        if (client.readyState === WebSocket.OPEN) {
            client.send(message);
            count++;
        }
    });
    console.log(`[tableList] 广播给 ${count} 个客户端`);
}

// 房间自动管理：前桌人满或开局后自动建下一间房，多余的0人空桌自动回收，始终保持恰好1张可加入的未满桌
function ensureEmptyTable() {
    const openTables = Array.from(tables.values()).filter(t =>
        !t.gameState.started && t.players.size < t.maxPlayers
    );

    if (openTables.length === 0) {
        if (tables.size < 20) {
            const newTable = createTable();
            console.log(`[房间自动管理] 所有房间已满或已开局，自动创建新桌: ${newTable.id} (桌号${newTable.tableNumber})`);
        }
        return;
    }

    // 若同时存在多张未满桌，回收多余的 0 人空桌（优先保留已有玩家的桌或桌号最小的桌）
    if (openTables.length > 1) {
        openTables.sort((a, b) => {
            if (b.players.size !== a.players.size) return b.players.size - a.players.size;
            return a.tableNumber - b.tableNumber;
        });
        for (let i = 1; i < openTables.length; i++) {
            const extra = openTables[i];
            if (extra.players.size === 0) {
                destroyAndDeleteTable(extra.id);
                console.log(`[房间自动管理] 回收多余空桌: ${extra.id} (桌号${extra.tableNumber})`);
            }
        }
    }
}

// 创建牌桌
function createTable() {
    tableCounter++;
    const tableId = `table_${tableCounter}`;
    const table = new GameTable(tableId, tableCounter);
    tables.set(tableId, table);
    console.log(`创建新牌桌: ${tableId}`);
    return table;
}

// 加入牌桌
function joinTable(ws, playerId, playerName, tableId, seatNum, reconnectToken) {
    const table = tables.get(tableId);
    if (!table) {
        ws.send(JSON.stringify({ type: 'error', message: '牌桌不存在' }));
        return false;
    }

    if (table.addPlayer(ws, playerId, playerName, seatNum, reconnectToken)) {
        playerToTable.set(playerId, tableId);
        table.broadcastPlayerList();
        console.log(`${playerName} 加入牌桌 ${tableId}`);
        return true;
    } else {
        ws.send(JSON.stringify({ type: 'error', message: '无法加入牌桌（已满或游戏已开始）' }));
        return false;
    }
}

// 获取本机局域网IP（排除WSL/虚拟网卡）
function getLocalIP() {
    const os = require('os');
    const interfaces = os.networkInterfaces();

    // 优先返回非虚拟网卡的局域网IP
    for (const name of Object.keys(interfaces)) {
        // 跳过WSL、Hyper-V、VMware等虚拟网卡
        if (/WSL|Hyper|VMware|VirtualBox|vEthernet|Loopback|Docker/i.test(name)) continue;
        for (const iface of interfaces[name]) {
            if (iface.family === 'IPv4' && !iface.internal) {
                return iface.address;
            }
        }
    }
    return 'localhost';
}

// 启动局域网 UDP 主机发现服务（供安卓与鸿蒙客户端自动发现本机主机）
function startLanDiscovery(localIP) {
    try {
        const udp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
        const buildBeacon = () => {
            const humanCount = Array.from(tables.values()).reduce((sum, t) => {
                return sum + Array.from(t.players.values()).filter(p => !p.isAI && p.ws && p.ws.readyState === WebSocket.OPEN).length;
            }, 0);
            return Buffer.from(JSON.stringify({
                type: 'MAHJONG_HOST_INFO',
                app: 'tongcheng-majiang',
                protocolVersion: 2,
                hostName: HOST_NAME,
                platform: 'pc',
                ip: localIP,
                port: PORT,
                playerCount: humanCount,
                tableCount: tables.size
            }));
        };

        udp.on('message', (msg, rinfo) => {
            try {
                const text = msg.toString('utf8').trim();
                if (text.includes('DISCOVER_MAHJONG_HOST')) {
                    const reply = buildBeacon();
                    udp.send(reply, 0, reply.length, rinfo.port, rinfo.address);
                }
            } catch (_) {}
        });

        udp.on('error', (err) => {
            debugLog('UDP发现服务异常:', err.message);
        });

        udp.bind(DISCOVERY_PORT, () => {
            try { udp.setBroadcast(true); } catch (_) {}
            console.log(`LAN Discovery UDP listening on port ${DISCOVERY_PORT}`);
        });

        // 每3秒向局域网广播一次主机存活信标
        setInterval(() => {
            try {
                const beacon = buildBeacon();
                udp.send(beacon, 0, beacon.length, DISCOVERY_PORT, '255.255.255.255');
            } catch (_) {}
        }, 3000);
    } catch (e) {
        console.warn('启动UDP局域网发现失败:', e.message);
    }
}

// 仅在直接运行时启动服务器和定时清理（便于单元测试安全 require）
if (require.main === module) {
    server.listen(PORT, '0.0.0.0', () => {
        const localIP = getLocalIP();
        // 启动时创建初始空桌
        ensureEmptyTable();
        startLanDiscovery(localIP);
        console.log('');
        console.log('Majiang Server Started!');
        console.log(`Game URL: http://localhost:${PORT}`);
        console.log(`LAN URL: http://${localIP}:${PORT}`);
        console.log('');
    });

    // 定时清理空桌子（每5分钟检查一次）
    setInterval(() => {
        for (const [tableId, table] of tables) {
            if (table.players.size === 0) {
                destroyAndDeleteTable(tableId);
                console.log(`Cleaned up empty table: ${tableId}`);
            } else if (table.isAllPlayersDisconnected() && !table.gameState.started) {
                destroyAndDeleteTable(tableId);
                console.log(`Cleaned up disconnected table: ${tableId}`);
            }
        }
        // 清理后确保至少有一个空桌
        ensureEmptyTable();
    }, 300000); // 5分钟
}

// ==================== 胡牌判定引擎 ====================

/**
 * 检查手牌是否可以胡牌
 * @param {Array} hand - 手牌数组
 * @param {Object|null} wildCard - 万能牌信息 { suit, rank, type }
 * @param {boolean} includeNewCard - 是否包含刚摸的牌（14张）
 * @returns {boolean} 是否可以胡牌
 */
function canHu(hand, wildCard, gangList = []) {
    if (!hand || hand.length === 0) return false;

    const gangCount = Array.isArray(gangList) ? gangList.length : (typeof gangList === 'number' ? gangList : 0);
    const expectedHandSize = 14 - gangCount * 3;
    if (expectedHandSize < 2 || hand.length !== expectedHandSize) return false;

    const cards = hand;
    const setsNeeded = 4 - gangCount;

    // 检查暗杠牌是否全为幺牌（用于含暗杠时的幺牌判定）
    const gangsAllYao = !Array.isArray(gangList) || gangList.every(g =>
        Array.isArray(g) && g.length > 0 && isYao(g[0])
    );

    const checkVariant = (testCards) => {
        if (gangsAllYao && isYaoPaiHu(testCards, wildCard, expectedHandSize)) return true;
        if (gangCount === 0) {
            if (isLangPaiHu(testCards, wildCard)) return true;
            if (isQiDuiHu(testCards, wildCard)) return true;
        }
        if (isNormalHu(testCards, wildCard, setsNeeded)) return true;
        return false;
    };

    // 统计红中数量
    let zhongCount = 0;
    for (const card of cards) {
        if (isZhong(card)) zhongCount++;
    }

    // 红中当作癞子牌面的那张普通牌使用（无论癞子是什么牌）
    // 规则：红中始终可替代癞子牌面，也可做普通红中使用
    if (zhongCount === 0) {
        return checkVariant(cards);
    }

    // 有红中时，枚举每张红中的身份：
    // 0到zhongCount张红中当作癞子牌面的牌（固定替换），其余当作普通红中
    for (let asWild = 0; asWild <= zhongCount; asWild++) {
        const virtualCards = [];
        let zhongAdded = 0;
        for (const card of cards) {
            if (isZhong(card)) {
                zhongAdded++;
                if (zhongAdded <= asWild && wildCard) {
                    // 替换为癞子牌面的牌（不是万能牌，是一张具体的普通牌）
                    virtualCards.push({ ...wildCard, _replacedByZhong: true });
                } else {
                    virtualCards.push(card); // 普通红中
                }
            } else {
                virtualCards.push(card);
            }
        }

        if (checkVariant(virtualCards)) return true;
    }

    return false;
}

/**
 * 判断牌是否是万能牌（癞子本身，不含红中）
 */
function isWild(card, wildCard) {
    if (!wildCard) return false;
    // 红中替换为癞子牌面的牌不是万能牌，只是普通牌
    if (card._replacedByZhong) return false;
    if (card.suit === wildCard.suit && String(card.rank) === String(wildCard.rank) && card.type === wildCard.type) return true;
    return false;
}

/**
 * 判断牌是否是红中
 */
function isZhong(card) {
    return card.type === 'arrow' && card.rank === '中';
}

/**
 * 统计非万能牌、万能牌数量
 * 红中替换牌（_replacedByZhong）被视为普通牌，不是万能牌
 */
function analyzeHand(cards, wildCard) {
    const normal = []; // 非万能牌（含普通红中和红中替换牌）
    let wildCount = 0;
    for (const card of cards) {
        if (isWild(card, wildCard)) {
            wildCount++;
        } else {
            // 普通牌、普通红中、红中替换牌都进入normal
            normal.push(card);
        }
    }
    return { normal, wildCount };
}

/**
 * 将红中当作癞子牌面的牌来重新分析手牌
 * 例如癞子是6条，红中就当作6条
 */

/**
 * 生成牌的key
 */
function cardKey(card) {
    return `${card.suit}_${card.rank}`;
}

/**
 * 统计牌面出现次数
 */
function countCards(cards) {
    const counts = {};
    for (const card of cards) {
        const key = cardKey(card);
        counts[key] = (counts[key] || 0) + 1;
    }
    return counts;
}

/**
 * 检查七对胡法
 * 7个对子，万能牌可当任意牌凑对
 */
function isQiDuiHu(cards, wildCard) {
    if (cards.length !== 14) return false;

    const { normal, wildCount } = analyzeHand(cards, wildCard);
    const counts = countCards(normal);

    let pairs = 0;
    let singles = 0;
    for (const count of Object.values(counts)) {
        pairs += Math.floor(count / 2);
        singles += count % 2;
    }

    // 七对需要7个对子：万能牌先补齐所有单张，剩余万能牌必须两两自成对
    return singles <= wildCount &&
        (wildCount - singles) % 2 === 0 &&
        (pairs + singles + (wildCount - singles) / 2 === 7) &&
        (pairs * 2 + singles + wildCount === 14);
}

/**
 * 检查幺牌胡法
 * 全由幺牌组成（1、9、风牌、箭牌）
 * 幺牌胡法不需要符合常规牌型结构，只需全部是幺牌
 */
function isYaoPaiHu(cards, wildCard, expectedLength = 14) {
    if (cards.length !== expectedLength) return false;

    const { normal } = analyzeHand(cards, wildCard);

    // 所有非万能牌必须是幺牌
    for (const card of normal) {
        if (!isYao(card)) return false;
    }

    // 幺牌胡法：全部是幺牌（含万能牌替代）即可胡牌
    return true;
}

/**
 * 判断是否是幺牌
 */
function isYao(card) {
    // 数字牌的1和9
    if (card.type === 'number') {
        return card.rank === 1 || card.rank === 9;
    }
    // 风牌和箭牌都是幺牌
    if (card.type === 'wind' || card.type === 'arrow') {
        return true;
    }
    return false;
}

/**
 * 检查浪牌胡法
 * 数字牌按间隔组合（1-4-7、2-5-8、1-5-9等）
 * 风箭牌不重复（各最多1张）
 * 花色限制：筒子≤3张、万子≤3张、条子≤3张
 * 万能牌可以分配到任意花色，但分配后花色总数不得超过3张
 */
function isLangPaiHu(cards, wildCard) {
    if (cards.length !== 14) return false;

    const { normal, wildCount } = analyzeHand(cards, wildCard);

    // 统计各花色数量和具体牌面
    const suitCounts = { '筒': 0, '条': 0, '万': 0 };
    const windArrowSet = new Set();

    for (const card of normal) {
        if (card.type === 'number') {
            suitCounts[card.suit]++;
        } else if (card.type === 'wind') {
            const key = `风_${card.rank}`;
            if (windArrowSet.has(key)) return false;
            windArrowSet.add(key);
        } else if (card.type === 'arrow') {
            const key = `箭_${card.rank}`;
            if (windArrowSet.has(key)) return false;
            windArrowSet.add(key);
        }
    }

    // 花色限制：非万能牌每花色≤3张
    for (const suit of ['筒', '条', '万']) {
        if (suitCounts[suit] > 3) return false;
    }

    // 检查非万能数字牌是否符合浪牌间隔规则
    const bySuit = {};
    const numberCards = normal.filter(c => c.type === 'number');
    for (const card of numberCards) {
        if (!bySuit[card.suit]) bySuit[card.suit] = [];
        bySuit[card.suit].push(card.rank);
    }
    for (const [suit, ranks] of Object.entries(bySuit)) {
        if (!isLangGroup(ranks)) return false;
    }

    // 枚举癞子分配：每张癞子可分配到数字牌花色（同一花色最多补至3张）或风箭牌空位
    const wildSlots = []; // 可分配的位置
    for (const suit of ['筒', '条', '万']) {
        const remainingSuitSlots = 3 - suitCounts[suit];
        for (let s = 0; s < remainingSuitSlots; s++) {
            wildSlots.push({ type: 'number', suit });
        }
    }
    const windArrowTypes = ['风_东', '风_南', '风_西', '风_北', '箭_中', '箭_发', '箭_白'];
    for (const wa of windArrowTypes) {
        if (!windArrowSet.has(wa)) wildSlots.push({ type: 'windArrow', key: wa });
    }

    if (wildCount === 0) {
        return normal.length === 14;
    }

    // 递归枚举：wildIndex 张癞子，分配到 wildSlots 中不同位置
    // 癞子分配到数字牌时需要验证补位后间隔合规
    return tryLangWildAssign(bySuit, suitCounts, windArrowSet, wildSlots, wildCount, 0);
}

/**
 * 递归枚举癞子在浪牌中的分配方式
 */
function tryLangWildAssign(bySuit, suitCounts, windArrowSet, wildSlots, remaining, startIdx) {
    if (remaining === 0) {
        // 所有癞子分配完毕，验证数字牌间隔
        for (const [suit, ranks] of Object.entries(bySuit)) {
            if (ranks.length > 3) return false;
            if (!isLangGroup(ranks)) return false;
        }
        return true;
    }

    // 剩余空位不够分配
    if (startIdx >= wildSlots.length) return false;
    if (wildSlots.length - startIdx < remaining) return false;

    for (let i = startIdx; i < wildSlots.length; i++) {
        const slot = wildSlots[i];
        if (slot.type === 'number') {
            const suit = slot.suit;
            if (suitCounts[suit] >= 3) continue; // 花色已满
            // 枚举该花色可补的牌面（1-9），补后间隔必须合规
            const existing = bySuit[suit] || [];
            for (let rank = 1; rank <= 9; rank++) {
                if (existing.includes(rank)) continue; // 已有此牌面（浪牌不重复数字？允许，因为可能是同花色不同间隔）
                const testRanks = [...existing, rank].sort((a, b) => a - b);
                if (testRanks.length > 3) continue;
                if (!isLangGroup(testRanks)) continue;
                // 分配成功，递归
                const newBySuit = { ...bySuit };
                newBySuit[suit] = [...existing, rank];
                const newSuitCounts = { ...suitCounts };
                newSuitCounts[suit]++;
                if (tryLangWildAssign(newBySuit, newSuitCounts, windArrowSet, wildSlots, remaining - 1, i + 1)) {
                    return true;
                }
            }
        } else {
            // 分配到风箭牌空位
            if (tryLangWildAssign(bySuit, suitCounts, windArrowSet, wildSlots, remaining - 1, i + 1)) {
                return true;
            }
        }
    }
    return false;
}

/**
 * 检查一组数字牌是否符合浪牌间隔规则
 * 规则：同一花色任意两张牌之间相差至少3（不要求差是3的倍数）
 * 有效组合：1-4-7、2-5-8、1-4-9、1-5-9 等
 * 每种花色最多3张
 */
function isLangGroup(ranks) {
    if (ranks.length === 0) return true;
    if (ranks.length > 3) return false;

    // 任意两张牌之间相差至少3
    const sorted = [...ranks].sort((a, b) => a - b);
    for (let i = 1; i < sorted.length; i++) {
        if (sorted[i] - sorted[i - 1] < 3) return false;
    }
    return true;
}

/**
 * 检查常规胡法：setsNeeded组（顺子/刻子）+ 1对将
 * 含万能牌替代
 */
function isNormalHu(cards, wildCard, setsNeeded = 4) {
    if (cards.length !== setsNeeded * 3 + 2) return false;

    const { normal, wildCount } = analyzeHand(cards, wildCard);
    const counts = countCards(normal);

    // 尝试所有可能的将牌（对子），递归检查剩余牌能否组成合法组合
    const allKeys = Object.keys(counts);

    // 先尝试用非万能牌做将
    for (const key of allKeys) {
        if (counts[key] >= 2) {
            const newCounts = { ...counts };
            newCounts[key] -= 2;
            if (newCounts[key] === 0) delete newCounts[key];
            if (canFormSets(newCounts, wildCount, setsNeeded, new Set())) return true;
        }
    }

    // 尝试用万能牌做将（2张万能牌当一对）
    if (wildCount >= 2) {
        if (canFormSets(counts, wildCount - 2, setsNeeded, new Set())) return true;
    }

    // 1张万能牌+1张普通牌做将
    if (wildCount >= 1) {
        for (const key of allKeys) {
            if (counts[key] >= 1) {
                const newCounts = { ...counts };
                newCounts[key] -= 1;
                if (newCounts[key] === 0) delete newCounts[key];
                if (canFormSets(newCounts, wildCount - 1, setsNeeded, new Set())) return true;
            }
        }
    }

    return false;
}

function sortCardKeys(keys) {
    const suitOrder = { '筒': 0, '条': 1, '万': 2, '风': 3, '箭': 4 };
    return keys.sort((a, b) => {
        const pa = parseKey(a);
        const pb = parseKey(b);
        if (pa && pb) {
            const sa = suitOrder[pa.suit] ?? 9;
            const sb = suitOrder[pb.suit] ?? 9;
            if (sa !== sb) return sa - sb;
            if (pa.type === 'number' && pb.type === 'number') {
                return pa.rank - pb.rank;
            }
            return String(pa.rank).localeCompare(String(pb.rank));
        }
        return a.localeCompare(b);
    });
}

/**
 * 递归检查剩余牌是否能组成指定数量的合法组合（顺子/刻子），带记忆化剪枝
 * @param {Object} counts - 剩余牌计数 { key: count }
 * @param {number} wildCount - 剩余万能牌数量
 * @param {number} setsNeeded - 需要的组合数
 * @param {Set} failedMemo - 已验证失败的状态集合
 */
function canFormSets(counts, wildCount, setsNeeded, failedMemo = new Set()) {
    if (setsNeeded === 0) {
        const remaining = Object.values(counts).reduce((s, c) => s + c, 0);
        return remaining === 0 && wildCount === 0;
    }

    const keys = sortCardKeys(Object.keys(counts));
    if (keys.length === 0) {
        return wildCount === setsNeeded * 3;
    }

    const memoKey = keys.map(k => `${k}:${counts[k]}`).join(',') + `|${wildCount}|${setsNeeded}`;
    if (failedMemo.has(memoKey)) return false;

    const key = keys[0];
    const count = counts[key];

    // 尝试组成刻子（3张相同）
    if (count >= 3) {
        const newCounts = { ...counts };
        newCounts[key] -= 3;
        if (newCounts[key] === 0) delete newCounts[key];
        if (canFormSets(newCounts, wildCount, setsNeeded - 1, failedMemo)) return true;
    }

    // 尝试用万能牌补刻子（2普通+1万能）
    if (count >= 2 && wildCount >= 1) {
        const newCounts = { ...counts };
        newCounts[key] -= 2;
        if (newCounts[key] === 0) delete newCounts[key];
        if (canFormSets(newCounts, wildCount - 1, setsNeeded - 1, failedMemo)) return true;
    }

    // 尝试用万能牌补刻子（1普通+2万能）
    if (count >= 1 && wildCount >= 2) {
        const newCounts = { ...counts };
        newCounts[key] -= 1;
        if (newCounts[key] === 0) delete newCounts[key];
        if (canFormSets(newCounts, wildCount - 2, setsNeeded - 1, failedMemo)) return true;
    }

    // 尝试顺子（数字牌）
    const parsed = parseKey(key);
    if (parsed && parsed.type === 'number') {
        const suit = parsed.suit;
        const rank = parsed.rank;

        const shunziConfigs = [];
        if (rank <= 7) shunziConfigs.push([0, 1, 2]);
        if (rank >= 2 && rank <= 8) shunziConfigs.push([-1, 0, 1]);
        if (rank >= 3) shunziConfigs.push([-2, -1, 0]);

        for (const offsets of shunziConfigs) {
            const sKeys = offsets.map(o => `${suit}_${rank + o}`);
            let missing = 0;
            for (const k of sKeys) {
                if (!counts[k] || counts[k] <= 0) missing++;
            }

            if (missing <= wildCount) {
                const newCounts = { ...counts };
                for (const k of sKeys) {
                    if (newCounts[k] && newCounts[k] > 0) {
                        newCounts[k]--;
                        if (newCounts[k] === 0) delete newCounts[k];
                    }
                }
                if (canFormSets(newCounts, wildCount - missing, setsNeeded - 1, failedMemo)) return true;
            }
        }
    }

    failedMemo.add(memoKey);
    return false;
}

/**
 * 解析牌key
 */
function parseKey(key) {
    const parts = key.split('_');
    const suit = parts[0];
    const rankStr = parts[1];

    if (['筒', '条', '万'].includes(suit)) {
        return { type: 'number', suit, rank: parseInt(rankStr) };
    } else if (suit === '风') {
        return { type: 'wind', suit, rank: rankStr };
    } else if (suit === '箭') {
        return { type: 'arrow', suit, rank: rankStr };
    }
    return null;
}

/**
 * 计算胡牌得分
 * 得分 = 1(基础分) + "发"数量 × 1 + 暗杠数量 × 2
 */
function calculateScore(showedCards) {
    let score = 1; // 基础分
    if (showedCards) {
        // 每个"发"加1分
        score += (showedCards.fa || []).length;
        // 每个暗杠加2分
        score += (showedCards.gang || []).length * 2;
    }
    return score;
}

/**
 * 将胡牌手牌按牌型分组排序，用于展示
 * 返回分组的二维数组，每组是顺子/刻子/将牌
 */
function groupHuCards(hand, wildCard, gangList = []) {
    const gangCount = Array.isArray(gangList) ? gangList.length : (typeof gangList === 'number' ? gangList : 0);
    const expectedHandSize = 14 - gangCount * 3;
    if (!hand || hand.length !== expectedHandSize) return [hand || []];
    const cards = hand;
    const setsNeeded = 4 - gangCount;

    let zhongCount = 0;
    for (const card of cards) {
        if (isZhong(card)) zhongCount++;
    }

    const restoreOriginalCards = (groups) => {
        const byId = new Map(cards.map(c => [c.id, c]));
        return groups.map(g => g.map(c => (c._originalId && byId.has(c._originalId)) ? byId.get(c._originalId) : c));
    };

    const tryCards = (testCards) => {
        if (gangCount === 0) {
            const g = tryGroupQiDui(testCards, wildCard);
            if (g) return restoreOriginalCards(g);
        }
        const g2 = tryGroupNormal(testCards, wildCard, setsNeeded);
        if (g2) return restoreOriginalCards(g2);
        return null;
    };

    if (zhongCount === 0) {
        return tryCards(cards) || sortBySuit(cards);
    }

    // 枚举红中替换
    for (let asWild = 0; asWild <= zhongCount; asWild++) {
        const virtualCards = [];
        let za = 0;
        for (const card of cards) {
            if (isZhong(card)) {
                za++;
                if (za <= asWild && wildCard) {
                    virtualCards.push({ ...wildCard, id: card.id, _replacedByZhong: true, _originalId: card.id, _originalRank: '中' });
                } else {
                    virtualCards.push(card);
                }
            } else {
                virtualCards.push(card);
            }
        }
        const result = tryCards(virtualCards);
        if (result) return result;
    }
    return sortBySuit(cards);
}

/**
 * 尝试七对分组
 */
function tryGroupQiDui(cards, wildCard) {
    if (cards.length !== 14) return null;
    const { normal, wildCount } = analyzeHand(cards, wildCard);
    const counts = countCards(normal);
    let pairs = 0, singles = 0;
    for (const count of Object.values(counts)) {
        pairs += Math.floor(count / 2);
        singles += count % 2;
    }
    if (singles <= wildCount &&
        (wildCount - singles) % 2 === 0 &&
        (pairs + singles + (wildCount - singles) / 2 === 7) &&
        (pairs * 2 + singles + wildCount === 14)) {
        // 是七对：按对子分组
        const groups = [];
        const used = new Set();
        const takeByKey = (key, n) => {
            const picked = [];
            for (const c of cards) {
                if (picked.length >= n) break;
                if (!used.has(c.id) && !isWild(c, wildCard) && cardKey(c) === key) {
                    used.add(c.id);
                    picked.push(c);
                }
            }
            return picked;
        };
        const takeWild = () => {
            const w = cards.find(c => !used.has(c.id) && isWild(c, wildCard));
            if (w) used.add(w.id);
            return w || null;
        };

        for (const [key, count] of Object.entries(counts)) {
            const pairCount = Math.floor(count / 2);
            for (let i = 0; i < pairCount; i++) {
                groups.push(takeByKey(key, 2));
            }
            if (count % 2 === 1) {
                const one = takeByKey(key, 1);
                const w = takeWild();
                if (one.length === 1 && w) {
                    groups.push([one[0], w]);
                }
            }
        }
        // 剩余癞子自组对
        let w1 = takeWild();
        let w2 = takeWild();
        while (w1 && w2) {
            groups.push([w1, w2]);
            w1 = takeWild();
            w2 = takeWild();
        }
        return groups.length === 7 ? groups : null;
    }
    return null;
}

/**
 * 将分组计划实体化为真实手牌对象（严格消耗不重复）
 */
function materializeHuPlan(cards, wildCard, planGroups) {
    const used = new Set();
    const takeNormal = (key) => {
        const c = cards.find(card => !used.has(card.id) && !isWild(card, wildCard) && cardKey(card) === key);
        if (c) used.add(c.id);
        return c || null;
    };
    const takeWild = () => {
        const w = cards.find(card => !used.has(card.id) && isWild(card, wildCard));
        if (w) used.add(w.id);
        return w || null;
    };

    const groups = [];
    for (const spec of planGroups) {
        const g = [];
        for (const key of spec.keys) {
            const c = takeNormal(key);
            if (c) g.push(c);
        }
        for (let i = 0; i < (spec.wildUsed || 0); i++) {
            const w = takeWild();
            if (w) g.push(w);
        }
        groups.push(g);
    }
    return groups;
}

/**
 * 尝试常规胡分组（面子+将牌）
 */
function tryGroupNormal(cards, wildCard, setsNeeded = 4) {
    if (cards.length !== setsNeeded * 3 + 2) return null;
    const { normal, wildCount } = analyzeHand(cards, wildCard);
    const counts = countCards(normal);
    const allKeys = sortCardKeys(Object.keys(counts));

    // 尝试用非万能牌做将
    for (const key of allKeys) {
        if (counts[key] >= 2) {
            const newCounts = { ...counts };
            newCounts[key] -= 2;
            if (newCounts[key] === 0) delete newCounts[key];
            const plan = tryFormSetsPlan(newCounts, wildCount, setsNeeded, new Set());
            if (plan) {
                return materializeHuPlan(cards, wildCard, [...plan, { keys: [key, key], wildUsed: 0 }]);
            }
        }
    }
    // 用万能牌做将
    if (wildCount >= 2) {
        const plan = tryFormSetsPlan(counts, wildCount - 2, setsNeeded, new Set());
        if (plan) {
            return materializeHuPlan(cards, wildCard, [...plan, { keys: [], wildUsed: 2 }]);
        }
    }
    // 1张万能+1张普通
    if (wildCount >= 1) {
        for (const key of allKeys) {
            if (counts[key] >= 1) {
                const newCounts = { ...counts };
                newCounts[key] -= 1;
                if (newCounts[key] === 0) delete newCounts[key];
                const plan = tryFormSetsPlan(newCounts, wildCount - 1, setsNeeded, new Set());
                if (plan) {
                    return materializeHuPlan(cards, wildCard, [...plan, { keys: [key], wildUsed: 1 }]);
                }
            }
        }
    }
    return null;
}

/**
 * 递归拆分面子，返回分组计划 [{ keys: [...], wildUsed: n }, ...]
 */
function tryFormSetsPlan(counts, wildCount, setsNeeded, failedMemo = new Set()) {
    if (setsNeeded === 0) {
        const remaining = Object.values(counts).reduce((s, c) => s + c, 0);
        return (remaining === 0 && wildCount === 0) ? [] : null;
    }

    const keys = sortCardKeys(Object.keys(counts));
    if (keys.length === 0) {
        if (wildCount === setsNeeded * 3) {
            const result = [];
            for (let i = 0; i < setsNeeded; i++) result.push({ keys: [], wildUsed: 3 });
            return result;
        }
        return null;
    }

    const memoKey = keys.map(k => `${k}:${counts[k]}`).join(',') + `|${wildCount}|${setsNeeded}`;
    if (failedMemo.has(memoKey)) return null;

    const key = keys[0];
    const count = counts[key];
    const parsed = parseKey(key);

    // 尝试刻子
    if (count >= 3) {
        const nc = { ...counts };
        nc[key] -= 3;
        if (nc[key] === 0) delete nc[key];
        const sub = tryFormSetsPlan(nc, wildCount, setsNeeded - 1, failedMemo);
        if (sub) return [{ keys: [key, key, key], wildUsed: 0 }, ...sub];
    }

    // 2张+1癞子=刻子
    if (count >= 2 && wildCount >= 1) {
        const nc = { ...counts };
        nc[key] -= 2;
        if (nc[key] === 0) delete nc[key];
        const sub = tryFormSetsPlan(nc, wildCount - 1, setsNeeded - 1, failedMemo);
        if (sub) return [{ keys: [key, key], wildUsed: 1 }, ...sub];
    }

    // 1张+2癞子=刻子
    if (count >= 1 && wildCount >= 2) {
        const nc = { ...counts };
        nc[key] -= 1;
        if (nc[key] === 0) delete nc[key];
        const sub = tryFormSetsPlan(nc, wildCount - 2, setsNeeded - 1, failedMemo);
        if (sub) return [{ keys: [key], wildUsed: 2 }, ...sub];
    }

    // 顺子（数字牌）
    if (parsed && parsed.type === 'number') {
        const suit = parsed.suit;
        const rank = parsed.rank;
        const positions = [
            [rank, rank + 1, rank + 2],
            [rank - 1, rank, rank + 1],
            [rank - 2, rank - 1, rank]
        ];
        for (const pos of positions) {
            if (pos.some(r => r < 1 || r > 9)) continue;
            const sKeys = pos.map(r => `${suit}_${r}`);
            let missing = 0;
            const usedKeys = [];
            const nc = { ...counts };
            for (const sk of sKeys) {
                if (nc[sk] && nc[sk] > 0) {
                    nc[sk]--;
                    if (nc[sk] === 0) delete nc[sk];
                    usedKeys.push(sk);
                } else {
                    missing++;
                }
            }
            if (missing <= wildCount) {
                const sub = tryFormSetsPlan(nc, wildCount - missing, setsNeeded - 1, failedMemo);
                if (sub) {
                    return [{ keys: usedKeys, wildUsed: missing }, ...sub];
                }
            }
        }
    }

    failedMemo.add(memoKey);
    return null;
}

/**
 * 按花色排序
 */
function sortBySuit(cards) {
    const suitOrder = { '筒': 1, '条': 2, '万': 3, '风': 4, '箭': 5 };
    const sorted = [...cards].sort((a, b) => {
        const sa = suitOrder[a.suit] || 9;
        const sb = suitOrder[b.suit] || 9;
        if (sa !== sb) return sa - sb;
        const ra = typeof a.rank === 'number' ? a.rank : 0;
        const rb = typeof b.rank === 'number' ? b.rank : 0;
        return ra - rb;
    });
    return [sorted];
}

// 导出
module.exports = { GameTable, createDeck, shuffle, canHu, calculateScore, groupHuCards };
