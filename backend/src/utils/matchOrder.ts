import { BALANCES, ORDERBOOK, type BalanceRecord } from "../state";
import type { MemoryOrder } from "../types/order";
import { getAssetScale, remainingBidLock, roundQuote, formatPrice, formatQuantity, formatInr } from "./precision";

export interface MatchFillRecord {
    buyOrderId: string;
    sellOrderId: string;
    price: bigint;
    quantity: bigint;
}

export interface MatchResult {
    status: MemoryOrder["status"];
    filledQuantity: bigint;
    fills: { price: bigint; quantity: bigint }[];
    fillRecords: MatchFillRecord[];
    counterPartyOrders: MemoryOrder[];
    counterPartyUserIds: string[];
    actualQuote: bigint;
    refundQuote: bigint;
}

export interface JsonMatchResult {
    status: MemoryOrder["status"];
    filledQuantity: number;
    fills: { price: number; quantity: number }[];
    actualQuote: number;
    refundQuote: number;
}

export function serializeMatchResultToJson(result: MatchResult, symbol: string): JsonMatchResult {
    return {
        status: result.status,
        filledQuantity: formatQuantity(result.filledQuantity, symbol),
        fills: result.fills.map(f => ({
            price: formatPrice(f.price),
            quantity: formatQuantity(f.quantity, symbol),
        })),
        actualQuote: formatInr(result.actualQuote),
        refundQuote: formatInr(result.refundQuote),
    };
}

