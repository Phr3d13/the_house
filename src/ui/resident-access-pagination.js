/**
 * Load every resident for the owner-managed user access matrix.
 *
 * The default residents endpoint page is intentionally small; the user
 * manager needs the full list so a House user can be granted access to any
 * resident, not just the first page.
 */
export async function loadAllResidentAccessOptions({
    apiFetch,
    apiBaseUrl,
    perPage = 200,
} = {}) {
    if (typeof apiFetch !== "function") {
        throw new TypeError("A House API fetch function is required");
    }
    if (typeof apiBaseUrl !== "string" || !apiBaseUrl) {
        throw new TypeError("The House API base URL is required");
    }
    if (!Number.isSafeInteger(perPage) || perPage < 1 || perPage > 1000) {
        throw new RangeError("Resident page size must be between 1 and 1000");
    }

    async function fetchPage(page) {
        const response = await apiFetch(
            apiBaseUrl + "/residents?page=" + page + "&perPage=" + perPage,
            { cache: "no-store" },
        );
        const result = await response.json().catch(() => ({}));
        if (!response.ok || result?.success !== true) {
            throw new Error(result?.error || "Could not load residents (HTTP " + response.status + ")");
        }
        const pageData = result.data;
        const residents = Array.isArray(pageData?.data)
            ? pageData.data
            : (Array.isArray(pageData) ? pageData : []);
        const totalPages = Math.max(1, Number(pageData?.pagination?.total_pages) || 1);
        return { residents, totalPages };
    }

    const firstPage = await fetchPage(1);
    const remainingPages = await Promise.all(
        Array.from({ length: firstPage.totalPages - 1 }, (_, index) => fetchPage(index + 2)),
    );
    return [
        ...firstPage.residents,
        ...remainingPages.flatMap(page => page.residents),
    ];
}
