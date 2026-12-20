/**
 * @vitest-environment jsdom
 */

import produce from "immer";
import { cloneDeep, keys, mapValues, sortBy } from "lodash";
import { expect, test, vi } from "vitest";
import { DataSlice, DataState, refreshCaches, subscribeToDataUpdates, toListDataState } from ".";
import { TopHatDispatch, TopHatStore } from "..";
import { AppSlice } from "../app";
import { ID } from "../shared/values";
import { DemoData } from "./demo/data";
import { DataKeys, StubUserID } from "./types";

test("State remains valid during transformations", () => {
    TopHatDispatch(DataSlice.actions.setUpDemo(DemoData));
    const { data } = TopHatStore.getState();
    validateStateIntegrity(data);

    // Update transaction
    TopHatDispatch(
        DataSlice.actions.updateTransactions([
            { id: data.transaction.ids[0], changes: { account: data.account.ids[0] as ID } },
            { id: data.transaction.ids[1], changes: { currency: data.account.ids[1] as ID } },
            { id: data.transaction.ids[2], changes: { currency: data.currency.ids[0] as ID } },
            { id: data.transaction.ids[3], changes: { currency: data.currency.ids[1] as ID } },
        ])
    );
    validateStateIntegrity(TopHatStore.getState().data);

    // Update transactions
    const currency = cloneDeep(data.currency.entities[data.user.entities[StubUserID]!.currency]!);
    currency.rates[0].value = 10;
    TopHatDispatch(DataSlice.actions.updateCurrencyRates([currency]));
    validateStateIntegrity(TopHatStore.getState().data);
});

test("State survives being saved as lists and loaded back from storage", () => {
    TopHatDispatch(DataSlice.actions.setUpDemo(DemoData));
    const saved = TopHatStore.getState().data;

    const lists = toListDataState(saved);
    expect(sortBy(keys(lists))).toEqual(sortBy(DataKeys));

    TopHatDispatch(DataSlice.actions.setFromStorage(lists));
    expect(TopHatStore.getState().data).toEqual(saved);
});

test("Imports, edits and undoes data with lists too long for a recursive diff", () => {
    // The undo history diffs every list on every change. rfc6902's array diff recursed once per
    // element, so an import this size overflowed the stack - and Chrome's at a smaller size still.
    const count = 30000;
    const data = getDemoWithTransactions(count);

    TopHatDispatch(DataSlice.actions.reset());
    TopHatDispatch(DataSlice.actions.setFromJSON(data));
    expect(TopHatStore.getState().data.transaction.ids).toEqual(data.transaction.ids);

    const id = data.transaction.ids[count / 2] as ID;
    TopHatDispatch(DataSlice.actions.deleteTransactions([id]));
    expect(TopHatStore.getState().data.transaction.entities[id]).toBeUndefined();

    const { patches } = TopHatStore.getState().data;
    expect(patches.entities[patches.ids[0]]!.action).toBe("Transactions deleted");
    TopHatDispatch(DataSlice.actions.rewindToPatch(patches.ids[0] as string));
    expect(TopHatStore.getState().data.transaction.ids).toEqual(data.transaction.ids);
    expect(TopHatStore.getState().data.transaction.entities[id]).toEqual(data.transaction.entities[id]);
});

test("Leaves the data alone for an action that doesn't change it", () => {
    // Typing in a dialog dispatches an app action on every keystroke, and the data slice's reducer
    // runs for each. Anything it does over the whole of the data makes typing slow.
    TopHatDispatch(DataSlice.actions.setUpDemo(DemoData));
    const before = TopHatStore.getState().data;
    const listener = vi.fn();
    subscribeToDataUpdates(listener);

    const account = before.account.entities[before.account.ids[0]]!;
    TopHatDispatch(AppSlice.actions.setDialogPartial({ id: "account", account: { ...account, name: "Typing" } }));
    expect(TopHatStore.getState().data).toBe(before);

    // A change to the data still goes into the undo history, and to the listeners
    TopHatDispatch(
        DataSlice.actions.updateTransactions([{ id: before.transaction.ids[0], changes: { summary: "Edited" } }])
    );
    const { patches } = TopHatStore.getState().data;
    expect(patches.ids.length).toBe(before.patches.ids.length + 1);
    expect(patches.entities[patches.ids[0]]!.action).toBe("Transaction updated");
    expect(listener).toHaveBeenCalledOnce();
});

