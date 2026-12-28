import { ORDERBOOK } from "../state";
import { roundQuote } from "./precision";

export interface MarketWalkFill {
    price: bigint;
    quantity: bigint;
}

export interface MarketWalkResult {
    fillableQuantity: bigint;
    estimatedQuote: bigint;
    averagePrice: bigint;
    fills: MarketWalkFill[];
}

function availableAtPrice(orders: { quantity: bigint; filledQuantity: bigint }[]): bigint {
    let total = 0n;
    for (const order of orders) {
        total += order.quantity - order.filledQuantity;
    }
    return total;
}

export function walkAsks(symbol: string, quantity: bigint): MarketWalkResult {
    const firm = ORDERBOOK[symbol];
    if (!firm || quantity <= 0n) {
        return { fillableQuantity: 0n, estimatedQuote: 0n, averagePrice: 0n, fills: [] };
    }

    let remaining = quantity;
    let numerator = 0n;
    const fills: MarketWalkFill[] = [];

    for (const [price, ordersAtPrice] of firm.asks.entries()) {
        if (remaining <= 0n) break;
        if (!ordersAtPrice) continue;

        const available = availableAtPrice(ordersAtPrice);
        if (available <= 0n) continue;

        const take = remaining < available ? remaining : available;
        fills.push({ price, quantity: take });
        numerator += take * price;
        remaining -= take;
    }

    const fillableQuantity = quantity - remaining;
    const estimatedQuote = roundQuote(numerator, symbol, "up");
    const averagePrice = fillableQuantity > 0n ? numerator / fillableQuantity : 0n;

    return { fillableQuantity, estimatedQuote, averagePrice, fills };
}

export function walkBids(symbol: string, quantity: bigint): MarketWalkResult {
    const firm = ORDERBOOK[symbol];
    if (!firm || quantity <= 0n) {
        return { fillableQuantity: 0n, estimatedQuote: 0n, averagePrice: 0n, fills: [] };
    }

    let remaining = quantity;
    let estimatedQuote = 0n;
    let numerator = 0n;
    const fills: MarketWalkFill[] = [];

    for (const [price, ordersAtPrice] of firm.bids.entriesReversed()) {
        if (remaining <= 0n) break;
        if (!ordersAtPrice) continue;

        const before = remaining;
        for (const bid of ordersAtPrice) {
            const available = bid.quantity - bid.filledQuantity;
            const take = remaining < available ? remaining : available;
            const spent = bid.filledQuoteNumerator ?? 0n;
            estimatedQuote += roundQuote(spent + take * price, symbol) - roundQuote(spent, symbol);
            numerator += take * price;
            remaining -= take;
            if (remaining === 0n) break;
        }
        if (before > remaining) fills.push({ price, quantity: before - remaining });
    }

    const fillableQuantity = quantity - remaining;
    const averagePrice = fillableQuantity > 0n ? numerator / fillableQuantity : 0n;

    return { fillableQuantity, estimatedQuote, averagePrice, fills };
}

export function estimateMarketBuy(symbol: string, quantity: bigint): MarketWalkResult {
    return walkAsks(symbol, quantity);
}

export function estimateMarketSell(symbol: string, quantity: bigint): MarketWalkResult {
    return walkBids(symbol, quantity);
}
