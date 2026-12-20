import { FileDownloadOff } from "@mui/icons-material";
import { Intents } from "../../../../styles/colours";
import { isLocalSync } from "../../storage/store";
import { goToStorageSettings, NotificationContents } from "../shared";
import {
    DeviceNotificationDefinition,
    DeviceState,
    IDB_DEVICE_NOTIFICATION_ID,
    IDB_REMOTE_ONLY_DEVICE_NOTIFICATION_ID,
    NotificationDisplayMetadata,
} from "../types";

type Syncs = DeviceState["syncs"];

/** The browser's store couldn't be opened, or its last save failed */
const isBrowserNotSaving = (syncs: Syncs) => {
    const local = syncs.find(isLocalSync);
    return local !== undefined && local.status.type !== "IN_STEP";
};
const remoteHoldsLatest = (syncs: Syncs) => syncs.some((sync) => !isLocalSync(sync) && sync.status.type === "IN_STEP");

// No dismiss: each shows for as long as nothing can be saved in the browser
const getDisplay = (title: string, colour: string, consequence: string): NotificationDisplayMetadata => ({
    icon: FileDownloadOff,
    title,
    colour,
    buttons: [{ text: "Storage Settings", onClick: goToStorageSettings }],
    children: (
        <NotificationContents>
            TopHat cannot save data in this browser, perhaps because it is running in Private Browsing mode.{" "}
            {consequence}
        </NotificationContents>
    ),
});

export const IDBNotificationDefinition: DeviceNotificationDefinition = {
    id: IDB_DEVICE_NOTIFICATION_ID,
    isShown: ({ syncs }) => isBrowserNotSaving(syncs) && !remoteHoldsLatest(syncs),
    display: getDisplay(
        "Data Save Failed",
        Intents.danger.main,
        "Anything entered will be lost when this page is closed."
    ),
};

export const IDBRemoteOnlyNotificationDefinition: DeviceNotificationDefinition = {
    id: IDB_REMOTE_ONLY_DEVICE_NOTIFICATION_ID,
    isShown: ({ syncs }) => isBrowserNotSaving(syncs) && remoteHoldsLatest(syncs),
    display: getDisplay(
        "Only Saved to Dropbox",
        Intents.warning.main,
        "It is still syncing to Dropbox, which now holds the only copy of anything entered here."
    ),
};
