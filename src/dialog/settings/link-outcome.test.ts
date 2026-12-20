import { expect, test, vi } from "vitest";
import { reportLinkOutcome } from "./link-outcome";

vi.mock("../../app/update", () => ({ updateAndReload: vi.fn() }));

test("explains a failure beside what started the link", () => {
    expect(reportLinkOutcome({ type: "failed", message: "Dropbox refused the account." })).toEqual({
        type: "problem",
        problem: { message: "Dropbox refused the account." },
    });
    expect(reportLinkOutcome({ type: "missing-permission", message: "No permission." })).toEqual({
        type: "problem",
        problem: { message: "No permission." },
    });
});

test("offers to update TopHat for an account holding newer data", () => {
    const report = reportLinkOutcome({ type: "outdated" });
    if (report.type !== "problem") throw new Error("Expected a problem");
    expect(report.problem.action?.name).toBe("Update");
});

test("says which copy a link kept, or that it hasn't reached Dropbox", () => {
    const alert = (kept: "browser" | "dropbox", isInStep: boolean) => {
        const report = reportLinkOutcome({ type: "linked", kept, isInStep });
        if (report.type !== "alert") throw new Error("Expected an alert");
        return report.alert;
    };
    expect(alert("browser", true)).toMatchObject({ severity: "success", message: "Dropbox linked, and syncing." });
    expect(alert("dropbox", true)).toMatchObject({ severity: "success", message: expect.stringContaining("loaded") });
    expect(alert("browser", false)).toMatchObject({ severity: "warning" });
    expect(alert("dropbox", false)).toMatchObject({ severity: "warning" });
});

test("only notes a link that didn't happen", () => {
    for (const type of ["sign-in-cancelled", "declined-to-choose", "linked-in-another-tab"] as const)
        expect(reportLinkOutcome({ type }).type).toBe("alert");
});
