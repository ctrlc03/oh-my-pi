import { expect, it } from "bun:test";
import type { WireFrame } from "@oh-my-pi/pi-wire";
import { ZIP_MARKER, ZIP_MIN_BYTES } from "@oh-my-pi/pi-wire";
import { generateRoomKey, importRoomKey, open, seal } from "../src/lib/codec";
import { decodeBase64Url } from "../src/lib/link";

it("decrypts the coding-agent interop vector", async () => {
	const key = await importRoomKey(decodeBase64Url("AAcOFRwjKjE4P0ZNVFtiaXB3foWMk5qhqK-2vcTL0tk")!);
	const sealed = decodeBase64Url(
		"m0PA1QNfpOGtl_iq1yfKhoux0moFN_WQtCExumBVOWKeHFY_yx7T4s3B5YFUSn6Dc9aAyVsjIjPQXLxqsg8_UQiZ9Q",
	)!;
	expect(await open(key, sealed)).toEqual({ t: "hello", proto: 1, name: "vector" });
});

it("authenticates sealed frames and rejects modified ciphertext", async () => {
	const key = await importRoomKey(generateRoomKey());
	const frame = { t: "prompt", text: "hello there" } as const;
	const sealed = await seal(key, frame);
	expect(await open(key, sealed)).toEqual(frame);
	sealed[sealed.length - 1] ^= 0xff;
	await expect(open(key, sealed)).rejects.toThrow();
});

const BIG: WireFrame = { t: "transcript", reqId: 1, text: "line of log output\n".repeat(400), newSize: 7600 };

/** First plaintext byte of a sealed frame: `{` for plain JSON, ZIP_MARKER for compressed. */
async function firstByte(key: CryptoKey, sealed: Uint8Array): Promise<number> {
	const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv: sealed.slice(0, 12) }, key, sealed.slice(12));
	return new Uint8Array(plaintext)[0]!;
}

it("round-trips a large frame compressed, much smaller than plain", async () => {
	const key = await importRoomKey(generateRoomKey());
	const plain = await seal(key, BIG);
	const zipped = await seal(key, BIG, true);
	expect(await firstByte(key, plain)).toBe("{".charCodeAt(0));
	expect(await firstByte(key, zipped)).toBe(ZIP_MARKER);
	expect(zipped.byteLength).toBeLessThan(plain.byteLength / 10);
	expect(await open<WireFrame>(key, zipped)).toEqual(BIG);
	expect(await open<WireFrame>(key, plain)).toEqual(BIG);
});

it("keeps a frame under the size floor plain when compression is requested", async () => {
	const key = await importRoomKey(generateRoomKey());
	const small: WireFrame = { t: "abort" };
	expect(JSON.stringify(small).length).toBeLessThan(ZIP_MIN_BYTES);
	expect(await firstByte(key, await seal(key, small, true))).toBe("{".charCodeAt(0));
});

it("preserves multi-byte text through compression", async () => {
	const key = await importRoomKey(generateRoomKey());
	const frame: WireFrame = { t: "prompt", text: "ünïcode 🚀 日本語 ".repeat(200) };
	expect(await open<WireFrame>(key, await seal(key, frame, true))).toEqual(frame);
});
