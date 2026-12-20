/** @vitest-environment jsdom */

import Papa from "papaparse";
import { expect, test } from "vitest";
import { TopHatStore } from "..";
import { StubUserID } from "../data/types";
import { SDate } from "../shared/values";
import { getCSVExportFiles } from "./export";

const readCSV = (csv: string) => Papa.parse<Record<string, string>>(csv, { header: true }).data;

const getData = () => structuredClone(TopHatStore.getState().data);

test("writes lists and objects in a cell as JSON", () => {
    const data = getData();
    const currency = data.currency.entities[data.currency.ids[0]]!;
    currency.rates = [{ month: "2026-12-01" as SDate, value: 0.5 }];

    const [row] = readCSV(getCSVExportFiles(data)["currency.csv"]);
    expect(JSON.parse(row.rates)).toEqual(currency.rates);
    expect(JSON.parse(row.transactions)).toEqual(currency.transactions);
});

test("gives a field only some items have its own column", () => {
    const data = getData();
    const [first, second] = data.category.ids.map((id) => data.category.entities[id]!);
    delete first.budgets;
    second.budgets = { start: "2026-12-01" as SDate, strategy: "base", base: -100, values: [-100] };

    const rows = readCSV(getCSVExportFiles(data)["category.csv"]);
    expect(rows.map((row) => row.budgets)).toEqual(["", JSON.stringify(second.budgets)]);
});

test("exports the user as a row, without an earlier version's Dropbox token", () => {
    const data = getData();
    const user = data.user.entities[StubUserID]!;
    user.alphavantage = "exported";
    user.dropbox = { refreshToken: "secret", name: "A User", email: "user@example.com" };

    const csv = getCSVExportFiles(data)["user.csv"];
    expect(readCSV(csv)).toEqual([expect.objectContaining({ id: String(StubUserID), alphavantage: "exported" })]);
    expect(csv).not.toContain("secret");
});