export function matchOrder(order: MemoryOrder, _stockId: string): MatchResult {
    const { symbol, side, type } = order;
    const firm = ORDERBOOK[symbol];
    if (!firm) throw new Error(`Missing order book for ${symbol}`);

    const buying = side === "BUY";
    const opposite = buying ? firm.asks : firm.bids;
    const levels = buying ? opposite.entries() : opposite.entriesReversed();
    const fills: MatchResult["fills"] = [];
    const fillRecords: MatchFillRecord[] = [];
    const makers = new Map<MemoryOrder, MemoryOrder>();
    const consumed = new Map<bigint, number>();
    const balances = new Map<BalanceRecord, BalanceRecord>();
    const incoming = { ...order };
    let actualQuote = 0n;
    let refundQuote = 0n;

    // Stage changes so a failed check on a later level cannot leave earlier fills applied.
    function balance(userId: string, asset: string) {
        const original = BALANCES[userId]?.[asset];
        if (!original) throw new Error(`Missing ${asset} balance for ${userId}`);
        let draft = balances.get(original);
        if (!draft) {
            draft = { ...original };
            balances.set(original, draft);
        }
        return draft;
    }

    function checkReservation(bid: MemoryOrder) {
        const locked = bid.lockedQuoteAmount;
        if (locked === undefined || locked < 0n || locked > balance(bid.userId, "INR").locked) {
            throw new Error(`Invalid INR reservation for ${bid.id}`);
        }
        return locked;
    }

    let budget = 0n;
    if (buying) {
        const locked = checkReservation(incoming);
        if (type === "MARKET") budget = locked * 10n ** BigInt(getAssetScale(symbol).decimals);
    } else if (balance(order.userId, symbol).locked < order.quantity - order.filledQuantity) {
        throw new Error(`Insufficient locked ${symbol} for ${order.id}`);
    }

    // Keep the tree unchanged throughout traversal. Each price level is FIFO.
    sweep: for (const [price, queue] of levels) {
        if (type === "LIMIT" && (buying ? price > order.price! : price < order.price!)) break;
        for (const resting of queue) {
            const maker = { ...resting };
            const buy = buying ? incoming : maker;
            const sell = buying ? maker : incoming;
            const buyLeft = buy.quantity - buy.filledQuantity;
            const sellLeft = sell.quantity - sell.filledQuantity;
            let quantity = buyLeft < sellLeft ? buyLeft : sellLeft;

            const spent = buy.filledQuoteNumerator ?? 0n;
            const paid = roundQuote(spent, symbol);
            const locked = checkReservation(buy);
            if (buy.type === "MARKET") {
                // Cap exact notional before rounding. Other orders share this user's INR ledger.
                const affordable = (budget - spent) / price;
                if (affordable <= 0n) break sweep;
                if (quantity > affordable) quantity = affordable;
            }

            const nextSpent = spent + quantity * price;
            const quote = roundQuote(nextSpent, symbol) - paid;
            const sellerStock = balance(sell.userId, symbol);
            if (quantity <= 0n || sellerStock.locked < quantity || quote > locked) {
                throw new Error(`Invalid settlement for ${buy.id} and ${sell.id}`);
            }

            balance(buy.userId, "INR").locked -= quote;
            balance(buy.userId, symbol).available += quantity;
            sellerStock.locked -= quantity;
            balance(sell.userId, "INR").available += quote;
            buy.filledQuoteNumerator = nextSpent;
            buy.lockedQuoteAmount = locked - quote;
            buy.filledQuantity += quantity;
            sell.filledQuantity += quantity;
            actualQuote += quote;

            maker.status = maker.filledQuantity === maker.quantity ? "FILLED" : "PARTIALLY_FILLED";
            if (maker.status === "FILLED") consumed.set(price, (consumed.get(price) ?? 0) + 1);
            if (!buying && maker.status === "FILLED") {
                const surplus = maker.lockedQuoteAmount!;
                const inr = balance(maker.userId, "INR");
                inr.locked -= surplus;
                inr.available += surplus;
                maker.lockedQuoteAmount = undefined;
            }

            makers.set(resting, maker);
            fills.push({ price, quantity });
            fillRecords.push({ buyOrderId: buy.id, sellOrderId: sell.id, price, quantity });
            if (incoming.filledQuantity === order.quantity || maker.status !== "FILLED") break sweep;
        }
    }

    const remaining = incoming.quantity - incoming.filledQuantity;
    const rest = type === "LIMIT" && remaining > 0n;
    if (buying) {
        const needed = rest
            ? remainingBidLock(incoming.filledQuoteNumerator ?? 0n, remaining, order.price!, symbol)
            : 0n;
        refundQuote = incoming.lockedQuoteAmount! - needed;
        if (refundQuote < 0n) throw new Error(`Underfunded bid ${order.id}`);
        const inr = balance(order.userId, "INR");
        inr.locked -= refundQuote;
        inr.available += refundQuote;
        incoming.lockedQuoteAmount = rest ? needed : undefined;
    } else if (type === "MARKET" && remaining > 0n) {
        const stock = balance(order.userId, symbol);
        stock.locked -= remaining;
        stock.available += remaining;
    }

    incoming.status = rest
        ? (incoming.filledQuantity > 0n ? "PARTIALLY_FILLED" : "PENDING")
        : (incoming.filledQuantity > 0n ? "FILLED" : "CANCELLED");

    for (const draft of balances.values()) {
        if (draft.locked < 0n || draft.available < 0n) throw new Error(`Negative balance: ${draft.balanceId}`);
    }

    for (const [original, draft] of balances) Object.assign(original, draft);
    for (const [original, draft] of makers) Object.assign(original, draft);
    for (const [price, count] of consumed) {
        const queue = opposite.get(price)!;
        if (count === queue.length) opposite.delete(price);
        else queue.splice(0, count);
    }
    Object.assign(order, incoming);
    if (rest) {
        const book = buying ? firm.bids : firm.asks;
        const queue = book.get(order.price!);
        if (queue) queue.push(order);
        else book.set(order.price!, [order]);
    }

    const counterPartyOrders = Array.from(makers.keys());
    return {
        status: order.status,
        filledQuantity: order.filledQuantity,
        fills,
        fillRecords,
        counterPartyOrders,
        counterPartyUserIds: counterPartyOrders.map(maker => maker.userId),
        actualQuote,
        refundQuote,
    };
}
