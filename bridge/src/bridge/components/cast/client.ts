import { Channel, Client } from "castv2";

import type { ReceiverMessage, SenderMessage } from "./types";

export const NS_CONNECTION = "urn:x-cast:com.google.cast.tp.connection";
export const NS_HEARTBEAT = "urn:x-cast:com.google.cast.tp.heartbeat";
export const NS_RECEIVER = "urn:x-cast:com.google.cast.receiver";

const DEFAULT_PORT = 8009;
const HEARTBEAT_INTERVAL_MS = 5000;
const CONNECT_TIMEOUT_MS = 10000;

interface CastClientConnectOptions {
    port?: number;
    onReceiverMessage?: (message: ReceiverMessage) => void;
    onHeartbeat?: () => void;
}

export default class CastClient {
    protected client = new Client();

    protected connectionChannel?: Channel;
    protected heartbeatChannel?: Channel;
    protected heartbeatIntervalId?: NodeJS.Timeout;

    // Platform messaging
    private receiverChannel?: Channel;
    private receiverRequestId = Math.floor(Math.random() * 1e6);

    constructor(
        protected sourceId = "sender-0",
        protected destinationId = "receiver-0"
    ) {}

    /**
     * Create a channel on the client connection with a given
     * namespace.
     */
    protected createChannel(
        namespace: string,
        sourceId = this.sourceId,
        destinationId = this.destinationId
    ) {
        return this.client.createChannel(
            sourceId,
            destinationId,
            namespace,
            "JSON"
        );
    }

    /**
     * Sends a message on the receiver channel with the correct
     * request ID.
     */
    sendReceiverMessage(message: DistributiveOmit<SenderMessage, "requestId">) {
        if (!this.receiverChannel) return;

        const requestId = this.receiverRequestId++;
        this.receiverChannel.send({ ...message, requestId });
        return requestId;
    }

    /**
     * Connects to a cast receiver at a given host, returning a
     * promise that resolves once the client is connected.
     */
    connect(host: string, options?: CastClientConnectOptions) {
        return new Promise<void>((resolve, reject) => {
            let connected = false;

            // Handle errors
            this.client.on("error", err => {
                if (!connected) {
                    reject(err);
                } else {
                    try {
                        this.client.close();
                    } catch {
                        // Socket may already be destroyed
                    }
                }
            });

            this.client.on("close", () => {
                if (this.heartbeatChannel && this.heartbeatIntervalId) {
                    clearInterval(this.heartbeatIntervalId);
                }
            });

            /**
             * castv2 has no connect timeout, so an unresponsive device
             * (e.g. in standby) would otherwise leave the sender waiting
             * until the OS gives up on the TCP connection.
             */
            const connectTimeoutId = setTimeout(() => {
                if (connected) return;
                reject(
                    new Error(
                        `Connection to ${host} timed out after ${CONNECT_TIMEOUT_MS}ms`
                    )
                );
                try {
                    this.client.close();
                } catch {
                    // Socket may already be destroyed
                }
            }, CONNECT_TIMEOUT_MS);
            this.client.once("close", () => clearTimeout(connectTimeoutId));

            this.client.connect(
                {
                    host,
                    // !! This was the reason it wasn't working for me (aka it was always tried to connect
                    // to the default port, disregarding what is broadcast in mDNS)
                    // - @pato05
                    port: options?.port ?? DEFAULT_PORT
                },
                // On connection callback
                () => {
                    connected = true;
                    clearTimeout(connectTimeoutId);
                    this.connectionChannel = this.createChannel(NS_CONNECTION);
                    this.heartbeatChannel = this.createChannel(NS_HEARTBEAT);

                    // Handle receiver messages
                    this.receiverChannel = this.createChannel(NS_RECEIVER);
                    this.receiverChannel.on("message", message => {
                        options?.onReceiverMessage?.(message);
                    });

                    this.connectionChannel.send({ type: "CONNECT" });
                    this.heartbeatChannel.send({ type: "PING" });

                    this.heartbeatIntervalId = setInterval(() => {
                        this.heartbeatChannel?.send({ type: "PING" });
                        options?.onHeartbeat?.();
                    }, HEARTBEAT_INTERVAL_MS);

                    resolve();
                }
            );
        });
    }

    disconnect() {
        if (this.heartbeatIntervalId) {
            clearInterval(this.heartbeatIntervalId);
        }

        // castv2 throws if the socket was already closed by the receiver
        try {
            this.connectionChannel?.send({ type: "CLOSE" });
            this.client.close();
        } catch {
            // Already disconnected
        }
    }
}
