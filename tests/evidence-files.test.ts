import { existsSync, readdirSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/server/db";
import { getEvidenceFile } from "@/server/disputes/queries";
import { attachEvidenceFile } from "@/server/disputes/service";
import { fileContainsCardNumber, sniffType, uploadDir } from "@/server/files";
import { historyFor, makeCase, seedDb, users } from "./helpers";

beforeAll(seedDb);

const pdf = (text = "affidavit") => new TextEncoder().encode(`%PDF-1.4\n${text}\n%%EOF`);
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const storedCount = () => (existsSync(uploadDir()) ? readdirSync(uploadDir()).length : 0);

async function caseWithKey(status: "NEW" | "CLOSED_LOST" = "NEW") {
  const c = await makeCase({ status });
  const item = await prisma.evidenceItem.findFirstOrThrow({ where: { disputeId: c.id } });
  return { c, key: item.key, label: item.label };
}

describe("evidence files (backlog 2)", () => {
  it("stores the file under a random key, records metadata and one history row, and downloads it back", async () => {
    const { c, key, label } = await caseWithKey();
    const before = (await historyFor(c.id)).length;
    const r = await attachEvidenceFile(users.ana, c.id, { key, filename: "../../etc/affidavit.pdf", bytes: pdf() });
    expect(r).toMatchObject({ ok: true, value: { filename: "affidavit.pdf", contentType: "application/pdf", uploadedBy: "u_ana" } });
    if (!r.ok) return;

    const row = await prisma.evidenceFile.findUniqueOrThrow({ where: { id: r.value.id } });
    expect(row.storageKey).toMatch(/^[0-9a-f-]{36}$/);
    expect(existsSync(`${uploadDir()}/${row.storageKey}`)).toBe(true);

    const h = await historyFor(c.id);
    expect(h).toHaveLength(before + 1);
    expect(h.at(-1)).toMatchObject({ action: "evidence_file_attached", actorId: "u_ana" });
    expect(h.at(-1)?.after).toContain(`"label":"${label}"`);

    // Auditors can read files; downloads are scoped to the case.
    const got = await getEvidenceFile(users.dan, c.id, String(r.value.id));
    expect(got.ok && Buffer.from(got.value.bytes).equals(Buffer.from(pdf()))).toBe(true);
    expect(await getEvidenceFile(users.dan, "OTHER-CASE", String(r.value.id))).toMatchObject({ ok: false, code: "NOT_FOUND" });
    expect(await getEvidenceFile(null, c.id, String(r.value.id))).toMatchObject({ ok: false, code: "UNAUTHENTICATED" });
  });

  it("refuses auditors, closed cases, unknown items, wrong types, oversize and empty files, each with a history row and nothing stored", async () => {
    const { c, key } = await caseWithKey();
    const closed = await caseWithKey("CLOSED_LOST");
    const startFiles = storedCount();
    const startHistory = await prisma.history.count({ where: { action: "action_refused" } });

    const cases: [unknown, unknown, string][] = [
      [users.dan, { key, filename: "a.pdf", bytes: pdf() }, "ROLE_NOT_ALLOWED"],
      [users.ana, { key: closed.key, filename: "a.pdf", bytes: pdf() }, "INVALID_STATUS"],
      [users.ana, { key: "nope", filename: "a.pdf", bytes: pdf() }, "NOT_FOUND"],
      [users.ana, { key, filename: "a.pdf", bytes: new TextEncoder().encode("<html>not a pdf</html>") }, "INVALID_INPUT"],
      [users.ana, { key, filename: "a.pdf", bytes: new Uint8Array(5 * 1024 * 1024 + 1).fill(0x25) }, "INVALID_INPUT"],
      [users.ana, { key, filename: "a.pdf", bytes: new Uint8Array() }, "INVALID_INPUT"],
      [users.ana, { key }, "INVALID_INPUT"],
    ];
    for (const [actor, input, code] of cases) {
      const target = code === "INVALID_STATUS" ? closed.c.id : c.id;
      const r = await attachEvidenceFile(actor as typeof users.ana, target, input);
      expect(r, code).toMatchObject({ ok: false, code });
    }
    expect(storedCount()).toBe(startFiles);
    expect(await prisma.history.count({ where: { action: "action_refused" } })).toBe(startHistory + cases.length);
    expect(await prisma.evidenceFile.count({ where: { disputeId: { in: [c.id, closed.c.id] } } })).toBe(0);
  });

  it("refuses files with a full card number in the name or text, and never records the number", async () => {
    const { c, key } = await caseWithKey();
    const pan = "4111 1111 1111 1111";
    for (const input of [
      { key, filename: "statement.pdf", bytes: pdf(`Card ${pan}`) },
      { key, filename: "4111111111111111.png", bytes: png },
    ]) {
      expect(await attachEvidenceFile(users.ana, c.id, input)).toMatchObject({ ok: false, code: "INVALID_INPUT" });
    }
    const rows = await historyFor(c.id);
    expect(rows.map((r) => `${r.before}${r.after}${r.note}`).join("")).not.toMatch(/4111\s?1111/);
    // Last 4 only is fine.
    expect(await attachEvidenceFile(users.ana, c.id, { key, filename: "statement.pdf", bytes: pdf("Card ending 1111") })).toMatchObject({ ok: true });
  });

  it("accepts a PDF whose font table, dates and index are full of digits, and still refuses it once a card number is added", async () => {
    const { c, key } = await caseWithKey();
    // "1015 1015 1000 1008", the date and the "0000007544 00000" offset all pass Luhn in a card shape.
    const digits = "/Widths [278 278 355 556 1015 1015 1000 1008 333 333]\n/CreationDate (D:20261228224956Z)\n0000007544 00000 n";
    expect(await attachEvidenceFile(users.ana, c.id, { key, filename: "statement.pdf", bytes: pdf(digits) })).toMatchObject({ ok: true });
    expect(await attachEvidenceFile(users.ana, c.id, { key, filename: "statement.pdf", bytes: pdf(`${digits}\nCard 4111 1111 1111 1111`) })).toMatchObject({
      ok: false,
      code: "INVALID_INPUT",
    });
  });

  it("refuses a file holding a card number in any usual grouping, whatever its first digit", async () => {
    const { c, key } = await caseWithKey();
    for (const pan of ["3056 930902 5904", "9792 1852 9630 7418", "8172 1852 9630 7410", "621218 5296307418521", "4222 222 222 222", "4111 - 1111 - 1111 - 1111", "4111\u20131111\u20131111\u20131111"]) {
      expect(await attachEvidenceFile(users.ana, c.id, { key, filename: "statement.pdf", bytes: pdf(`Card ${pan}`) }), pan).toMatchObject({ ok: false, code: "INVALID_INPUT" });
    }
  });

  it("scans a PDF with a list of millions of numbers without crashing", () => {
    const list = `[${"1 ".repeat(2_400_000)}]`; // close to the 5 MB limit
    expect(fileContainsCardNumber("scan.pdf", pdf(list))).toBe(false);
    expect(fileContainsCardNumber("scan.pdf", pdf(`${list}\nCard 4111 1111 1111 1111`))).toBe(true);
    expect(fileContainsCardNumber("scan.pdf", pdf("1-".repeat(2_400_000)))).toBe(false); // must not go quadratic in the ID mask
    expect(fileContainsCardNumber("scan.pdf", pdf("[4111 1111 1111 1111]"))).toBe(true);
    // Eight items, but not a plain number list.
    expect(fileContainsCardNumber("scan.pdf", pdf("[4111.1111.1111.1111 1 2 3 4 5 6 7]"))).toBe(true);
  });

  it("detects the type from the bytes", () => {
    expect(sniffType(pdf())).toBe("application/pdf");
    expect(sniffType(png)).toBe("image/png");
    expect(sniffType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffType(new TextEncoder().encode("GIF89a"))).toBeNull();
  });
});
