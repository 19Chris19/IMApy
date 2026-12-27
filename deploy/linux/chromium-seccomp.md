# Chromium seccomp profile

[chromium-seccomp.json](chromium-seccomp.json) is based on [Moby v27.5.1, commit 4c9b3b011ae4c30145a7b344c870bdda01b454e2](https://github.com/moby/moby/blob/4c9b3b011ae4c30145a7b344c870bdda01b454e2/profiles/seccomp/default.json). The upstream file is byte-for-byte identical to [Moby v28.0.4, commit 6430e49a55babd9b8f4d08e70ecb2b68900770fe](https://github.com/moby/moby/blob/6430e49a55babd9b8f4d08e70ecb2b68900770fe/profiles/seccomp/default.json).

The final rule allows `clone`, `setns`, and `unshare` for Chromium's user namespace sandbox, as described in the [Playwright Docker documentation](https://playwright.dev/docs/docker#crawling-and-scraping). The rehearsal removes the added rule and checks the byte-for-byte upstream SHA-256.

The modified profile is distributed under [Apache License 2.0](chromium-seccomp.LICENSE).
