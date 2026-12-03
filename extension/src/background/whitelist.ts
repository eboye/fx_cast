import logger from "../lib/logger";
import options from "../lib/options";

import { cacheUaInfo, getChromeUserAgentString } from "../lib/userAgents";
import { RemoteMatchPattern } from "../lib/matchPattern";

import { CAST_SDK_SCRIPT_URL_PATTERNS } from "../cast/urls";

// Missing on @types/firefox-webext-browser
type OnBeforeSendHeadersDetails = Parameters<
    Parameters<typeof browser.webRequest.onBeforeSendHeaders.addListener>[0]
>[0] & {
    frameAncestors?: Array<{ url: string; frameId: number }>;
};
type OnBeforeRequestDetails = Parameters<
    Parameters<typeof browser.webRequest.onBeforeRequest.addListener>[0]
>[0] & {
    frameAncestors?: Array<{ url: string; frameId: number }>;
};

export interface WhitelistItemData {
    pattern: string;
    isEnabled: boolean;
    isUserAgentDisabled?: boolean;
    customUserAgent?: string;
}

let matchPatterns: RemoteMatchPattern[] = [];
/** Enabled items that also have the user agent override enabled. */
let userAgentMatchPatterns: RemoteMatchPattern[] = [];

let platform: string;
let chromeUserAgent: string | undefined;
let chromeUserAgentHybrid: string | undefined;

let siteWhitelistEnabled = false;
let siteWhitelist: Nullable<WhitelistItemData[]> = null;
let customUserAgent: string | undefined;

export async function initWhitelist() {
    logger.info("init (whitelist)");

    await cacheUaInfo();

    if (!platform) {
        const browserInfo = await browser.runtime.getBrowserInfo();

        // TODO: Allow hybrid UA to be configurable
        platform = (await browser.runtime.getPlatformInfo()).os;
        chromeUserAgent = await getChromeUserAgentString(platform);
        chromeUserAgentHybrid = await getChromeUserAgentString(platform, {
            hybridFirefoxVersion: browserInfo.version
        });
        if (!chromeUserAgent) {
            throw logger.error("Failed to get Chrome UA string");
        }

        customUserAgent = await options.get("siteWhitelistCustomUserAgent");
    }

    // Register on first run
    await registerSiteWhitelist();

    options.addEventListener("changed", async ev => {
        // Update custom UA on change
        if (ev.detail.includes("siteWhitelistCustomUserAgent")) {
            customUserAgent = await options.get("siteWhitelistCustomUserAgent");
        }
        // Re-register whitelist on change
        if (
            ev.detail.includes("siteWhitelist") ||
            ev.detail.includes("siteWhitelistEnabled")
        ) {
            registerSiteWhitelist();
        }
    });
}

/**
 * Registers the whitelist's request listeners. Must be called
 * synchronously at background script startup: Firefox only wakes a
 * suspended (event page) background script for listeners registered
 * then. Handling of tab requests waits for `ready` (whitelist state
 * loaded). Non-tab requests (`tabId` -1) are never modified and must not
 * wait: they include the background script's own fetches during init.
 */
export function registerWhitelistRequestListeners(ready: Promise<void>) {
    browser.webRequest.onBeforeRequest.addListener(
        async details => {
            if (details.tabId === -1) return {};
            await ready;
            return onBeforeCastSDKRequest(details);
        },
        { urls: CAST_SDK_SCRIPT_URL_PATTERNS },
        ["blocking"]
    );

    browser.webRequest.onBeforeSendHeaders.addListener(
        async details => {
            if (details.tabId === -1) return {};
            await ready;
            return onBeforeSendHeaders(details) ?? {};
        },
        { urls: ["<all_urls>"] },
        ["blocking", "requestHeaders"]
    );
}

/** Overrides the User-Agent header for whitelisted sites and their frames. */
function onBeforeSendHeaders(details: OnBeforeSendHeadersDetails) {
    if (!siteWhitelistEnabled || !matchPatterns.length) return;

    if (userAgentMatchPatterns.some(pattern => pattern.matches(details.url))) {
        return onWhitelistedBeforeSendHeaders(details);
    }
    return onWhitelistedChildBeforeSendHeaders(details);
}

/**
 * Returns the configured user agent matching the specified URL or
 * undefined if the user agent is disabled.
 */
