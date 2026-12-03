import logger from "../lib/logger";
import options from "../lib/options";
import bridge, { type BridgeInfo } from "../lib/bridge";
import { baseConfigStorage, fetchBaseConfig } from "../lib/chromecastConfigApi";

import defaultOptions from "../defaultOptions";
import messaging from "../messaging";

import castManager from "./castManager";
import deviceManager from "./deviceManager";

import { initAction, onActionClicked } from "./action";
import { initMenus, onMenuClicked, onMenuShown } from "./menus";
import { initWhitelist, registerWhitelistRequestListeners } from "./whitelist";
import { cacheUaInfo } from "../lib/userAgents";

const _ = browser.i18n.getMessage;

/** Resolves once `init` has finished and events can be handled. */
let markReady: () => void;
const ready = new Promise<void>(resolve => (markReady = resolve));

/**
 * This is a non-persistent (event page) background script: Firefox
 * suspends it when idle (now that the bridge isn't kept running) and only
 * wakes it for listeners registered synchronously at startup. Register
 * every event that must wake it here, deferring handling until ready.
 */
messaging.onConnect.addListener(async port => {
    let isDisconnected = false;
    const onDisconnect = () => (isDisconnected = true);
    port.onDisconnect.addListener(onDisconnect);

    await ready;

    port.onDisconnect.removeListener(onDisconnect);
    if (!isDisconnected) castManager.onConnect(port);
});
messaging.onMessage.addListener(async message => {
    switch (message.subject) {
        case "main:refreshDeviceManager":
            await ready;
            deviceManager.refresh();
            break;
    }
});
browser.action.onClicked.addListener(async tab => {
    await ready;
    onActionClicked(tab);
});
browser.menus.onShown.addListener(async info => {
    await ready;
    onMenuShown(info);
});
browser.menus.onClicked.addListener(async (info, tab) => {
    await ready;
    onMenuClicked(info, tab);
});
registerWhitelistRequestListeners(ready);

// Check bridge compatibility once per browser session, not on every wake
browser.runtime.onStartup.addListener(async () => {
    await ready;
    notifyBridgeCompat();
});

/**
 * On install, set the default options before initializing the
 * extension. On update, handle any unset values and set to the new
 * defaults.
 */
browser.runtime.onInstalled.addListener(async details => {
    switch (details.reason) {
        case "install": {
            // Set defaults
            await options.setAll(defaultOptions);

            // Extension initialization
            init();
            break;
        }

        case "update": {
            // Set new defaults
            await options.update(defaultOptions);
            break;
        }
    }

    await ready;
    notifyBridgeCompat();
});

/**
 * Checks whether the bridge can be reached and is compatible with the
 * current version of the extension. If not, triggers a notification
 * with the appropriate info.
 */
async function notifyBridgeCompat() {
    logger.info("checking for bridge...");

    let info: BridgeInfo;
    try {
        info = await bridge.getInfo();
    } catch (err) {
        logger.info("... bridge issue!");
        return;
    }

    if (info.isVersionCompatible) {
        logger.info("... bridge compatible!");
    } else {
        logger.info("... bridge incompatible!");

        const updateNotificationId = await browser.notifications.create({
            type: "basic",
            title: `${_("extensionName")} — ${_(
                "optionsBridgeIssueStatusTitle"
            )}`,
            message: info.isVersionOlder
                ? _("optionsBridgeOlderAction")
                : _("optionsBridgeNewerAction")
        });

        browser.notifications.onClicked.addListener(notificationId => {
            if (notificationId !== updateNotificationId) {
                return;
            }

            browser.tabs.create({
                url: `https://github.com/hensm/fx_cast/releases/tag/v${info.expectedVersion}`
            });
        });
    }
}

/**
 * Updates locally-stored base config data if never downloaded or since
 * expired.
 */
async function cacheBaseConfig() {
    const { baseConfigUpdated } =
        await baseConfigStorage.get("baseConfigUpdated");

    // If never updated or updated more than 48 hours ago
    if (
        !baseConfigUpdated ||
        (Date.now() - baseConfigUpdated) / 1000 >= 172800
    ) {
        logger.info("Fetching updated Chromecast base config...");
        const baseConfig = await fetchBaseConfig();
        if (baseConfig) {
            await baseConfigStorage.set({
                baseConfig,
                baseConfigUpdated: Date.now()
            });
        }
    }
}

let isInitialized = false;

async function init() {
    if (isInitialized) {
        return;
    }

    /**
     * If options haven't been set yet, we can't properly initialize,
     * so wait until init is called again in the onInstalled listener.
     */
    if (!(await options.getAll())) {
        return;
    }

    logger.info("init");
    isInitialized = true;

    try {
        // The bridge itself is started on demand (see deviceManager)
        await castManager.init();

        initAction();
        await initMenus();
        await initWhitelist();
    } finally {
        // Don't leave queued events waiting forever if a step failed
        markReady();
    }
}

cacheUaInfo();
cacheBaseConfig();
init();
