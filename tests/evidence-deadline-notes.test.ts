import { beforeAll, describe, expect, it } from "vitest";
import { buildTimeline } from "@/lib/timeline";
import { getCase } from "@/server/disputes/queries";
import { NETWORK_ACTOR, approveDecision, fileChargeback, proposeDecision, recordRuling, rejectDecision, setEvidence } from "@/server/disputes/service";
import { prisma } from "@/server/db";
import { historyFor, makeCase, networkCallsFor, seedDb, users } from "./helpers";

beforeAll(seedDb);

describe("R2 evidence", () => {
  it("filing without the required evidence is refused (R2)", async () => {
    const c = await makeCase({ status: "NEW", reasonCode: "FRAUD" });
    const r = await fileChargeback(users.ana, c.id);
    expect(r).toMatchObject({ ok: false, code: "EVIDENCE_REQUIRED", httpStatus: 409 });
    expect(await networkCallsFor(c.id)).toHaveLength(0);
    expect((await prisma.dispute.findUniqueOrThrow({ where: { id: c.id } })).status).toBe("NEW");
  });

  it("filing with every required item checked sends one CHARGEBACK (R2, positive control)", async () => {
    const c = await makeCase({ status: "NEW", reasonCode: "FRAUD" });
    expect((await setEvidence(users.ana, c.id, { key: "fraud_affidavit", checked: true })).ok).toBe(true);
    expect((await setEvidence(users.ana, c.id, { key: "statement", checked: true })).ok).toBe(true);
    const r = await fileChargeback(users.ana, c.id);
    expect(r).toMatchObject({ ok: true, value: { status: "CHARGEBACK_FILED" } });
    expect((await networkCallsFor(c.id)).map((n) => n.message)).toEqual(["CHARGEBACK"]);
    expect(await fileChargeback(users.ana, c.id)).toMatchObject({ ok: false, code: "INVALID_STATUS" });
    expect(await networkCallsFor(c.id)).toHaveLength(1);
  });
});

describe("R1 deadline", () => {
  it("nothing can be filed, proposed, approved or rejected after the deadline (R1)", async () => {
    const toFile = await makeCase({ status: "NEW", evidenceChecked: true, dueInDays: -0.01 });
    const toPropose = await makeCase({ dueInDays: -0.01 });
    const toApprove = await makeCase({ status: "DECISION_PENDING", amountCents: 90000, decisionType: "ACCEPT_LOSS_WRITE_OFF", proposedBy: "u_ana", dueInDays: -0.01 });
    const toReject = await makeCase({ status: "DECISION_PENDING", amountCents: 90000, decisionType: "ACCEPT_LOSS_WRITE_OFF", proposedBy: "u_ana", dueInDays: -0.01 });

    const results = [
      await fileChargeback(users.ana, toFile.id),
      await proposeDecision(users.ana, toPropose.id, { decisionType: "ACCEPT_LOSS_WRITE_OFF", note: "late but accepting" }),
      await approveDecision(users.carla, toApprove.id, {}),
      await rejectDecision(users.carla, toReject.id, { note: "late rejection attempt" }),
    ];
    for (const r of results) expect(r).toMatchObject({ ok: false, code: "PAST_DEADLINE", httpStatus: 409 });
    for (const c of [toFile, toPropose, toApprove, toReject]) {
      expect((await prisma.dispute.findUniqueOrThrow({ where: { id: c.id } })).status).toBe("EXPIRED");
      expect(await networkCallsFor(c.id)).toHaveLength(0);
      const h = await historyFor(c.id);
      expect(h).toHaveLength(1);
      expect(JSON.parse(h[0].after ?? "{}")).toMatchObject({ code: "PAST_DEADLINE", status: "EXPIRED" });
    }
  });
});

