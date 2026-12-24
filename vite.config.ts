import react from "@vitejs/plugin-react-swc";
import { fileURLToPath } from "node:url";
import { defineConfig, Plugin } from "vite";
import { VitePWA } from "vite-plugin-pwa";

// personal-storage-wrapper is installed from GitHub and ships TypeScript source rather than a build,
// so the import has to be pointed at the entry inside the repo it was cloned from
const PERSONAL_STORAGE_WRAPPER_ENTRY = fileURLToPath(
    new URL("./node_modules/personal-storage-wrapper/personal-storage-wrapper/src/main.ts", import.meta.url)
);

/**
 * The dev server runs under the same Content Security Policy as the build, so that a new connection it doesn't allow
 * fails in development too. The one difference is React's fast refresh, which needs an inline script.
 */
const allowInlineScriptsInDevelopment = (): Plugin => ({
    name: "allow-inline-scripts-in-development",
    apply: "serve",
    transformIndexHtml: (html) => html.replace("script-src 'self'", "script-src 'self' 'unsafe-inline'"),
});

// https://vitejs.dev/config/
export default defineConfig({
    plugins: [
        react(),
        allowInlineScriptsInDevelopment(),
        VitePWA({
            workbox: {
                globPatterns: ["**/*.{js,css,html,png,woff2,svg}"],
                // The Dropbox sign-in popup lands here with a code on the URL, which no precached page
                // matches, so it would otherwise be given the app: it must get the static page instead
                navigateFallbackDenylist: [/\/dropbox\.html/],
            },
        }),
    ],
    resolve: { alias: { "personal-storage-wrapper": PERSONAL_STORAGE_WRAPPER_ENTRY } },

    /**
     * The alias above points into `node_modules`, so the dependency pre-bundler treats the library
     * as a dependency and bundles it - from the package entry rather than through the alias, and the
     * package root has no entry to speak of. What it produced was missing exports the source has.
     *
     * Excluding it leaves the aliased TypeScript source to be transformed like the rest of the app,
     * which is what the alias was for, and leaves no cached copy of the library to go stale after
     * the pinned commit moves.
     */
    optimizeDeps: { exclude: ["personal-storage-wrapper"] },
    base: "/TopHat",
});
