package com.example.mahjong;

import org.json.JSONArray;
import org.json.JSONObject;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * 桐城自摸麻将胡牌与牌面规则引擎（与 majiang-server.js 保持一致）
 * 支持：常规胡（4面子+1将，含暗杠锁定）、七对、幺牌、浪牌、万能牌（癞子）及红中双身份。
 */
public class MahjongHuEngine {

    public static class Card {
        public final String suit; // 筒/条/万/风/箭
        public final String rank; // "1".."9" 或 东/南/西/北/中/发/白
        public final String type; // number / wind / arrow
        public final String id;
        public final boolean replacedByZhong;

        public Card(String suit, String rank, String type, String id) {
            this(suit, rank, type, id, false);
        }

        public Card(String suit, String rank, String type, String id, boolean replacedByZhong) {
            this.suit = suit;
            this.rank = rank;
            this.type = type;
            this.id = id;
            this.replacedByZhong = replacedByZhong;
        }

        public int rankInt() {
            if (!"number".equals(type)) return 0;
            try { return Integer.parseInt(rank); } catch (Exception e) { return 0; }
        }

        public String key() {
            return suit + "_" + rank;
        }

        public JSONObject toJson() {
            JSONObject o = new JSONObject();
            try {
                o.put("suit", suit);
                if ("number".equals(type)) {
                    o.put("rank", rankInt());
                } else {
                    o.put("rank", rank);
                }
                o.put("type", type);
                o.put("id", id);
            } catch (Exception ignored) {}
            return o;
        }
    }

    public static List<Card> createDeck() {
        List<Card> deck = new ArrayList<>(136);
        String[] suits = {"筒", "条", "万"};
        for (String suit : suits) {
            for (int r = 1; r <= 9; r++) {
                for (int i = 0; i < 4; i++) {
                    deck.add(new Card(suit, String.valueOf(r), "number", suit + r + "_" + i));
                }
            }
        }
        String[] winds = {"东", "南", "西", "北"};
        for (String w : winds) {
            for (int i = 0; i < 4; i++) {
                deck.add(new Card("风", w, "wind", "风" + w + "_" + i));
            }
        }
        String[] arrows = {"中", "发", "白"};
        for (String a : arrows) {
            for (int i = 0; i < 4; i++) {
                deck.add(new Card("箭", a, "arrow", "箭" + a + "_" + i));
            }
        }
        return deck;
    }

    public static Card determineWildFromShown(Card shown) {
        if ("number".equals(shown.type)) {
            int nextRank = (shown.rankInt() % 9) + 1;
            return new Card(shown.suit, String.valueOf(nextRank), "number", "wild");
        } else if ("wind".equals(shown.type)) {
            String[] winds = {"东", "南", "西", "北"};
            int idx = Arrays.asList(winds).indexOf(shown.rank);
            String next = winds[(idx + 1) % 4];
            return new Card("风", next, "wind", "wild");
        } else {
            String[] arrows = {"中", "发", "白"};
            int idx = Arrays.asList(arrows).indexOf(shown.rank);
            String next = arrows[(idx + 1) % 3];
            return new Card("箭", next, "arrow", "wild");
        }
    }

    public static boolean isWild(Card card, Card wild) {
        if (card == null || wild == null || card.replacedByZhong) return false;
        return card.type.equals(wild.type) && card.suit.equals(wild.suit) && card.rank.equals(wild.rank);
    }

    public static boolean isZhong(Card card) {
        return card != null && "arrow".equals(card.type) && "中".equals(card.rank);
    }

    public static boolean isYao(Card card) {
        if (card == null) return false;
        if ("number".equals(card.type)) {
            int r = card.rankInt();
            return r == 1 || r == 9;
        }
        return "wind".equals(card.type) || "arrow".equals(card.type);
    }

    public static int calculateScore(int faCount, int gangCount) {
        return 1 + faCount + gangCount * 2;
    }