describe("R1 deadline when the next step isn't ours", () => {
  const LATE = { status: "CHARGEBACK_FILED", dueInDays: -0.01 } as const;
  const statusNow = async (id: string) => (await prisma.dispute.findUniqueOrThrow({ where: { id } })).status;

  it("a filed case the merchant never answered can be ruled WON once the deadline passes (R1, R7)", async () => {
    const c = await makeCase(LATE);
    expect(await recordRuling(NETWORK_ACTOR, c.id, { outcome: "WON" })).toMatchObject({ ok: true, value: { status: "CLOSED_WON", fundsStatus: null } });
    const h = await historyFor(c.id);
    expect(h.map((row) => row.action)).toEqual(["ruling_recorded"]);
    expect(JSON.parse(h[0].before ?? "{}")).toEqual({ status: "CHARGEBACK_FILED" });
    expect(await networkCallsFor(c.id)).toHaveLength(0);
    const view = await getCase(users.dan, c.id);
    if (!view.ok) throw new Error(view.message);
    const steps = buildTimeline(view.value.dispute, view.value.history);
    expect(steps.map((s) => s.state)).toEqual(["done", "done", "done", "done", "done", "skipped", "skipped", "skipped"]);
    expect(steps[4].detail).toMatch(/didn't respond/);

    const noCredit = await makeCase({ ...LATE, provisionalCreditCents: 0 });
    expect(await recordRuling(NETWORK_ACTOR, noCredit.id, { outcome: "WON" })).toMatchObject({ ok: true, value: { fundsStatus: "FUNDS_NOT_YET_RECEIVED" } });
  });

  it("a filed case can't be ruled WON before the deadline, or LOST at any time (R1, R7)", async () => {
    const early = await makeCase({ status: "CHARGEBACK_FILED" });
    const late = await makeCase(LATE);
    const refused = [
      [early.id, "WON", /merchant can still answer/],
      [early.id, "LOST", /can't be ruled lost/],
      [late.id, "LOST", /can't be ruled lost/],
    ] as const;
    for (const [id, outcome, message] of refused) {
      expect(await recordRuling(NETWORK_ACTOR, id, { outcome })).toMatchObject({ ok: false, code: "INVALID_STATUS", message: expect.stringMatching(message) });
      expect(await statusNow(id)).toBe("CHARGEBACK_FILED");
    }
    expect((await historyFor(early.id)).map((row) => row.action)).toEqual(["action_refused", "action_refused"]);
    expect((await historyFor(late.id)).map((row) => row.action)).toEqual(["action_refused"]);
  });

  it("acting on a past-due case that waits on the merchant or the network is refused without expiring it (R1)", async () => {
    const filed = await makeCase(LATE);
    const preArb = await makeCase({ status: "PRE_ARB_FILED", decisionType: "ESCALATE_PRE_ARB", proposedBy: "u_ana", dueInDays: -0.01 });
    for (const c of [filed, preArb]) {
      expect(await approveDecision(users.carla, c.id, {})).toMatchObject({ ok: false, code: "ALREADY_DECIDED" });
      expect(await proposeDecision(users.ana, c.id, { decisionType: "ACCEPT_LOSS_WRITE_OFF", note: "late but accepting" })).toMatchObject({ ok: false, code: "INVALID_STATUS" });
      expect(await statusNow(c.id)).toBe(c.status);
      expect(await historyFor(c.id)).toHaveLength(2);
    }
    expect(await recordRuling(NETWORK_ACTOR, preArb.id, { outcome: "WON" })).toMatchObject({ ok: true, value: { status: "CLOSED_WON" } });
  });
});

describe("R6 notes", () => {
  it("proposing or rejecting with a note under 10 characters is refused (R6)", async () => {
    const c = await makeCase({ amountCents: 90000 });
    expect(await proposeDecision(users.ana, c.id, { decisionType: "ESCALATE_PRE_ARB", note: "  short   " })).toMatchObject({ ok: false, code: "NOTE_TOO_SHORT", httpStatus: 400 });
    expect(await proposeDecision(users.ana, c.id, { decisionType: "ESCALATE_PRE_ARB" })).toMatchObject({ ok: false, code: "NOTE_TOO_SHORT" });
    expect((await proposeDecision(users.ana, c.id, { decisionType: "ESCALATE_PRE_ARB", note: "Merchant evidence is weak." })).ok).toBe(true);
    expect(await rejectDecision(users.carla, c.id, { note: "no" })).toMatchObject({ ok: false, code: "NOTE_TOO_SHORT" });
    const rejected = await rejectDecision(users.carla, c.id, { note: "Fee is not worth it here." });
    expect(rejected).toMatchObject({ ok: true, value: { status: "REPRESENTMENT_RECEIVED", decisionType: null, proposedBy: null } });
    const approvedWithoutNote = await makeCase({ status: "DECISION_PENDING", amountCents: 90000, decisionType: "ACCEPT_LOSS_WRITE_OFF", proposedBy: "u_ana" });
    expect((await approveDecision(users.carla, approvedWithoutNote.id, undefined)).ok).toBe(true);
  });
});
