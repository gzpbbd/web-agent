"""Single-page screenshot helper for the benchmark (Playwright).

Usage: python scripts/screenshot.py <url> <out.png> [--click-article]
"""

from __future__ import annotations

import sys
from pathlib import Path

from playwright.sync_api import sync_playwright


def main() -> int:
    if len(sys.argv) < 3:
        print(__doc__)
        return 2
    url, out = sys.argv[1], Path(sys.argv[2])
    click_article = "--click-article" in sys.argv
    out.parent.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        page = browser.new_context(viewport={"width": 1280, "height": 860}, locale="zh-CN").new_page()
        page.goto(url, wait_until="networkidle", timeout=45_000)
        if click_article:
            link = page.locator("a[href*='/post'], a[href*='/article'], a[href*='/posts/'], article a, h2 a").first
            link.click(timeout=10_000)
            page.wait_for_load_state("networkidle", timeout=30_000)
        page.wait_for_timeout(400)
        page.screenshot(path=str(out), full_page=False)
        print(f"saved {out} ({page.url})")
        browser.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