    public static boolean canHu(List<Card> hand, Card wildCard, List<List<Card>> gangList) {
        int gangCount = gangList != null ? gangList.size() : 0;
        int expectedSize = 14 - gangCount * 3;
        if (hand == null || expectedSize < 2 || hand.size() != expectedSize) return false;

        int setsNeeded = 4 - gangCount;
        boolean gangsAllYao = true;
        if (gangList != null) {
            for (List<Card> g : gangList) {
                if (g == null || g.isEmpty() || !isYao(g.get(0))) {
                    gangsAllYao = false;
                    break;
                }
            }
        }

        int zhongCount = 0;
        for (Card c : hand) {
            if (isZhong(c)) zhongCount++;
        }

        for (int asWild = 0; asWild <= zhongCount; asWild++) {
            List<Card> variant = new ArrayList<>(hand.size());
            int seen = 0;
            for (Card c : hand) {
                if (isZhong(c)) {
                    seen++;
                    if (seen <= asWild && wildCard != null) {
                        variant.add(new Card(wildCard.suit, wildCard.rank, wildCard.type, c.id, true));
                    } else {
                        variant.add(c);
                    }
                } else {
                    variant.add(c);
                }
            }
            if (gangsAllYao && isYaoPaiHu(variant, wildCard, expectedSize)) return true;
            if (gangCount == 0) {
                if (isLangPaiHu(variant, wildCard)) return true;
                if (isQiDuiHu(variant, wildCard)) return true;
            }
            if (isNormalHu(variant, wildCard, setsNeeded)) return true;
        }
        return false;
    }

    private static boolean isYaoPaiHu(List<Card> cards, Card wildCard, int expectedLen) {
        if (cards.size() != expectedLen) return false;
        for (Card c : cards) {
            if (!isWild(c, wildCard) && !isYao(c)) return false;
        }
        return true;
    }

    private static boolean isQiDuiHu(List<Card> cards, Card wildCard) {
        if (cards.size() != 14) return false;
        Map<String, Integer> counts = new HashMap<>();
        int wildCount = 0;
        for (Card c : cards) {
            if (isWild(c, wildCard)) wildCount++;
            else counts.put(c.key(), counts.getOrDefault(c.key(), 0) + 1);
        }
        int pairs = 0, singles = 0;
        for (int cnt : counts.values()) {
            pairs += cnt / 2;
            singles += cnt % 2;
        }
        return singles <= wildCount &&
                (wildCount - singles) % 2 == 0 &&
                (pairs + singles + (wildCount - singles) / 2 == 7) &&
                (pairs * 2 + singles + wildCount == 14);
    }

    private static boolean isLangPaiHu(List<Card> cards, Card wildCard) {
        if (cards.size() != 14) return false;
        Map<String, List<Integer>> bySuit = new HashMap<>();
        bySuit.put("筒", new ArrayList<>());
        bySuit.put("条", new ArrayList<>());
        bySuit.put("万", new ArrayList<>());
        Set<String> windArrows = new HashSet<>();
        int wildCount = 0;
        for (Card c : cards) {
            if (isWild(c, wildCard)) {
                wildCount++;
            } else if ("number".equals(c.type)) {
                List<Integer> list = bySuit.get(c.suit);
                if (list == null) return false;
                list.add(c.rankInt());
                if (list.size() > 3) return false;
            } else {
                String k = c.key();
                if (!windArrows.add(k)) return false;
            }
        }
        for (List<Integer> ranks : bySuit.values()) {
            if (!isLangGroup(ranks)) return false;
        }
        int maxNumberSlots = (3 - bySuit.get("筒").size()) + (3 - bySuit.get("条").size()) + (3 - bySuit.get("万").size());
        int maxWaSlots = 7 - windArrows.size();
        return wildCount <= maxNumberSlots + maxWaSlots;
    }

    private static boolean isLangGroup(List<Integer> ranks) {
        if (ranks.size() <= 1) return true;
        if (ranks.size() > 3) return false;
        List<Integer> sorted = new ArrayList<>(ranks);
        Collections.sort(sorted);
        for (int i = 1; i < sorted.size(); i++) {
            if (sorted.get(i) - sorted.get(i - 1) < 3) return false;
        }
        return true;
    }

