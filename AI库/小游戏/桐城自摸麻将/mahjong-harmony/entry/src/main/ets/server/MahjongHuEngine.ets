/**
 * 桐城自摸麻将 ArkTS 胡牌与牌面规则引擎
 * 与 PC (majiang-server.js) 及 安卓 (MahjongHuEngine.java) 规则完全一致。
 */
export interface MahjongCard {
  suit: string; // 筒/条/万/风/箭
  rank: number | string;
  type: 'number' | 'wind' | 'arrow';
  id: string;
  _replacedByZhong?: boolean;
}

export function createDeck(): MahjongCard[] {
  const deck: MahjongCard[] = [];
  const suits = ['筒', '条', '万'];
  for (const suit of suits) {
    for (let rank = 1; rank <= 9; rank++) {
      for (let i = 0; i < 4; i++) {
        deck.push({ suit, rank, type: 'number', id: `${suit}${rank}_${i}` });
      }
    }
  }
  const winds = ['东', '南', '西', '北'];
  for (const w of winds) {
    for (let i = 0; i < 4; i++) {
      deck.push({ suit: '风', rank: w, type: 'wind', id: `风${w}_${i}` });
    }
  }
  const arrows = ['中', '发', '白'];
  for (const a of arrows) {
    for (let i = 0; i < 4; i++) {
      deck.push({ suit: '箭', rank: a, type: 'arrow', id: `箭${a}_${i}` });
    }
  }
  return deck;
}

export function determineWildFromShown(shown: MahjongCard): MahjongCard {
  if (shown.type === 'number') {
    const nextRank = (Number(shown.rank) % 9) + 1;
    return { suit: shown.suit, rank: nextRank, type: 'number', id: 'wild' };
  }
  if (shown.type === 'wind') {
    const winds = ['东', '南', '西', '北'];
    const idx = winds.indexOf(String(shown.rank));
    return { suit: '风', rank: winds[(idx + 1) % 4], type: 'wind', id: 'wild' };
  }
  const arrows = ['中', '发', '白'];
  const idx = arrows.indexOf(String(shown.rank));
  return { suit: '箭', rank: arrows[(idx + 1) % 3], type: 'arrow', id: 'wild' };
}

export function isWild(card: MahjongCard, wildCard: MahjongCard | null): boolean {
  if (!wildCard || card._replacedByZhong) return false;
  return card.type === wildCard.type && card.suit === wildCard.suit && String(card.rank) === String(wildCard.rank);
}

export function isZhong(card: MahjongCard): boolean {
  return card.type === 'arrow' && card.rank === '中';
}

export function isYao(card: MahjongCard): boolean {
  if (card.type === 'number') return Number(card.rank) === 1 || Number(card.rank) === 9;
  return card.type === 'wind' || card.type === 'arrow';
}

export function cardKey(card: MahjongCard): string {
  return `${card.suit}_${card.rank}`;
}

export function calculateScore(faCount: number, gangCount: number): number {
  return 1 + faCount + gangCount * 2;
}

export function canHu(hand: MahjongCard[], wildCard: MahjongCard | null, gangList: MahjongCard[][] = []): boolean {
  const gangCount = gangList.length;
  const expectedSize = 14 - gangCount * 3;
  if (!hand || expectedSize < 2 || hand.length !== expectedSize) return false;

  const setsNeeded = 4 - gangCount;
  const gangsAllYao = gangList.every((g) => g.length > 0 && isYao(g[0]));

  let zhongCount = 0;
  for (const c of hand) {
    if (isZhong(c)) zhongCount++;
  }

  for (let asWild = 0; asWild <= zhongCount; asWild++) {
    const variant: MahjongCard[] = [];
    let seen = 0;
    for (const c of hand) {
      if (isZhong(c)) {
        seen++;
        if (seen <= asWild && wildCard) {
          variant.push({ suit: wildCard.suit, rank: wildCard.rank, type: wildCard.type, id: c.id, _replacedByZhong: true });
        } else {
          variant.push(c);
        }
      } else {
        variant.push(c);
      }
    }
    if (gangsAllYao && isYaoPaiHu(variant, wildCard, expectedSize)) return true;
    if (gangCount === 0) {
      if (isLangPaiHu(variant, wildCard)) return true;
      if (isQiDuiHu(variant, wildCard)) return true;
    }
    if (isNormalHu(variant, wildCard, setsNeeded)) return true;
  }
  return false;
}

function isYaoPaiHu(cards: MahjongCard[], wildCard: MahjongCard | null, expectedLen: number): boolean {
  if (cards.length !== expectedLen) return false;
  for (const c of cards) {
    if (!isWild(c, wildCard) && !isYao(c)) return false;
  }
  return true;
}

function isQiDuiHu(cards: MahjongCard[], wildCard: MahjongCard | null): boolean {
  if (cards.length !== 14) return false;
  const counts = new Map<string, number>();
  let wildCount = 0;
  for (const c of cards) {
    if (isWild(c, wildCard)) wildCount++;
    else counts.set(cardKey(c), (counts.get(cardKey(c)) || 0) + 1);
  }
  let pairs = 0;
  let singles = 0;
  counts.forEach((cnt) => {
    pairs += Math.floor(cnt / 2);
    singles += cnt % 2;
  });
  return singles <= wildCount &&
    (wildCount - singles) % 2 === 0 &&
    (pairs + singles + (wildCount - singles) / 2 === 7) &&
    (pairs * 2 + singles + wildCount === 14);
}

