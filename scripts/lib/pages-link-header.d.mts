/** Types of pages-link-header.mjs (used by the API's unit tests). */
export declare function linkHeaderFromHtml(html: string): string | null;
export declare function linkTargets(header: string | null | undefined): string[];
export declare function relativeLinkTargets(header: string | null | undefined): string[];
