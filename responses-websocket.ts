import WebSocket from "ws";
import { HttpsProxyAgent } from "https-proxy-agent";

// One outstanding response per socket. Only an idle connection with the same
// session, endpoint and handshake headers may be reused for a later turn.
const encoder = new TextEncoder();
const terminal = ["response.completed", "response.incomplete", "response.failed", "error"];
const httpOnly = ["host", "connection", "upgrade", "keep-alive", "accept", "accept-encoding", "content-length", "content-type", "transfer-encoding", "proxy-authorization", "proxy-connection"];

export class ResponsesSockets {
	#idle?: { socket: WebSocket; key: string; timer: NodeJS.Timeout };
	#active = new Set<WebSocket>();
	#closed = false;

	close(): void {
		this.#closed = true;
		if (this.#idle) {
			clearTimeout(this.#idle.timer);
			this.#idle.socket.terminate();
			this.#idle = undefined;
		}
		for (const socket of this.#active) socket.terminate();
	}

	/** undefined means no response.create was sent and the original POST is safe. */
	async request(url: URL, headers: Headers, payload: Record<string, unknown>, signal: AbortSignal, proxy?: string, session?: string): Promise<Response | undefined> {
		signal.throwIfAborted();
		if (this.#closed) throw new Error("Responses transport closed");
		if (payload.stream !== true || !["http:", "https:"].includes(url.protocol)) return undefined;
		const endpoint = new URL(url);
		endpoint.protocol = url.protocol === "https:" ? "wss:" : "ws:";
		const handshake: Record<string, string> = {};
		for (const [name, value] of headers) {
			if (!httpOnly.includes(name) && !name.startsWith("sec-websocket-")) handshake[name] = value;
		}
		const key = JSON.stringify([endpoint.href, proxy, session, payload.model, handshake]);
		let socket: WebSocket;
		if (this.#idle?.key === key && this.#idle.socket.readyState === WebSocket.OPEN) {
			socket = this.#idle.socket;
			clearTimeout(this.#idle.timer);
			this.#idle = undefined;
		} else {
			// Bun exposes its proxy-aware constructor outside the DOM typings.
			const BunSocket = globalThis.WebSocket as unknown as new (url: string, options: { headers: Record<string, string>; proxy?: string }) => WebSocket;
			socket = process.versions.bun
				? new BunSocket(endpoint.href, { headers: handshake, proxy })
				: new WebSocket(endpoint, { headers: handshake, perMessageDeflate: false, agent: proxy ? new HttpsProxyAgent(proxy) : undefined });
			this.#active.add(socket);
			const handshakeResult = Promise.withResolvers<boolean>();
			const abort = () => handshakeResult.resolve(false);
			const timer = setTimeout(abort, 5000);
			signal.addEventListener("abort", abort, { once: true });
			socket.onopen = () => handshakeResult.resolve(true);
			socket.onclose = socket.onerror = abort;
			const opened = await handshakeResult.promise;
			clearTimeout(timer);
			signal.removeEventListener("abort", abort);
			socket.onopen = socket.onerror = socket.onclose = null;
			if (!opened || signal.aborted || this.#closed) {
				this.#active.delete(socket);
				// A connecting ws emits an error when terminated. Handle it without retrying.
				socket.onerror = () => socket.close();
				socket.terminate();
				signal.throwIfAborted();
				if (this.#closed) throw new Error("Responses transport closed");
				return undefined;
			}
		}
		this.#active.add(socket);
		const { stream, stream_options, ...body } = payload;
		let cancel: () => void;
		const events = new ReadableStream<Uint8Array>({
			start: (controller) => {
				let released = false;
				const release = (reuse: boolean) => {
					if (released) return;
					released = true;
					clearTimeout(timeout);
					signal.removeEventListener("abort", abort);
					this.#active.delete(socket);
					socket.onmessage = socket.onclose = null;
					socket.onerror = () => socket.terminate();
					if (!reuse || this.#closed || this.#idle || socket.readyState !== WebSocket.OPEN) {
						socket.terminate();
						return;
					}
					const timer = setTimeout(() => socket.terminate(), 60_000);
					timer.unref();
					this.#idle = { socket, key, timer };
					socket.onclose = () => {
						clearTimeout(timer);
						if (this.#idle?.socket === socket) this.#idle = undefined;
					};
				};
				const fail = (message: string) => {
					release(false);
					controller.error(signal.aborted ? signal.reason : new Error(message));
				};
				const abort = () => fail("WebSocket aborted");
				const timeout = setTimeout(() => fail("Responses WebSocket timed out"), 180_000);
				cancel = () => release(false);
				signal.addEventListener("abort", abort, { once: true });
				socket.onerror = socket.onclose = () => fail("WebSocket closed before a terminal response");
				socket.onmessage = ({ data }) => {
					const frame = String(data);
					let event;
					try {
						event = JSON.parse(frame);
					} catch {
						fail("Invalid Responses WebSocket frame");
						return;
					}
					if (typeof event?.type !== "string") return fail("Missing Responses event type");
					timeout.refresh();
					const line = /[\r\n]/.test(frame) ? JSON.stringify(event) : frame;
					controller.enqueue(encoder.encode(`data: ${line}\n\n`));
					if (terminal.includes(event.type)) {
						release(event.type === "response.completed");
						controller.close();
					}
				};
				try {
					socket.send(JSON.stringify({ ...body, type: "response.create" }));
				} catch {
					fail("Failed to send response.create");
				}
			},
			cancel() { cancel(); },
		});
		return new Response(events, { headers: { "content-type": "text/event-stream" } });
	}
}