function isLangPaiHu(cards: MahjongCard[], wildCard: MahjongCard | null): boolean {
  if (cards.length !== 14) return false;
  const bySuit = new Map<string, number[]>([['筒', []], ['条', []], ['万', []]]);
  const waSet = new Set<string>();
  let wildCount = 0;
  for (const c of cards) {
    if (isWild(c, wildCard)) {
      wildCount++;
    } else if (c.type === 'number') {
      const list = bySuit.get(c.suit);
      if (!list) return false;
      list.push(Number(c.rank));
      if (list.length > 3) return false;
    } else {
      const k = cardKey(c);
      if (waSet.has(k)) return false;
      waSet.add(k);
    }
  }
  let valid = true;
  bySuit.forEach((ranks) => {
    const s = [...ranks].sort((a, b) => a - b);
    for (let i = 1; i < s.length; i++) {
      if (s[i] - s[i - 1] < 3) valid = false;
    }
  });
  if (!valid) return false;
  const remainNum = (3 - (bySuit.get('筒')?.length || 0)) + (3 - (bySuit.get('条')?.length || 0)) + (3 - (bySuit.get('万')?.length || 0));
  const remainWa = 7 - waSet.size;
  return wildCount <= remainNum + remainWa;
}

function isNormalHu(cards: MahjongCard[], wildCard: MahjongCard | null, setsNeeded: number): boolean {
  if (cards.length !== setsNeeded * 3 + 2) return false;
  const counts = new Map<string, number>();
  let wildCount = 0;
  for (const c of cards) {
    if (isWild(c, wildCard)) wildCount++;
    else counts.set(cardKey(c), (counts.get(cardKey(c)) || 0) + 1);
  }
  const keys = Array.from(counts.keys());
  for (const k of keys) {
    if ((counts.get(k) || 0) >= 2) {
      const nc = new Map(counts);
      decKey(nc, k, 2);
      if (canFormSets(nc, wildCount, setsNeeded, new Set())) return true;
    }
  }
  if (wildCount >= 2 && canFormSets(counts, wildCount - 2, setsNeeded, new Set())) return true;
  if (wildCount >= 1) {
    for (const k of keys) {
      if ((counts.get(k) || 0) >= 1) {
        const nc = new Map(counts);
        decKey(nc, k, 1);
        if (canFormSets(nc, wildCount - 1, setsNeeded, new Set())) return true;
      }
    }
  }
  return false;
}

function decKey(map: Map<string, number>, key: string, delta: number): void {
  const left = (map.get(key) || 0) - delta;
  if (left <= 0) map.delete(key);
  else map.set(key, left);
}

function canFormSets(counts: Map<string, number>, wildCount: number, setsNeeded: number, failed: Set<string>): boolean {
  if (setsNeeded === 0) return counts.size === 0 && wildCount === 0;
  if (counts.size === 0) return wildCount === setsNeeded * 3;

  const keys = Array.from(counts.keys()).sort();
  const memoKey = keys.map((k) => `${k}:${counts.get(k)}`).join(',') + `|${wildCount}|${setsNeeded}`;
  if (failed.has(memoKey)) return false;

  const key = keys[0];
  const cnt = counts.get(key) || 0;

  if (cnt >= 3) {
    const nc = new Map(counts);
    decKey(nc, key, 3);
    if (canFormSets(nc, wildCount, setsNeeded - 1, failed)) return true;
  }
  if (cnt >= 2 && wildCount >= 1) {
    const nc = new Map(counts);
    decKey(nc, key, 2);
    if (canFormSets(nc, wildCount - 1, setsNeeded - 1, failed)) return true;
  }
  if (cnt >= 1 && wildCount >= 2) {
    const nc = new Map(counts);
    decKey(nc, key, 1);
    if (canFormSets(nc, wildCount - 2, setsNeeded - 1, failed)) return true;
  }

  const parts = key.split('_');
  if (parts.length === 2 && (parts[0] === '筒' || parts[0] === '条' || parts[0] === '万')) {
    const suit = parts[0];
    const rank = parseInt(parts[1], 10);
    const offsets: number[][] = [[0, 1, 2], [-1, 0, 1], [-2, -1, 0]];
    for (const off of offsets) {
      const r0 = rank + off[0];
      const r1 = rank + off[1];
      const r2 = rank + off[2];
      if (r0 < 1 || r2 > 9) continue;
      const sk = [`${suit}_${r0}`, `${suit}_${r1}`, `${suit}_${r2}`];
      let missing = 0;
      for (const s of sk) {
        if ((counts.get(s) || 0) <= 0) missing++;
      }
      if (missing <= wildCount) {
        const nc = new Map(counts);
        for (const s of sk) {
          if ((nc.get(s) || 0) > 0) decKey(nc, s, 1);
        }
        if (canFormSets(nc, wildCount - missing, setsNeeded - 1, failed)) return true;
      }
    }
  }

  failed.add(memoKey);
  return false;
}