    private static boolean isNormalHu(List<Card> cards, Card wildCard, int setsNeeded) {
        if (cards.size() != setsNeeded * 3 + 2) return false;
        Map<String, Integer> counts = new HashMap<>();
        int wildCount = 0;
        for (Card c : cards) {
            if (isWild(c, wildCard)) wildCount++;
            else counts.put(c.key(), counts.getOrDefault(c.key(), 0) + 1);
        }
        List<String> keys = new ArrayList<>(counts.keySet());
        for (String key : keys) {
            if (counts.get(key) >= 2) {
                Map<String, Integer> nc = new HashMap<>(counts);
                decKey(nc, key, 2);
                if (canFormSets(nc, wildCount, setsNeeded, new HashSet<>())) return true;
            }
        }
        if (wildCount >= 2 && canFormSets(counts, wildCount - 2, setsNeeded, new HashSet<>())) return true;
        if (wildCount >= 1) {
            for (String key : keys) {
                if (counts.get(key) >= 1) {
                    Map<String, Integer> nc = new HashMap<>(counts);
                    decKey(nc, key, 1);
                    if (canFormSets(nc, wildCount - 1, setsNeeded, new HashSet<>())) return true;
                }
            }
        }
        return false;
    }

    private static void decKey(Map<String, Integer> map, String key, int delta) {
        int left = map.getOrDefault(key, 0) - delta;
        if (left <= 0) map.remove(key);
        else map.put(key, left);
    }

    private static boolean canFormSets(Map<String, Integer> counts, int wildCount, int setsNeeded, Set<String> failed) {
        if (setsNeeded == 0) {
            return counts.isEmpty() && wildCount == 0;
        }
        if (counts.isEmpty()) {
            return wildCount == setsNeeded * 3;
        }
        List<String> keys = new ArrayList<>(counts.keySet());
        Collections.sort(keys);
        StringBuilder sb = new StringBuilder();
        for (String k : keys) sb.append(k).append(':').append(counts.get(k)).append(',');
        sb.append('|').append(wildCount).append('|').append(setsNeeded);
        String memoKey = sb.toString();
        if (failed.contains(memoKey)) return false;

        String key = keys.get(0);
        int cnt = counts.get(key);

        if (cnt >= 3) {
            Map<String, Integer> nc = new HashMap<>(counts);
            decKey(nc, key, 3);
            if (canFormSets(nc, wildCount, setsNeeded - 1, failed)) return true;
        }
        if (cnt >= 2 && wildCount >= 1) {
            Map<String, Integer> nc = new HashMap<>(counts);
            decKey(nc, key, 2);
            if (canFormSets(nc, wildCount - 1, setsNeeded - 1, failed)) return true;
        }
        if (cnt >= 1 && wildCount >= 2) {
            Map<String, Integer> nc = new HashMap<>(counts);
            decKey(nc, key, 1);
            if (canFormSets(nc, wildCount - 2, setsNeeded - 1, failed)) return true;
        }

        String[] parts = key.split("_");
        if (parts.length == 2 && ("筒".equals(parts[0]) || "条".equals(parts[0]) || "万".equals(parts[0]))) {
            String suit = parts[0];
            int rank = Integer.parseInt(parts[1]);
            int[][] offsetsList = {{0, 1, 2}, {-1, 0, 1}, {-2, -1, 0}};
            for (int[] off : offsetsList) {
                int r0 = rank + off[0], r1 = rank + off[1], r2 = rank + off[2];
                if (r0 < 1 || r2 > 9) continue;
                String[] sk = {suit + "_" + r0, suit + "_" + r1, suit + "_" + r2};
                int missing = 0;
                for (String s : sk) {
                    if (counts.getOrDefault(s, 0) <= 0) missing++;
                }
                if (missing <= wildCount) {
                    Map<String, Integer> nc = new HashMap<>(counts);
                    for (String s : sk) {
                        if (nc.getOrDefault(s, 0) > 0) decKey(nc, s, 1);
                    }
                    if (canFormSets(nc, wildCount - missing, setsNeeded - 1, failed)) return true;
                }
            }
        }

        failed.add(memoKey);
        return false;
    }

    public static JSONArray cardsToJsonArray(List<Card> cards) {
        JSONArray arr = new JSONArray();
        if (cards != null) {
            for (Card c : cards) arr.put(c.toJson());
        }
        return arr;
    }
}
