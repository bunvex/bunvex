import { expect, test } from "bun:test";
import { readStorageId } from "../src/upload";

test("a successful upload returns its storage id", async () => {
  expect(await readStorageId(Response.json({ storageId: "image-id" }))).toBe("image-id");
});

for (const status of [413, 500]) {
  test(`a failed upload (HTTP ${status}) stops before reading a storage id`, async () => {
    const response = Response.json({ error: "Upload failed" }, { status });
    await expect(readStorageId(response)).rejects.toThrow(`HTTP ${status}`);
    expect(response.bodyUsed).toBe(false);
  });
}

test("a successful response must include a non-empty storage id", async () => {
  for (const body of [{}, { storageId: " " }, { storageId: 123 }]) {
    await expect(readStorageId(Response.json(body))).rejects.toThrow("Missing storage ID");
  }
});
