import type { Id } from "../bunvex/_generated/dataModel";

export async function readStorageId(response: Response): Promise<Id<"_storage">> {
  if (!response.ok) throw new Error(`Image upload failed (HTTP ${response.status})`);
  const result = await response.json();
  const storageId = result?.storageId;
  if (typeof storageId !== "string" || !storageId.trim()) throw new Error("Missing storage ID");
  return storageId as Id<"_storage">;
}