test("Only copies the transactions an edit changes", () => {
    // Balances are recalculated for the whole account on every edit. A transaction whose balance
    // doesn't change must keep its object, or every edit copies, diffs and saves all of them.
    TopHatDispatch(DataSlice.actions.setUpDemo(DemoData));
    const before = TopHatStore.getState().data.transaction;
    const id = before.ids[0];

    TopHatDispatch(DataSlice.actions.updateTransactions([{ id, changes: { summary: "Edited" } }]));
    const after = TopHatStore.getState().data.transaction;

    expect(after.entities[id]!.summary).toBe("Edited");
    expect(before.ids.filter((other) => other !== id && after.entities[other] !== before.entities[other])).toEqual([]);
});

test("Drops changes more than thirty days old from the undo history as it adds one, never as a value loads, and can still undo the rest", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
        TopHatDispatch(DataSlice.actions.setUpDemo(DemoData));
        const id = TopHatStore.getState().data.transaction.ids[0];
        const editSummaryOn = (date: string, summary: string) => {
            vi.setSystemTime(new Date(date));
            TopHatDispatch(DataSlice.actions.updateTransactions([{ id, changes: { summary } }]));
            return TopHatStore.getState().data.patches.ids[0] as string;
        };

        const first = editSummaryOn("2026-01-01T12:00:00Z", "First");
        const second = editSummaryOn("2026-01-21T12:00:00Z", "Second");

        // Forty days after the first change, a value loaded from storage is kept as it was stored
        vi.setSystemTime(new Date("2026-02-10T12:00:00Z"));
        const stored = toListDataState(TopHatStore.getState().data);
        TopHatDispatch(DataSlice.actions.setFromStorage(stored));
        expect(toListDataState(TopHatStore.getState().data)).toEqual(stored);

        // The next change drops the first, the only one more than thirty days old
        const third = editSummaryOn("2026-02-10T12:00:00Z", "Third");
        expect(TopHatStore.getState().data.patches.ids).toEqual([third, second]);

        TopHatDispatch(DataSlice.actions.rewindToPatch(second));
        expect(TopHatStore.getState().data.transaction.entities[id]!.summary).toBe("First");
    } finally {
        vi.useRealTimers();
    }
});

/** The demo data, with its transactions replaced by `count` copies of its first one */
const getDemoWithTransactions = (count: number): DataState => {
    TopHatDispatch(DataSlice.actions.setUpDemo(DemoData));
    const state = cloneDeep(TopHatStore.getState().data);

    const template = state.transaction.entities[state.transaction.ids[0]]!;
    state.transaction = { ids: [], entities: {} };
    for (let id = 1; id <= count; id++) {
        state.transaction.ids.push(id);
        state.transaction.entities[id] = { ...template, id };
    }

    return state;
};

const validateStateIntegrity = (state: DataState) => {
    // Check valid entity states
    expect(
        DataKeys.map((key) => [
            key,
            sortBy(
                state[key].ids.map((x) => "" + x),
                (x) => x
            ),
        ])
    ).toEqual(
        DataKeys.map((key) => [
            key,
            sortBy(
                keys(state[key].entities).map((x) => "" + x),
                (x) => x
            ),
        ])
    );

    // Check user IDs are correct
    expect(state.user.ids).toEqual([StubUserID]);

    // Check caches
    const refreshed = produce(state, (draft) => void refreshCaches(draft));
    expect(truncateForTesting(state)).toEqual(truncateForTesting(refreshed));
};

const truncateForTesting = <T>(value: T): T => {
    if (!value) return value;
    if (Array.isArray(value)) return value.map(truncateForTesting) as unknown as T;

    switch (typeof value) {
        case "object":
            return mapValues(value as any as object, truncateForTesting) as unknown as T;
        case "number":
            return (Math.round(value * 100) / 100) as unknown as T;
        default:
            return value;
    }
};
