// Operator-only. Review the export, verify the store owner independently and deliver securely.
// Never put the output in a public directory, a log, email body or a repository.
import { writeFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { PrismaClient } from "@prisma/client";

export async function exportRequest(db, shop, requestId, destination) {
  if (!isAbsolute(destination)) throw new Error("Absolute destination required");
  const report = await db.$transaction(async (tx) => {
    const task = await tx.privacyRequest.findUniqueOrThrow({ where: { shop_requestId: { shop, requestId } } });
    const returns = await tx.returnRequest.findMany({ where: { shop, id: { in: task.returnIds } }, select: {
      customerName: true, customerEmail: true, orderName: true, orderId: true, status: true,
      reason: true, notes: true, items: true, createdAt: true, updatedAt: true, decidedAt: true, refundAmount: true,
      decisionLogs: { select: { action: true, createdAt: true } },
      fraudSignals: { select: { signal: true, score: true, createdAt: true } },
    } });
    for (const row of returns) {
      row.items = Array.isArray(row.items) ? row.items.map((item) => ({
        title: item?.title, quantity: item?.quantity, price: item?.price, sku: item?.sku, variantId: item?.variantId,
      })) : [];
    }
    const where = { shop, contactHash: { in: task.contactHashes } };
    const challenges = await tx.portalChallenge.findMany({ where, select: { createdAt: true, expiresAt: true, delivered: true } });
    const sessions = await tx.portalSession.findMany({ where, select: { expiresAt: true } });
    return { shop, requestId, requestedAt: task.createdAt, returns, challenges, sessions };
  }, { isolationLevel: "RepeatableRead" });
  await writeFile(destination, JSON.stringify(report, null, 2), { flag: "wx", mode: 0o600 });
}

// list prints request references only. Complete only after verified handoff and file disposal.
async function main(db, [operation, shop, requestId, file]) {
  if (operation === "list") {
    const pending = await db.privacyRequest.findMany({ orderBy: { createdAt: "asc" },
      select: { requestId: true, shop: true, createdAt: true } });
    console.table(pending);
    return;
  }
  if (!shop || !requestId) throw new Error();
  if (operation === "export" && file) return exportRequest(db, shop, requestId, file);
  if (operation === "complete" && !file) {
    return db.privacyRequest.delete({ where: { shop_requestId: { shop, requestId } } });
  }
  throw new Error();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const db = new PrismaClient();
  try { await main(db, process.argv.slice(2)); }
  catch {
    console.error("Privacy operation failed. Usage: list | export SHOP REQUEST ABSOLUTE_NEW_FILE | complete SHOP REQUEST");
    process.exitCode = 1;
  } finally { await db.$disconnect(); }
}