function getUserAgent(url: string, host?: string): Optional<string> {
    if (!siteWhitelistEnabled || !siteWhitelist) return;

    // Search site-specific user agents
    const matchingItem = siteWhitelist.find(
        item =>
            item.customUserAgent &&
            new RemoteMatchPattern(item.pattern).matches(url)
    );
    if (matchingItem) {
        if (!matchingItem.isEnabled || matchingItem.isUserAgentDisabled) return;
        return matchingItem.customUserAgent;
    }

    return (
        customUserAgent ||
        (host === "www.youtube.com" ? chromeUserAgentHybrid : chromeUserAgent)
    );
}

/**
 * Override User-Agent header for requests to whitelisted URLs. Sites
 * with Chromecast support will usually only load the Cast SDK if they
 * detect a Chrome user agent string.
 */
async function onWhitelistedBeforeSendHeaders(
    details: OnBeforeSendHeadersDetails
) {
    if (!details.requestHeaders) {
        throw logger.error(
            "OnBeforeSendHeaders handler details missing requestHeaders."
        );
    }

    const host = details.requestHeaders.find(header => header.name === "Host");

    for (const header of details.requestHeaders) {
        if (header.name === "User-Agent") {
            header.value = getUserAgent(details.url, host?.value);
            break;
        }
    }

    return {
        requestHeaders: details.requestHeaders
    };
}

/**
 * Override User-Agent header for requests from child frames of
 * whitelisted URLs to support embedded players on other origins (e.g.
 * CDN domains).
 */
function onWhitelistedChildBeforeSendHeaders(
    details: OnBeforeSendHeadersDetails
) {
    if (!details.requestHeaders || !details.frameAncestors) {
        return;
    }

    for (const ancestor of details.frameAncestors) {
        // If no matching patterns
        if (!matchPatterns.some(pattern => pattern.matches(ancestor.url))) {
            continue;
        }

        // Override User-Agent header
        const requestHeaders = details.requestHeaders;
        for (const header of requestHeaders) {
            if (header.name === "User-Agent") {
                const host = requestHeaders.find(
                    header => header.name === "Host"
                );
                header.value = getUserAgent(details.url, host?.value);
                break;
            }
        }

        return { requestHeaders };
    }
}

/**
 * Handle requests to cast_sender.js SDK loader script and redirect to
 * the extension's implementation.
 */
async function onBeforeCastSDKRequest(details: OnBeforeRequestDetails) {
    if (!details.originUrl || details.tabId === -1) {
        return {};
    }

    // Test against whitelist if enabled
    if (await options.get("siteWhitelistEnabled")) {
        /**
         * Frame ancestor URLs (if present) or origin URL that the SDK
         * is loaded from.
         */
        const urls = [
            ...(details.frameAncestors?.map(ancestor => ancestor.url) ?? []),
            details.originUrl
        ];

        // Allow request if no whitelist matches
        if (
            !urls.some(url =>
                matchPatterns.some(pattern => pattern.matches(url))
            )
        ) {
            return {};
        }
    }

    await browser.scripting.executeScript({
        target: { tabId: details.tabId, frameIds: [details.frameId] },
        files: ["cast/contentBridge.js"],
        injectImmediately: true
    });

    return {
        redirectUrl: browser.runtime.getURL("cast/content.js")
    };
}

async function registerSiteWhitelist() {
    const opts = await options.getAll();
    siteWhitelist = opts.siteWhitelist;
    siteWhitelistEnabled = opts.siteWhitelistEnabled;

    // Parse match patterns once
    // Skip invalid patterns rather than failing whitelist registration.
    matchPatterns = [];
    userAgentMatchPatterns = [];
    for (const item of siteWhitelist) {
        let pattern: RemoteMatchPattern;
        try {
            pattern = new RemoteMatchPattern(item.pattern);
        } catch {
            logger.error(`Invalid whitelist match pattern: ${item.pattern}`);
            continue;
        }
        matchPatterns.push(pattern);
        if (item.isEnabled && !item.isUserAgentDisabled) {
            userAgentMatchPatterns.push(pattern);
        }
    }

    await unregisterSiteWhitelist();

    // Request listeners check this state; content script only if enabled
    if (!siteWhitelistEnabled || !matchPatterns.length) {
        return;
    }

    await browser.scripting.registerContentScripts([
        {
            id: "whitelist-content",
            matches: matchPatterns.map(pattern => pattern.pattern),
            js: ["cast/contentInitial.js"],
            runAt: "document_start",
            allFrames: true
        }
    ]);
}

async function unregisterSiteWhitelist() {
    try {
        await browser.scripting.unregisterContentScripts({
            ids: ["whitelist-content"]
        });
    } catch {
        // Not registered yet
    }
}
