/**
 * Bounded capacity for owner-requested Library inventory scans.
 *
 * Calibre stores each book as a nested directory plus several sidecar files,
 * so filesystem entries substantially outnumber catalogued books.
 */
export const MAX_LIBRARY_SCAN_ENTRIES = 500_000;
export const MAX_LIBRARY_SCAN_ITEMS = 250_000;
