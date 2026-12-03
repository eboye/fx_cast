import { EventEmitter } from "events";
import { DnsSdBrowser } from "../../../dns_sd/index";
import type { ReceiverDevice } from "../../messagingTypes";

/**
 * Chromecast TXT record fields.
 */
interface CastRecord {
    // Device ID
    id: string;
    // Model name (e.g. Chromecast, Google Nest Mini, etc...)
    md: string;
    // Friendly name (user-visible)
    fn: string;
    // Capabilities
    ca: string;
    // Version (?)
    ve: string;
    // Icon path (?)
    ic: string;

    cd: string;
    rm: string;
    st: string;
    bs: string;
    nf: string;
    rs: string;
}

export default class CastDeviceBrowser extends EventEmitter<{
    deviceUp: [device: ReceiverDevice];
    deviceDown: [deviceId: string];
}> {
    browser = new DnsSdBrowser("_googlecast._tcp");

    /**
     * Service instance name -> device ID. Devices are identified by the TXT
     * record `id`, but removals only carry the service name.
     */
    private serviceDeviceIds = new Map<string, string>();

    constructor() {
        super();
        /**
         * When a service is found, gather device info from service object and
         * TXT record, then send a `main:deviceUp` message.
         */
        this.browser.on("serviceUp", service => {
            // Filter invalid results
            if (!service.txtRecord || !service.name) return;

            const address = service.address4 ?? service.address6;
            if (!address) return;

            const record = service.txtRecord as unknown as CastRecord;
            const device: ReceiverDevice = {
                id: record.id,
                friendlyName: record.fn,
                modelName: record.md,
                capabilities: parseInt(record.ca),
                host: address,
                port: service.port
            };

            this.serviceDeviceIds.set(service.name, device.id);
            this.emit("deviceUp", device);
        });

        /**
         * When a service is lost, send a `main:deviceDown` message with the
         * ID of the device it belonged to.
         */
        this.browser.on("serviceDown", name => {
            const deviceId = this.serviceDeviceIds.get(name);
            if (!deviceId) return;

            this.serviceDeviceIds.delete(name);
            this.emit("deviceDown", deviceId);
        });
    }

    start() {
        this.browser.start();
    }
    stop() {
        this.browser.stop();
    }
}
