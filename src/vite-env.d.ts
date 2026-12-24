/// <reference types="vite/client" />

interface ImportMetaEnv {
    /** The commit this was built from, which only CI sets */
    readonly VITE_COMMIT?: string;
}
