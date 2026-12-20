/**
 * Reloads into the latest version of the app. A plain reload isn't enough: the service worker goes on
 * serving the version it has until a newer one is installed, and then told to take over.
 */
export const updateAndReload = async () => {
    try {
        const registration = await navigator.serviceWorker?.getRegistration();
        await registration?.update();

        const newer = registration?.installing ?? registration?.waiting;
        if (newer) await takeOver(newer);
    } catch (error) {
        console.error("TopHat could not check for a newer version", error); // Offline, say
    }
    window.location.reload();
};

const takeOver = (worker: ServiceWorker) =>
    new Promise<void>((resolve) => {
        const advance = () => {
            if (worker.state === "installed") worker.postMessage({ type: "SKIP_WAITING" });
            if (worker.state === "activated" || worker.state === "redundant") resolve();
        };
        worker.addEventListener("statechange", advance);
        advance();
    });
