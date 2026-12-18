import assert from "node:assert/strict";
import test from "node:test";

import {
	EXIT_FALLBACK_RESOLVERS,
	HpackDecoder,
	HpackEncoder,
	PacketFilter,
	TAILNET_RANGE,
	TAILSCALE_MTU,
	TailscaleClient,
	VirtioVsockHost,
	WASI_EXEC_PORT,
	WgDevice,
	loadTailscale,
	parseCidr,
	parseIp4,
	parseRange4,
	randomBytes,
	serveWasiPrograms,
	serveWasiProgramsWith,
	tailscaleArgs,
	tailscaleFromSpec,
	wasiSharedChannelAvailable,
	x25519Public,
} from "../src/node.ts";
import { serveWasiPrograms as serveWebWasiPrograms } from "../src/web.ts";

test("Unkernel MIT Tailscale crypto, WireGuard, PacketFilter, and HPACK", () => {
	const priv = randomBytes(32);
	const pub = x25519Public(priv);
	assert.equal(pub.length, 32);

	const wg = new WgDevice({ privateKey: priv, send: () => {}, onPacket: () => {} });
	assert.equal(wg.publicKey.length, 32);
	const cidr = parseCidr("100.64.0.0/10");
	assert.ok(cidr);
	assert.equal(parseIp4("100.64.0.1"), ((100 << 24) | (64 << 16) | 1) >>> 0);
	const r4 = parseRange4("100.64.0.0/10");
	assert.ok(r4);

	const filter = new PacketFilter([{ SrcIPs: ["100.64.0.0/10"], DstPorts: [{ IP: "0.0.0.0/0", Ports: { First: 80, Last: 80 } }] }]);
	assert.equal(filter.stats.accepted, 0);

	const enc = new HpackEncoder();
	const dec = new HpackDecoder();
	const encoded = enc.encode([
		[":method", "GET"],
		[":path", "/machine/map"],
	]);
	const decoded = dec.decode(encoded);
	assert.equal(decoded[0]![0], ":method");
	assert.equal(decoded[0]![1], "GET");
	wg.close();
});

test("Unkernel MIT TailscaleClient, tailscaleFromSpec, tailscaleArgs, and loadTailscale", async () => {
	assert.equal(TAILSCALE_MTU, 1280);
	assert.equal(TAILNET_RANGE, "100.64.0.0/10");
	assert.ok(EXIT_FALLBACK_RESOLVERS.includes("1.1.1.1"));

	const spec = tailscaleArgs(["--tailscale-authkey", "tskey-test", "--tailscale-hostname", "wasys-node"], {});
	assert.ok(spec);
	assert.equal(spec.authKey, "tskey-test");
	assert.equal(spec.hostname, "wasys-node");

	const client = new TailscaleClient(spec);
	assert.ok(client instanceof TailscaleClient);
	assert.equal(client.status().state, "idle");
	assert.equal(typeof tailscaleFromSpec, "function");
	client.close();

	const loaded = await loadTailscale();
	assert.equal(typeof loaded.TailscaleClient, "function");
});

test("Unkernel MIT WASI execution suite (wasi-exec, node/wasi, web/wasi)", () => {
	assert.equal(WASI_EXEC_PORT, 1021);
	assert.equal(typeof wasiSharedChannelAvailable(), "boolean");
	assert.equal(typeof serveWasiPrograms, "function");
	assert.equal(typeof serveWebWasiPrograms, "function");

	const host = new VirtioVsockHost(() => {});
	const srv = serveWasiProgramsWith(host, {
		spawn: () => {
			throw new Error("not spawned in unit test");
		},
	});
	assert.equal(typeof srv.close, "function");
	srv.close();
});
