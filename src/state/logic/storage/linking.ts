/**
 * Whether a Dropbox account is being linked, kept apart from `dropbox.ts` so that file imports can check it
 * without loading the store. Kept outside React since the settings page goes away while the user chooses
 * between copies.
 */

import { useSyncExternalStore } from "react";

let isLinking = false;
const listeners = new Set<() => void>();

const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => void listeners.delete(listener);
};

export const isLinkingDropbox = () => isLinking;
export const useIsLinkingDropbox = () => useSyncExternalStore(subscribe, isLinkingDropbox);

export const whileLinking = <T>(link: () => Promise<T>): Promise<T> => {
    setIsLinking(true);
    return link().finally(() => setIsLinking(false));
};

const setIsLinking = (value: boolean) => {
    isLinking = value;
    listeners.forEach((listener) => listener());
};
