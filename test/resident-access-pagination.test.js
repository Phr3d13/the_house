import test from "node:test";
import assert from "node:assert/strict";
import { loadAllResidentAccessOptions } from "../src/ui/resident-access-pagination.js";

function jsonResponse(body, status = 200) {
    return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
    };
}

test("owner resident access options include every resident page", async () => {
    const calls = [];
    const pages = {
        1: [{ id: "resident-1" }, { id: "resident-2" }],
        2: [{ id: "resident-3" }],
        3: [{ id: "resident-4" }, { id: "resident-5" }],
    };
    const residents = await loadAllResidentAccessOptions({
        apiBaseUrl: "http://house.test/api/v1",
        perPage: 2,
        apiFetch: async url => {
            const parsed = new URL(url);
            const page = Number(parsed.searchParams.get("page"));
            calls.push(page);
            return jsonResponse({
                success: true,
                data: {
                    data: pages[page],
                    pagination: { total_pages: 3 },
                },
            });
        },
    });

    assert.deepEqual(residents.map(item => item.id), [
        "resident-1", "resident-2", "resident-3", "resident-4", "resident-5",
    ]);
    assert.deepEqual(calls.sort((a, b) => a - b), [1, 2, 3]);
});

test("owner resident access option loading fails closed when an additional page is unavailable", async () => {
    await assert.rejects(
        loadAllResidentAccessOptions({
            apiBaseUrl: "http://house.test/api/v1",
            perPage: 2,
            apiFetch: async url => {
                const page = Number(new URL(url).searchParams.get("page"));
                if (page === 2) return jsonResponse({ success: false, error: "Page two unavailable" }, 503);
                return jsonResponse({
                    success: true,
                    data: { data: [{ id: "resident-1" }], pagination: { total_pages: 2 } },
                });
            },
        }),
        /Page two unavailable/,
    );
});

test("owner resident access option loader validates its dependencies", async () => {
    await assert.rejects(loadAllResidentAccessOptions(), /fetch function is required/);
    await assert.rejects(
        loadAllResidentAccessOptions({ apiFetch: async () => jsonResponse({ success: true, data: [] }) }),
        /base URL is required/,
    );
    await assert.rejects(
        loadAllResidentAccessOptions({
            apiBaseUrl: "http://house.test/api/v1",
            apiFetch: async () => jsonResponse({ success: true, data: [] }),
            perPage: 0,
        }),
        /page size/,
    );
});
