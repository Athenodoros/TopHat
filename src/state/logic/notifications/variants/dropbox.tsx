import { CloudOff } from "@mui/icons-material";
import { Intents } from "../../../../styles/colours";
import { DROPBOX_FAILING_MESSAGE, DROPBOX_UNREADABLE_MESSAGE, findDropboxSync } from "../../storage/dropbox";
import { DefaultDismissNotificationThunk, goToStorageSettings, NotificationContents } from "../shared";
import {
    DeviceNotificationDefinition,
    DROPBOX_FAILING_DEVICE_NOTIFICATION_ID,
    DROPBOX_LEGACY_LINK_DEVICE_NOTIFICATION_ID,
    DROPBOX_LINK_EXPIRED_NOTIFICATION_ID,
    DROPBOX_UNREADABLE_DEVICE_NOTIFICATION_ID,
    NotificationRuleDefinition,
} from "../types";

export const DropboxFailingNotificationDefinition: DeviceNotificationDefinition = {
    id: DROPBOX_FAILING_DEVICE_NOTIFICATION_ID,
    isShown: ({ syncs }) => {
        const status = findDropboxSync(syncs)?.status;
        return (status?.type === "BEHIND" || status?.type === "UNREACHABLE") && status.cause === "FAILED";
    },
    display: {
        icon: CloudOff,
        title: "Dropbox Sync Failed",
        colour: Intents.danger.main,
        buttons: [{ text: "Storage Settings", onClick: goToStorageSettings }],
        children: <NotificationContents>{DROPBOX_FAILING_MESSAGE}</NotificationContents>,
    },
};

export const DropboxUnreadableNotificationDefinition: DeviceNotificationDefinition = {
    id: DROPBOX_UNREADABLE_DEVICE_NOTIFICATION_ID,
    isShown: ({ syncs }) => findDropboxSync(syncs)?.status.type === "UNREADABLE",
    display: {
        icon: CloudOff,
        title: "Dropbox Data Damaged",
        colour: Intents.danger.main,
        buttons: [{ text: "Storage Settings", onClick: goToStorageSettings }],
        children: <NotificationContents>{DROPBOX_UNREADABLE_MESSAGE}</NotificationContents>,
    },
};

/** Moved over on boot, which hasn't happened yet: offline, say, or the user chose not to */
export const DropboxLegacyLinkNotificationDefinition: DeviceNotificationDefinition = {
    id: DROPBOX_LEGACY_LINK_DEVICE_NOTIFICATION_ID,
    isShown: ({ syncs, user }) => typeof user.dropbox === "object" && findDropboxSync(syncs) === undefined,
    display: {
        icon: CloudOff,
        title: "Dropbox Not Backing Up",
        colour: Intents.warning.main,
        buttons: [{ text: "Storage Settings", onClick: goToStorageSettings }],
        children: (
            <NotificationContents>
                An earlier version of TopHat linked a Dropbox account, which nothing is backed up to until the link is
                moved over. You can do that in the storage settings.
            </NotificationContents>
        ),
    },
};

/** Saved with the data, in the same change that removes the token: every device holding it would find the same */
export const DropboxLinkExpiredNotificationDefinition: NotificationRuleDefinition = {
    id: DROPBOX_LINK_EXPIRED_NOTIFICATION_ID,
    display: () => ({
        icon: CloudOff,
        title: "Dropbox Link No Longer Works",
        colour: Intents.danger.main,
        dismiss: DefaultDismissNotificationThunk(DROPBOX_LINK_EXPIRED_NOTIFICATION_ID),
        buttons: [{ text: "Storage Settings", onClick: goToStorageSettings }],
        children: (
            <NotificationContents>
                Dropbox no longer accepts the link an earlier version of TopHat made, so nothing is being backed up.
                Link the account again to keep syncing.
            </NotificationContents>
        ),
    }),
};
