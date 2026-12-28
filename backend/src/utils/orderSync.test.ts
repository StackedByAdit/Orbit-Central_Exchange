import { describe, expect, test } from "bun:test";
import { openOrderFromDb, syncOrderStatus } from "./orderSync";
import { Prisma } from "../../generated/prisma/client";
import type { MemoryOrder } from "../types/order";
import { parsePrice, parseQuantity } from "./precision";

test("restoring a partial bid uses the traded price for its remaining lock and rounding", () => {
    const now = new Date();
    const order = openOrderFromDb({
        id: "bid", userId: "buyer", stockId: "stock", side: "BUY", type: "LIMIT",
        price: new Prisma.Decimal("0.03"), quantity: new Prisma.Decimal(1),
        filledQuantity: new Prisma.Decimal("0.5"), status: "PARTIALLY_FILLED",
        createdAt: now, updatedAt: now,
        stock: { id: "stock", title: "Solana", symbol: "SOL", createdAt: now },
        buyFills: [{ quantity: new Prisma.Decimal("0.5"), price: new Prisma.Decimal("0.01") }],
    });
    expect(order.filledQuoteNumerator).toBe(500_000_000n);
    expect(order.lockedQuoteAmount).toBe(1n);
});

describe("syncOrderStatus", () => {
    test("preserves CANCELLED status even if filledQuantity > 0", () => {
        const order: MemoryOrder = {
            id: "ord-1",
            userId: "user-1",
            side: "BUY",
            symbol: "SOL",
            type: "LIMIT",
            price: parsePrice(100),
            quantity: parseQuantity(10, "SOL"),
            filledQuantity: parseQuantity(4, "SOL"),
            status: "CANCELLED",
        };

        syncOrderStatus(order);
        expect(order.status).toBe("CANCELLED");
    });

    test("sets status to PARTIALLY_FILLED for active partially filled order", () => {
        const order: MemoryOrder = {
            id: "ord-2",
            userId: "user-1",
            side: "BUY",
            symbol: "SOL",
            type: "LIMIT",
            price: parsePrice(100),
            quantity: parseQuantity(10, "SOL"),
            filledQuantity: parseQuantity(4, "SOL"),
            status: "PENDING",
        };

        syncOrderStatus(order);
        expect(order.status).toBe("PARTIALLY_FILLED");
    });

    test("sets status to FILLED when filledQuantity equals quantity", () => {
        const order: MemoryOrder = {
            id: "ord-3",
            userId: "user-1",
            side: "BUY",
            symbol: "SOL",
            type: "LIMIT",
            price: parsePrice(100),
            quantity: parseQuantity(10, "SOL"),
            filledQuantity: parseQuantity(10, "SOL"),
            status: "PARTIALLY_FILLED",
        };

        syncOrderStatus(order);
        expect(order.status).toBe("FILLED");
    });

    test("sets status to PENDING when filledQuantity is 0 and status is not CANCELLED", () => {
        const order: MemoryOrder = {
            id: "ord-4",
            userId: "user-1",
            side: "BUY",
            symbol: "SOL",
            type: "LIMIT",
            price: parsePrice(100),
            quantity: parseQuantity(10, "SOL"),
            filledQuantity: 0n,
            status: "PENDING",
        };

        syncOrderStatus(order);
        expect(order.status).toBe("PENDING");
    });

    test("preserves FILLED status for partially filled MARKET order", () => {
        const order: MemoryOrder = {
            id: "ord-mkt-1",
            userId: "user-1",
            side: "BUY",
            symbol: "SOL",
            type: "MARKET",
            quantity: parseQuantity(10, "SOL"),
            filledQuantity: parseQuantity(4, "SOL"),
            status: "FILLED",
        };

        syncOrderStatus(order);
        expect(order.status).toBe("FILLED");
    });
});
