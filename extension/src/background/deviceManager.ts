import bridge, { type BridgeInfo } from "../lib/bridge";
import logger from "../lib/logger";
import { TypedEventTarget } from "../lib/TypedEventTarget";

import type { Message, Port } from "../messaging";
import type { ReceiverDevice } from "../types";

import type {
    MediaStatus,
    ReceiverStatus,
    SenderMediaMessage,
    SenderMessage
} from "../cast/sdk/types";
import { PlayerState } from "../cast/sdk/media/enums";

interface EventMap {
    deviceUp: { deviceInfo: ReceiverDevice };
    deviceDown: { deviceId: string };
    deviceUpdated: { deviceId: string; status: ReceiverStatus };
    deviceMediaUpdated: { deviceId: string; status: MediaStatus };

    applicationFound: { deviceId: string; appId: string };
    applicationClosed: { deviceId: string; appId: string; sessionId: string };
}

/** How long the bridge may go unneeded before it is disconnected. */
const IDLE_DISCONNECT_MS = 60_000;
const IDLE_CHECK_INTERVAL_MS = 15_000;

export default new (class extends TypedEventTarget<EventMap> {
    /**
     * Map of receiver device IDs to devices. Updated as receiverDevice
     * messages are received from the bridge.
     */
    private receiverDevices = new Map<string, ReceiverDevice>();

    private bridgePort?: Port;
    private bridgeInfo?: BridgeInfo;
    private pendingConnect?: Promise<void>;

    /**
     * The bridge (and its device discovery/status connections) only runs
     * while something needs it. `isNeeded` is polled while connected; once
     * it has returned false for `IDLE_DISCONNECT_MS`, the bridge is
     * disconnected (which ends the bridge process).
     */
    private isNeeded: () => boolean = () => false;
    private idleSince?: number;
    private idleCheckIntervalId?: number;

    /** Sets the check for whether the bridge connection is still needed. */
    setNeededCheck(isNeeded: () => boolean) {
        this.isNeeded = isNeeded;
    }

    /** Ensures a bridge connection, connecting on demand. */
    async init() {
        this.idleSince = undefined;
        if (this.bridgePort) return;

        if (!this.pendingConnect) {
            this.pendingConnect = this.refresh().finally(() => {
                this.pendingConnect = undefined;
            });
        }
        await this.pendingConnect;
    }

    /**
     * Initializes (or re-initializes) a bridge connection to start
     * dispatching events.
     */
    async refresh() {
        this.disconnect();

        try {
            this.bridgeInfo = await bridge.getInfo();
            // eslint-disable-next-line no-empty
        } catch {}

        if (this.bridgeInfo?.isVersionCompatible) {
            this.bridgePort = await bridge.connect();
            this.bridgePort.onMessage.addListener(this.onBridgeMessage);
            this.bridgePort.onDisconnect.addListener(this.onBridgeDisconnect);

            this.bridgePort.postMessage({
                subject: "bridge:startDiscovery",
                data: {
                    // Also send back status messages
                    shouldWatchStatus: true
                }
            });

            this.idleSince = undefined;
            this.idleCheckIntervalId = window.setInterval(
                this.checkIdle,
                IDLE_CHECK_INTERVAL_MS
            );
        }
    }

    /** Disconnects the bridge if nothing has needed it for a while. */
    private checkIdle = () => {
        if (this.isNeeded()) {
            this.idleSince = undefined;
            return;
        }

        this.idleSince ??= Date.now();
        if (Date.now() - this.idleSince >= IDLE_DISCONNECT_MS) {
            logger.info("Bridge idle, disconnecting.");
            this.disconnect();
        }
    };

    /** Intentionally closes the bridge connection, if any. */
    private disconnect() {
        if (this.bridgePort) {
            // Detach first so this isn't treated as an unexpected disconnect
            this.bridgePort.onMessage.removeListener(this.onBridgeMessage);
            this.bridgePort.onDisconnect.removeListener(
                this.onBridgeDisconnect
            );
            this.bridgePort.disconnect();
        }
        this.clearConnectionState();
    }

    /** Resets connection state and notifies listeners of lost devices. */
    private clearConnectionState() {
        window.clearInterval(this.idleCheckIntervalId);
        this.idleCheckIntervalId = undefined;
        this.idleSince = undefined;

        delete this.bridgePort;
        delete this.bridgeInfo;

        const deviceIds = [...this.receiverDevices.keys()];
        this.receiverDevices.clear();
        for (const deviceId of deviceIds) {
            this.dispatchEvent(
                new CustomEvent("deviceDown", { detail: { deviceId } })
            );
        }
    }

    getBridgeInfo() {
        return this.bridgeInfo;
    }

    /** Gets a list of receiver devices. */
    getDevices() {
        return Array.from(this.receiverDevices.values());
    }
    /** Gets a device by ID. */
    getDeviceById(deviceId: string) {
        return this.receiverDevices.get(deviceId);
    }

    /** Sends an NS_RECEIVER message to a given device. */
    sendReceiverMessage(deviceId: string, message: SenderMessage) {
        if (!this.bridgePort) {
            logger.error(
                "Failed to send receiver message (no bridge connection)"
            );
            return;
        }

        const device = this.receiverDevices.get(deviceId);
        if (!device) {
            logger.error(
                "Failed to send receiver message (could not find device)"
            );
            return;
        }

        this.bridgePort?.postMessage({
            subject: "bridge:sendReceiverMessage",
            data: { deviceId, message }
        });
    }

    /** Sends an NS_MEDIA message to a given device. */
    sendMediaMessage(deviceId: string, message: SenderMediaMessage) {
        if (!this.bridgePort) {
            logger.error("Failed to send media message (no bridge connection)");
            return;
        }

        const device = this.receiverDevices.get(deviceId);
        if (!device) {
            logger.error(
                "Failed to send media message (could not find device)"
            );
            return;
        }

        this.bridgePort?.postMessage({
            subject: "bridge:sendMediaMessage",
            data: { deviceId, message }
        });
    }

    private onBridgeMessage = (message: Message) => {
        switch (message.subject) {
            case "main:deviceUp": {
                const { deviceId, deviceInfo } = message.data;

                this.receiverDevices.set(deviceId, deviceInfo);

                // Sort devices by friendly name
                this.receiverDevices = new Map(
                    [...this.receiverDevices].sort(([, deviceA], [, deviceB]) =>
                        deviceA.friendlyName.localeCompare(deviceB.friendlyName)
                    )
                );

                this.dispatchEvent(
                    new CustomEvent("deviceUp", {
                        detail: { deviceInfo }
                    })
                );

                break;
            }

            case "main:deviceDown": {
                const { deviceId } = message.data;

                if (this.receiverDevices.has(deviceId)) {
                    this.receiverDevices.delete(deviceId);
                }
                this.dispatchEvent(
                    new CustomEvent("deviceDown", {
                        detail: { deviceId: deviceId }
                    })
                );

                break;
            }

            case "main:receiverDeviceStatusUpdated": {
                const { deviceId, status } = message.data;
                const device = this.receiverDevices.get(deviceId);
                if (!device) break;

                const oldApplication = device.status?.applications?.[0];

                // Clear media status when app status changes
                const application = status.applications?.[0];
                if (!application || application.isIdleScreen) {
                    delete device.mediaStatus;

                    // Send application closed event
                    if (oldApplication && !oldApplication.isIdleScreen) {
                        this.dispatchEvent(
                            new CustomEvent("applicationClosed", {
                                detail: {
                                    deviceId,
                                    appId: oldApplication.appId,
                                    sessionId: oldApplication.transportId
                                }
                            })
                        );
                    }
                }

                device.status = status;

                this.dispatchEvent(
                    new CustomEvent("deviceUpdated", {
                        detail: {
                            deviceId,
                            status: device.status
                        }
                    })
                );

                // Send new application found event
                if (
                    !oldApplication &&
                    application &&
                    !application.isIdleScreen
                ) {
                    this.dispatchEvent(
                        new CustomEvent("applicationFound", {
                            detail: { deviceId, appId: application.appId }
                        })
                    );
                }

                break;
            }

            case "main:receiverDeviceMediaStatusUpdated": {
                const { deviceId, status } = message.data;
                const device = this.receiverDevices.get(deviceId);
                if (!device) break;

                if (device.mediaStatus) {
                    device.mediaStatus = { ...device.mediaStatus, ...status };
                    if (status.playerState === PlayerState.IDLE) {
                        delete device.mediaStatus.media;
                    }
                } else {
                    device.mediaStatus = status;
                }

                this.dispatchEvent(
                    new CustomEvent("deviceMediaUpdated", {
                        detail: {
                            deviceId,
                            status: device.mediaStatus
                        }
                    })
                );

                break;
            }
        }
    };

    /** Handles the bridge going away unexpectedly (e.g. a crash). */
    private onBridgeDisconnect = () => {
        this.clearConnectionState();

        /**
         * Reconnect 10 seconds after disconnect if still needed and not
         * already reconnected (like immediately after a refresh).
         */
        window.setTimeout(() => {
            if (!this.bridgePort && this.isNeeded()) {
                this.init();
            }
        }, 10000);
    };
})();
