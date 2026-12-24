/**
 * GitHub Pages serves `404.html` for a path like `/TopHat/accounts`, which redirects here with the path in the
 * query string. This puts it back in the address bar.
 *
 * c/o https://github.com/rafgraph/spa-github-pages
 */
const { search, pathname, hash } = window.location;

if (search[1] === "/") {
    const path = search
        .slice(1)
        .split("&")
        .map((part) => part.replace(/~and~/g, "&"))
        .join("?");
    window.history.replaceState(null, "", pathname.slice(0, -1) + path + hash);
}

export {};
