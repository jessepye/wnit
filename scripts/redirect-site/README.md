# wnit.app: a short name that forwards to whatneighborhoodisthis.com

GitHub Pages serves one custom domain per repository, so this short domain
lives in its own tiny repository, holding just these files:

    index.html   forwards to https://whatneighborhoodisthis.com, keeping the #lat,lon of shared links
    404.html     the same page, so any path on wnit.app forwards too
    CNAME        wnit.app

Set it up once:
1. On GitHub, create a public repository (e.g. `wnit-redirect`) and copy these three files into it.
2. Its **Settings → Pages**: deploy from the `main` branch, root folder.
3. At the domain registrar, give `wnit.app` the GitHub Pages DNS records (the same
   nine records as the main site, see the main repo's docs) with `www` → `<your user>.github.io.`
4. Back in **Settings → Pages**, once the DNS check passes, tick **Enforce HTTPS**.
   `.app` domains only work over HTTPS, so wnit.app won't load until GitHub has
   issued its certificate (usually minutes).
